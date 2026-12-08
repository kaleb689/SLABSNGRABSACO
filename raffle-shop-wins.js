import { createHash } from "node:crypto";
import { simpleParser } from "mailparser";
import { protectImapClient, mailboxFailureReason } from "./mailbox-sync.js";
import { nextDayEasternExpiration } from "./raffle-shop-expiration.js";
import { importShopAllocation, ShopError } from "./raffle-shop-store.js";

const day = 86400000;
const draw = /\b(?:raffle|drawings?|draw|lottery)\b/i;
const win = /\b(?:(?:you(?:\s+have|'ve)?\s+(?:were\s+|been\s+)?)(?:won|selected|chosen)|you're\s+(?:a winner|selected)|(?:raffle|drawing|lottery)\s+(?:win(?:ner)?|selection)|winner notification)\b/i;
const loss = /\b(?:not (?:been )?(?:selected|chosen)|did(?: not|n't) win|not a winner|better luck|was(?: not|n't) selected|did(?: not|n't) get selected)\b/i;
const normalize = text => String(text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const hash = (...fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export function identifyRaffleWin({ subject, sender, text, receivedAt }, products) {
  const domain = String(sender || "").split("@").at(-1)?.toLowerCase() || "";
  const retailers = [["target.com", "Target"], ["walmart.com", "Walmart"], ["pokemoncenter.com", "Pokémon Center"],
    ["costco.com", "Costco"], ["samsclub.com", "Sam’s Club"]];
  const retailer = retailers.find(([root]) => domain === root || domain.endsWith("." + root))?.[1];
  const body = String(text || "").slice(0, 36000).replace(/[’]/g, "'");
  const header = String(subject || "").replace(/[’]/g, "'");
  if (!retailer || !Number.isFinite(receivedAt) || loss.test(header) || loss.test(body) ||
      !draw.test(header + "\n" + body) || !win.test(header + "\n" + body)) return null;

  const textKey = " " + normalize(header + " " + body) + " ";
  const candidates = products.filter(product => {
    if (normalize(product.retailer) !== normalize(retailer)) return false;
    const sku = normalize(product.sku);
    const name = normalize(product.name);
    return (sku.length >= 5 && textKey.includes(" " + sku + " ")) ||
      (name.length >= 8 && textKey.includes(" " + name + " "));
  });
  const sku = (body.match(/\b(?:SKU|TCIN|item number)\s*[:#]\s*([a-z0-9][a-z0-9._-]{2,63})\b/i) ||
    body.match(/target\.com\/[^\s<>]*?\/-\/A-(\d{8,10})\b/i))?.[1]?.toUpperCase() || "";
  const labeledProduct = body.match(/^\s*(?:product(?: name)?|item(?: name)?|selected item)\s*:\s*([^\r\n]{4,160})/im)?.[1]?.replace(/https?:\/\/\S+|[^\s@]+@[^\s@]+/gi, "").trim();
  return { retailer, productIds: candidates.map(row => row.id), sku,
    item: labeledProduct || (candidates.length ? candidates.map(row => row.name).join(" / ").slice(0, 160) : ""),
    receivedAt, expiresAt: nextDayEasternExpiration(receivedAt) };
}

export function approveRaffleWin(state, id, input, now = Date.now()) {
  const win = state.wins?.find(row => row.id === id);
  if (!win) throw new ShopError("Raffle win not found.", 404);
  if (win.review) throw new ShopError("This win has already been reviewed.", 409);
  if (input.dismiss === true) {
    win.review = { status: "dismissed", at: now };
    return win.review;
  }
  if (input.authorized !== true) throw new ShopError("Confirm the stock is authorized for this shop.");
  if (Date.parse(win.expiresAt) <= now) throw new ShopError("This win’s inventory window has expired.", 409);
  const product = state.products.find(row => row.id === input.productId);
  if (!product) throw new ShopError("Select a shop product.");
  if (normalize(product.retailer) !== normalize(win.retailer)) throw new ShopError("Select a product from the win’s retailer.");
  const allocation = importShopAllocation(state, { source: "linked-imap", sourceId: win.id,
    sku: product.sku, quantity: input.quantity, receivedAt: win.receivedAt }, now);
  if (!allocation) throw new ShopError("This inventory was already imported.", 409);
  win.review = { status: "stocked", at: now, productId: product.id, quantity: allocation.added };
  return win.review;
}

export function createLinkedWinScanner({ store, getSources }) {
  let running, lastResult;
  async function scanSource(source, products) {
    const client = protectImapClient(source.client());
    try {
      await client.connect();
      const lock = await client.getMailboxLock("INBOX", { readOnly: true });
      try {
        const now = Date.now();
        const cutoff = Math.max(now - 7 * day, Date.parse(source.sinceAt || "") || 0);
        const uids = await client.search({
          since: new Date(cutoff - day), or: ["raffle", "drawing", "lottery", "selected", "winner", "you won"]
            .map(subject => ({ subject }))
        }, { uid: true });
        if (!uids?.length) return [];
        const wins = [];
        for (let offset = 0; offset < uids.length; offset += 25) {
          const messages = await client.fetchAll(uids.slice(offset, offset + 25),
            { uid: true, envelope: true, internalDate: true, size: true }, { uid: true });
          const eligible = messages.filter(row => row.size <= 250000 && new Date(row.internalDate).getTime() >= cutoff);
          if (!eligible.length) continue;
          for await (const message of client.fetch(eligible.map(row => row.uid),
            { source: true, envelope: true, internalDate: true }, { uid: true })) {
            if (!message.source) continue;
            const sender = message.envelope?.from?.[0]?.address;
            const subject = message.envelope?.subject;
            const receivedAt = new Date(message.internalDate).getTime();
            const parsed = await simpleParser(message.source, { skipTextToHtml: true });
            const win = identifyRaffleWin({ sender, subject, receivedAt, text: parsed.text }, products);
            if (!win) continue;
            const messageKey = message.envelope?.messageId || hash(sender, subject, parsed.text);
            wins.push({ ...win, id: hash(source.accountId || "operator", messageKey),
              accountId: source.accountId || null });
          }
        }
        return wins;
      } finally {
        lock.release();
      }
    } finally {
      if (client.usable) await client.logout().catch(() => client.close());
      else client.close();
    }
  }
  async function scan() {
    const sources = await getSources();
    const { products } = await store.read();
    const result = { mailboxes: sources.length, scanned: 0, wins: 0, failures: {}, scannedAt: null };
    for (const source of sources) {
      let matches;
      try {
        matches = await scanSource(source, products);
        result.scanned++;
      } catch (error) {
        const reason = mailboxFailureReason(error);
        result.failures[reason] = (result.failures[reason] || 0) + 1;
        continue;
      }
      if (!matches.length) continue;
      const added = await store.change(state => {
        state.wins ||= [];
        const seen = new Set(state.wins.map(win => win.id));
        let count = 0;
        for (const win of matches) {
          if (seen.has(win.id)) continue;
          seen.add(win.id);
          state.wins.push(win);
          count++;
        }
        return count || undefined;
      });
      result.wins += added || 0;
    }
    result.scannedAt = new Date().toISOString();
    return (lastResult = result);
  }
  function sync() {
    running ||= scan().finally(() => { running = null; });
    return running;
  }
  return { sync, status: () => ({ running: Boolean(running), lastResult }) };
}
