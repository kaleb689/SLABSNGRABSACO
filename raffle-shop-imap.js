import { createHmac, timingSafeEqual } from "node:crypto";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { importShopAllocation, ShopError, shopId } from "./raffle-shop-store.js";

const subject = "SLABSNGRABSACO Raffle Shop Allocation";

export function readAllocationManifest(body, secret) {
  const [signature, json, extra] = String(body).trim().split(/\r?\n/);
  if (!/^[a-f0-9]{64}$/.test(signature) || !json || extra !== undefined) return null;
  const expected = createHmac("sha256", secret).update(json).digest();
  if (!timingSafeEqual(Buffer.from(signature, "hex"), expected)) return null;
  try {
    const row = JSON.parse(json);
    if (row && shopId(row.id)) return { sourceId: row.id, sku: row.sku, quantity: row.quantity };
  } catch {}
  return null;
}

export function createShopMailbox(store, env = process.env) {
  const configured = Boolean(env.RAFFLE_SHOP_IMAP_HOST && env.RAFFLE_SHOP_IMAP_USER &&
    env.RAFFLE_SHOP_IMAP_PASSWORD && env.RAFFLE_SHOP_IMAP_SIGNING_KEY?.length >= 32);
  let running, lastResult;
  async function scan() {
    const client = new ImapFlow({
      host: env.RAFFLE_SHOP_IMAP_HOST, port: Number(env.RAFFLE_SHOP_IMAP_PORT || 993), secure: true,
      auth: { user: env.RAFFLE_SHOP_IMAP_USER, pass: env.RAFFLE_SHOP_IMAP_PASSWORD },
      logger: false, connectionTimeout: 15000, socketTimeout: 30000
    });
    client.on("error", () => {});
    try {
      await client.connect();
      const lock = await client.getMailboxLock(env.RAFFLE_SHOP_IMAP_FOLDER || "INBOX", { readOnly: true });
      const result = { added: 0, rejected: 0, scannedAt: new Date().toISOString() };
      try {
        const since = new Date(Date.now() - 3 * 86400000);
        const ids = await client.search({ since, subject }, { uid: true });
        if (!ids?.length) return result;
        for await (const message of client.fetch(ids, { source: true, internalDate: true, size: true,
          envelope: true }, { uid: true })) {
          if (!message.source || message.size > 65536 || message.envelope?.subject !== subject) continue;
          const parsed = await simpleParser(message.source, { skipHtmlToText: true, skipTextToHtml: true });
          const manifest = readAllocationManifest(parsed.text, env.RAFFLE_SHOP_IMAP_SIGNING_KEY);
          if (!manifest) { result.rejected++; continue; }
          try {
            const imported = await store.change(state => importShopAllocation(state, {
              ...manifest, receivedAt: new Date(message.internalDate).getTime(), source: "imap"
            }));
            result.added += imported?.added || 0;
          } catch (error) {
            if (!(error instanceof ShopError)) throw error;
            result.rejected++;
          }
        }
        return result;
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => client.close());
    }
  }
  async function sync() {
    if (!configured) throw new ShopError("Raffle Shop IMAP is unconfigured.", 503);
    if (!running) {
      running = scan().then(result => (lastResult = result)).catch(() => {
        lastResult = { error: "Mailbox sync failed.", scannedAt: new Date().toISOString() };
        throw new ShopError(lastResult.error, 502);
      }).finally(() => { running = null; });
    }
    return running;
  }
  return { sync, status: () => ({ configured, running: Boolean(running), lastResult }) };
}
