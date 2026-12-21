import { createHash, randomUUID } from "node:crypto";
import { simpleParser } from "mailparser";
import { protectImapClient, mailboxFailureReason } from "./mailbox-sync.js";
import { nextDayEasternExpiration } from "./raffle-shop-expiration.js";
import { importShopAllocation, ShopError, winPhraseEnvelope, applyRaffleCheckout, publicProductDetails } from "./raffle-shop-store.js";

import { applyRaffleTrackingEvidence, autoLinkRaffleTracking, retailerOrderNumber } from "./raffle-item-tracking.js";
import { trackingEvidenceFromEmail } from "./carrier-tracking.js";
import { cancellationFromSubject, explicitDeliveryConfirmation, shippingStatusFromMessage } from "./shipping-tracking-policy.js";
import { authenticateRaffleWin } from "./raffle-shop-win-auth.js";

const day = 86400000;
// Bound total connection lifetime separately from stalled commands. Healthy
// progress must not exhaust the previous 75-second whole-inbox deadline.
const mailboxDeadlineMs = 180000;
const commandDeadlineMs = 45000;
const headerBatchSize = 12;
const bodyBatchSize = 3;
const maxNoticeBytes = 1000000;

function targetProductSku(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && /^(?:[a-z0-9-]+\.)*target\.com$/i.test(url.hostname)) {
      return url.pathname.match(/^\/p(?:\/[^/]+)?\/-\/A-(\d{8,10})\/?$/i)?.[1] || "";
    }
  } catch {}
  return "";
}

function targetProductSkuFromHref(href) {
  const link = href.replace(/&amp;/gi, "&");
  const directSku = targetProductSku(link);
  if (directSku) return directSku;
  // Some email links include an encoded product URL in a query parameter.
  // Read only the embedded URL and leave the enclosing link untouched.
  try {
    const embeddedSkus = new Set();
    for (const value of new URL(link).searchParams.values()) {
      const sku = targetProductSku(value);
      if (sku) embeddedSkus.add(sku);
    }
    return embeddedSkus.size === 1 ? embeddedSkus.keys().next().value : "";
  } catch {
    return "";
  }
}

function targetProductLinks(html) {
  const matches = new Map();
  for (const anchor of String(html || "").slice(0, 200000).matchAll(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  )) {
    const sku = targetProductSkuFromHref(anchor[1]);
    if (!sku) continue;
    const alt = anchor[2].match(/<img\b[^>]*\balt\s*=\s*["']([^"']+)["']/i)?.[1];
    const visible = anchor[2].replace(/<[^>]+>/g, " ").replace(/&amp;/gi, "&").replace(/&nbsp;/gi, " ").trim();
    const title = [alt, visible].find(value => value && value.length >= 8 &&
      !/^(?:view|shop|buy|claim|see|learn|click|order|add|target|image|product image)\b/i.test(value));
    matches.set(sku, title || matches.get(sku) || "");
  }
  return matches;
}

function targetDrawingProduct(body, html) {
  const section = body.match(/\b(?:product image|selected in the drawing[!\s🎉]*)\b([\s\S]{0,1000}?)\byou have until\b/iu)?.[1] || "";
  const product = section.split(/\r?\n/).map(cleanProductTitle).find(line => line.length >= 4 &&
    /\p{L}/u.test(line) && !/^(?:[\[.( ]*product image\b|shop now\b|my account\b|congratulations\b|hi[ ,]|sku[: #]|tcin[: #])/i.test(line));
  const image = String(html || "").slice(0, 200000).match(
    /https:\/\/target\.scene7\.com\/is\/image\/Target\/(GUEST_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=[?"'\s<>]|$)/i
  )?.[1];
  return { title: cleanProductTitle(product), imageUrl: image ? "https://target.scene7.com/is/image/Target/" + image : "" };
}

function cleanProductTitle(value) {
  return String(value || "").replace(/https?:\/\/\S+|[^\s@]+@[^\s@]+/gi, "").replace(/\s+/g, " ").trim().slice(0, 160);
}
const selectionSubject = /^(?:congratulations[!:.]\s+)?you(?: were| have been|['’]ve been) selected (?:in|for) (?:the|our|a) (?:(?:target|walmart|pok[eé]mon center|costco|sam['’]s club) )?(?:drawing|draw|raffle|lottery)[\s.!🎉]*$/iu;
// Positive notices are independent of catalog names. Less certain formats remain
// visible to the owner as review-only candidates, never as sellable stock.
const alternateSelectionSubject = /^(?:congratulations[!:.]\s+)?(?:you(?:['’]ve| have)? won|you(?: were| have been|['’]ve been) chosen (?:in|for|from)) (?:the|our|a) (?:(?:target|walmart|pok[eé]mon center|costco|sam['’]s club) )?(?:drawing|draw|raffle|lottery)[\s.!🎉]*$/iu;
const nonWinSubject = /\b(?:not (?:been )?selected|not chosen|not a winner|did(?: not|n['’]t) win|unsuccessful|(?:joined|entered|registered for) (?:the|our|a)|entry (?:confirmed|received|successful)|order (?:is |has been )?(?:confirmed|placed|cancell?ed|shipped|delivered)|payment (?:confirmed|failed)|shipping confirmation|out for delivery)\b/i;
const raffleContext = /\b(?:drawing|draw|raffle|lottery|selection|winner)\b/i;
const positiveBody = /\b(?:you(?: were| have been|['’]ve been) (?:selected|chosen)(?: in| for| from)?|you(?:['’]ve| have)? won|you are (?:a|the) winner)\b/i;
const negativeBody = /\b(?:not (?:been )?(?:selected|chosen)|did(?: not|n['’]t) win|not a winner|entry (?:confirmed|received))\b/i;
const normalize = text => String(text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const hash = (...fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const emailAddress = value => {
  const address = String(value || "").trim().toLowerCase();
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(address) && address.length <= 254 ? address : "";
};

function retailerForSender(sender) {
  const domain = String(sender || "").split("@").at(-1)?.toLowerCase() || "";
  const retailers = [["target.com", "Target"], ["walmart.com", "Walmart"], ["pokemoncenter.com", "Pokémon Center"],
    ["costco.com", "Costco"], ["samsclub.com", "Sam’s Club"]];
  return retailers.find(([root]) => domain === root || domain.endsWith("." + root))?.[1];
}

export function identifyRaffleWin({ subject, sender, text, html, receivedAt }, products) {
  const retailer = retailerForSender(sender);
  const body = String(text || "").slice(0, 36000).replace(/[’]/g, "'");
  const header = String(subject || "").normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!retailer || !Number.isFinite(receivedAt) || nonWinSubject.test(header)) return null;
  const confirmed = selectionSubject.test(header) || alternateSelectionSubject.test(header);
  const possible = !confirmed && (raffleContext.test(header) || /\b(?:congratulations|chosen|selected|purchase opportunity|purchase window)\b/i.test(header)) &&
    raffleContext.test(header + " " + body) && positiveBody.test(header + " " + body) && !negativeBody.test(body);
  if (!confirmed && !possible) return null;

  const textKey = " " + normalize(header + " " + body) + " ";
  const links = retailer === "Target" ? targetProductLinks(html) : new Map();
  const drawing = retailer === "Target" ? targetDrawingProduct(body, html) : {};
  const drawingTitle = normalize(drawing.title).replace(/^(?:pokemon trading card game|pokémon trading card game|pokemon tcg|pokémon tcg) /, "");
  const drawingTruncated = /(?:\.\.\.|…)\s*$/.test(drawing.title || "");
  const textSku = body.match(/\b(?:SKU|TCIN|item number)\s*[:#]\s*([a-z0-9][a-z0-9._-]{2,63})\b/i)?.[1]?.toUpperCase() || "";
  if (retailer === "Target") {
    for (const url of body.match(/https:\/\/[^\s<>"']+/gi) || []) {
      const linkedSku = targetProductSkuFromHref(url.replace(/[).,\]]+$/, ""));
      if (linkedSku && !links.has(linkedSku)) links.set(linkedSku, "");
    }
  }
  const sku = textSku || (links.size === 1 ? links.keys().next().value : "");
  const productUrl = links.has(sku) ? "https://www.target.com/p/-/A-" + sku : "";
  const candidates = products.filter(product => {
    if (normalize(product.retailer) !== normalize(retailer)) return false;
    const productSku = normalize(product.sku);
    const name = normalize(product.name);
    const shortName = name.replace(/^(?:pokemon trading card game|pokémon trading card game|pokemon tcg|pokémon tcg) /, "");
    if (drawing.imageUrl && String(product.imageUrl || "").split("?")[0] === drawing.imageUrl) return true;
    if (!drawingTruncated && drawingTitle.length >= 12 && shortName === drawingTitle) return true;
    return (sku && productSku === normalize(sku)) ||
      (productSku.length >= 5 && textKey.includes(" " + productSku + " ")) ||
      (name.length >= 8 && textKey.includes(" " + name + " "));
  });
  const labeledProduct = body.match(/^\s*(?:product(?: name)?|item(?: name)?|selected item)\s*:\s*([^\r\n]{4,160})/im)?.[1];
  const title = cleanProductTitle(labeledProduct || links.get(sku) || drawing.title);
  return { retailer, selectionNotice: confirmed, ...(possible ? { possibleSelection: true } : {}), productIds: candidates.map(row => row.id), sku,
    item: title || (candidates.length ? candidates.map(row => row.name).join(" / ").slice(0, 160) : ""),
    ...(drawing.imageUrl ? { imageUrl: drawing.imageUrl } : {}),
    ...(productUrl ? { productUrl } : {}),
    receivedAt, expiresAt: nextDayEasternExpiration(receivedAt) };
}

const checkoutSubject = /\b(?:order(?:\s+[\w’'-]+){0,3}\s+(?:confirmed|placed)|order confirmation|thanks? for (?:your (?:order|purchase)|shopping)|thank you for your (?:order|purchase)|purchase (?:confirmed|confirmation|complete(?:d)?)|checkout (?:successful|complete(?:d)?))\b/i;
const simulatedCheckout = /\b(?:test (?:email|order|checkout|purchase)|sample (?:email|order|checkout|purchase)|not (?:a real|an actual) (?:order|checkout|purchase))\b/i;
const shippingSubject = /shipp|deliver|transit|on (?:its|the) way|arriving today|tracking|cancel|package/i;
const failedCheckout = /\b(?:cancel(?:l?ed|lation)|payment failed|unconfirmed|not (?:been )?(?:confirmed|placed|completed|successful))\b/i;

function checkoutProductTitle(value) {
  return normalize(String(value).replace(/^\s*(?:\[image\s*:\s*|(?:product|item)(?: name)?\s*:\s*)/i, "")
    .replace(/^(?:\s*https?:\/\/\S+\s*)+$/i, ""));
}

function checkoutLineItems(body) {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const items = [];
  let start = 0;
  for (const [index, line] of lines.entries()) {
    const quantity = Number(line.match(/^(?:qty|quantity)\s*:?\s*(\d{1,4})\b/i)?.[1]);
    if (!quantity) continue;
    const preceding = lines.slice(Math.max(start, index - 12), index)
      .filter(candidate => !/^https?:\/\/|^\[[^\]]*\]\(https?:|^\$|^\d+\s*(?:items?|each)\b/i.test(candidate))
      .slice(-4);
    const titles = preceding.map((_, offset) => checkoutProductTitle(preceding.slice(offset).join(" "))).reverse();
    items.push({ titles, quantity });
    start = index + 1;
  }
  return items;
}

export function identifyRaffleCheckout({ subject, sender, text, html, recipientEmail, messageId, receivedAt, lineItemsOnly = false }, products) {
  const retailer = retailerForSender(sender);
  const body = String(text || "").slice(0, 36000);
  const header = String(subject || "").trim();
  if (!retailer || !recipientEmail || !messageId || !checkoutSubject.test(header) ||
      /^(?:fw[d]?|re)\s*:/i.test(header) || failedCheckout.test(header) || simulatedCheckout.test(header + " " + body)) return null;

  const skuKey = value => String(value || "").toUpperCase();
  const recommendations = /\b(?:up next,? just for you|recommended for you|you (?:may|might) also like|you may be interested in)\b/i;
  const orderText = body.split(recommendations, 1)[0];
  const orderHtml = String(html || "").split(recommendations, 1)[0];
  const links = retailer === "Target" ? targetProductLinks(orderHtml) : new Map();
  const explicitSkus = new Set(Array.from(
    orderText.matchAll(/\b(?:SKU|TCIN|item number)\s*[:#]\s*([a-z0-9][a-z0-9._-]{2,63})\b/gi),
    match => skuKey(match[1])));
  const linkedSkus = new Set(links.keys());
  for (const url of retailer === "Target" ? orderText.match(/https:\/\/[^\s<>"']+/gi) || [] : []) {
    const sku = targetProductSkuFromHref(url.replace(/[).,\]]+$/, ""));
    if (sku) linkedSkus.add(sku);
  }
  const retailerProducts = products.filter(product => normalize(product.retailer) === normalize(retailer));
  const productTitles = new Map(retailerProducts.map(product => {
    const publicTitle = publicProductDetails(product).name;
    return [product.id, [...new Set([product.name, publicTitle].filter(Boolean).map(checkoutProductTitle))]];
  }));
  const itemQuantities = new Map();
  for (const { titles, quantity } of checkoutLineItems(orderText)) {
    const exact = retailerProducts.filter(product => productTitles.get(product.id).some(name => titles.includes(name)));
    // A distinctive catalog title may end mid-word if the owner shortened it.
    const candidates = exact.length ? exact : retailerProducts.filter(product =>
      productTitles.get(product.id).some(name =>
        name.length >= 16 && name.split(" ").length >= 4 && titles.some(title => title.startsWith(name))));
    if (candidates.length === 1) {
      const id = candidates[0].id;
      itemQuantities.set(id, (itemQuantities.get(id) || 0) + quantity);
    }
  }
  const itemNames = new Set(orderText.split(/\r?\n/).map(checkoutProductTitle));
  const orderNumber = (header + "\n" + body).match(
    /\border\s*(?:(?:number|id)\s*[:#]?|#\s*:?)\s*([\w-]{5,64})\b/i
  )?.[1]?.toUpperCase();
  return retailerProducts.filter(product => {
    if (itemQuantities.has(product.id)) return true;
    if (lineItemsOnly) return false;
    if (explicitSkus.size) return explicitSkus.has(skuKey(product.sku));
    if (linkedSkus.size === 1 && linkedSkus.has(skuKey(product.sku))) return true;
    const name = normalize(product.name);
    return name.length >= 12 && itemNames.has(name);
  }).map(product => ({
    retailer, recipientEmail, productId: product.id, receivedAt, quantity: itemQuantities.get(product.id) || 1, verifiedLineItem: itemQuantities.has(product.id),
    id: hash("raffle-checkout-message", retailer, recipientEmail, product.id, messageId),
    ...(orderNumber ? { orderNumber, orderId: hash("raffle-checkout-order", retailer, recipientEmail, product.id, orderNumber) } : {})
  }));
}

export function identifyRaffleShipment(evidence, products) {
  const { subject, text, html } = evidence;
  if (/^(?:fw[d]?|re)\s*:/i.test(String(subject || "")) || simulatedCheckout.test(String(subject || "") + " " + String(text || ""))) return [];
  const status = cancellationFromSubject(subject) ? "cancelled" : shippingStatusFromMessage(subject, text);
  if (!status || status === "delivered" && !explicitDeliveryConfirmation(subject, text)) return [];
  const numbers = new Set(Array.from((subject + "\n" + text).matchAll(
    /\border\s*(?:(?:number|id)\s*[:#]?|#\s*:?)\s*([\w-]{5,64})\b/gi), match => retailerOrderNumber(match[1])).filter(Boolean));
  if (numbers.size !== 1) return [];
  const [number] = numbers;
  // Require an item line in the shipment itself. A bare profile/order match cannot identify a parcel.
  if (!checkoutLineItems(String(text || "")).length) return [];
  const tracking = trackingEvidenceFromEmail({ subject, text, html });
  // A verified item-specific status notice can omit a carrier link (for
  // example a delivery confirmation). Prior order verification is still required.
  const trackingNumbers = new Set(tracking.trackingNumber ? [tracking.trackingNumber] : []);
  const urls = String(html || "").match(/https?:\/\/[^\s"'< >]+/gi) || [];
  for (const part of [...String(text || "").split(/\r?\n/), ...urls]) {
    const match = trackingEvidenceFromEmail({ text: part }).trackingNumber;
    if (match) trackingNumbers.add(match);
  }
  if (trackingNumbers.size > 1) return [];
  const shipments = identifyRaffleCheckout({ ...evidence, lineItemsOnly: true,
    subject: "Order confirmation #" + number }, products) || [];
  // Messages with several item lines or several tracking links may describe separate parcels.
  // Wait for an item-specific update instead of assigning the first number to every item.
  if (checkoutLineItems(String(text || "")).length !== 1 || shipments.length !== 1) return [];
  return shipments.map(item => ({ ...item, orderNumber: number, status, ...tracking }));
}

export function approveRaffleWin(state, id, input, now = Date.now()) {
  const win = state.wins?.find(row => row.id === id);
  if (!win) throw new ShopError("Raffle win not found.", 404);
  if (win.review) throw new ShopError("This win has already been reviewed.", 409);
  if (input.dismiss === true) {
    win.review = { status: "dismissed", at: now };
    return win.review;
  }
  if (win.possibleSelection && !win.selectionNotice) throw new ShopError("This is a possible win, not a confirmed selection notice. Verify the original retailer notice before adding inventory.", 409);
  if (input.authorized !== true) throw new ShopError("Confirm the stock is authorized for this shop.");
  if (Date.parse(win.expiresAt) <= now) throw new ShopError("This win’s inventory window has expired.", 409);
  const product = state.products.find(row => row.id === input.productId);
  if (!product) throw new ShopError("Select a shop product.");
  if (normalize(product.retailer) !== normalize(win.retailer)) throw new ShopError("Select a product from the win’s retailer.");
  if (win.sku && product.sku !== win.sku) throw new ShopError("The selected product SKU does not match this win email.", 409);
  if (!win.sku && win.productIds?.length === 1 && win.productIds[0] !== product.id) {
    throw new ShopError("The selected product does not match this win email.", 409);
  }
  const needsVerifiedSku = !win.sku && win.productIds?.length !== 1;
  if (needsVerifiedSku && String(input.verifiedSku || "").trim().toUpperCase() !== product.sku) {
    throw new ShopError("Verify the exact SKU from this win email or its public item page before adding stock.", 409);
  }
  const allocation = importShopAllocation(state, { source: "linked-imap", sourceId: win.id,
    sku: product.sku, quantity: input.quantity, receivedAt: win.receivedAt }, now);
  if (!allocation) throw new ShopError("This inventory was already imported.", 409);
  for (const unit of state.allocations.filter(row => row.source === "linked-imap" && row.sourceId === win.id)) {
    if (win.expiresAt < unit.expiresAt) unit.expiresAt = win.expiresAt;
  }
  if (needsVerifiedSku) win.verifiedSku = product.sku;
  if (!product.productUrl && win.productUrl && product.sku === win.sku) product.productUrl = win.productUrl;
  win.review = { status: "stocked", at: now, productId: product.id, quantity: allocation.added };
  return win.review;
}

export function autoStockVerifiedWins(state, now = Date.now()) {
  const activeCategories = new Set((state.categories || []).filter(row => row.active).map(row => row.id));
  const availableProducts = state.products.filter(product => product.active && activeCategories.has(product.categoryId) &&
    Number.isSafeInteger(product.priceCents) && product.priceCents >= 0);
  const previousAllocations = new Set((state.allocations || []).filter(unit => unit.source === "linked-imap").map(unit => unit.sourceId));
  let stocked = 0;
  for (const win of state.wins || []) {
    if (!win.selectionNotice || !win.authenticated || win.review || previousAllocations.has(win.id) ||
        !(Date.parse(win.expiresAt) > now) || !winPhraseEnvelope(state, win)) continue;
    const winners = availableProducts.filter(product => {
      if (normalize(product.retailer) !== normalize(win.retailer)) return false;
      if (win.sku) return product.sku === win.sku;
      if (win.imageUrl && String(product.imageUrl || "").split("?")[0] === win.imageUrl) return true;
      if (/(?:\.\.\.|…)\s*$/.test(win.item || "")) return false;
      const title = value => normalize(value).replace(/^(?:pokemon trading card game|pokémon trading card game|pokemon tcg|pokémon tcg) /, "");
      const item = title(win.item);
      return item.length >= 12 && item === title(product.name);
    });
    if (winners.length !== 1) continue;
    const [product] = winners;
    if (win.productIds?.length && !win.productIds.includes(product.id)) continue;
    if (!win.sku) win.productIds = [product.id];
    const review = approveRaffleWin(state, win.id, { productId: product.id, authorized: true, quantity: 1 }, now);
    review.automatic = true;
    stocked++;
  }
  return stocked;
}

export function createLinkedWinScanner({ store, getSources, authenticate = authenticateRaffleWin }) {
  let running, lastResult, progress, error;
  let revision = randomUUID();
  // Retry a temporary transport disconnect once, with a fresh client. Never
  // retry an authentication, access restriction, or provider throttling error.
  async function scanSource(source, products, wins, checkouts, shipments, diagnostics) {
    const completed = new Set();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await scanSourceOnce(source, products, wins, checkouts, shipments, diagnostics, completed);
        if (attempt) diagnostics.recoveredInboxes++;
        return;
      } catch (failure) {
        const reason = failure.scanFailure || mailboxFailureReason(failure);
        if (attempt || !["connection_closed", "connection_timeout", "dns_failed"].includes(reason)) throw failure;
        diagnostics.reconnects++;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
  }
  async function scanSourceOnce(source, products, wins, checkouts, shipments, diagnostics, completed) {
    let client, deadline, commandDeadline;
    let timedOut = false;
    let phase = "connect";
    const stopOnTimeout = () => { timedOut = true; client?.close(); };
    const arm = nextPhase => {
      phase = nextPhase;
      clearTimeout(commandDeadline);
      commandDeadline = setTimeout(stopOnTimeout, commandDeadlineMs);
    };
    const idle = () => clearTimeout(commandDeadline);
    try {
      client = protectImapClient(source.client());
      deadline = setTimeout(stopOnTimeout, mailboxDeadlineMs);
      arm("connect");
      await client.connect();
      arm("open_inbox");
      const lock = await client.getMailboxLock("INBOX", { readOnly: true });
      try {
        const now = Date.now();
        const cutoff = Math.max(now - (source.hasRaffleTracking ? 30 : 7) * day, Date.parse(source.sinceAt || "") || 0);
        arm("search");
        const orderSubjects = ["order", "shopping", "purchase", "checkout", "shipped", "delivery", "delivered",
          "package", "tracking", "cancel", "on its way", "on the way", "arriving today", "in transit"];
        const orderTerms = (source.hasRaffleTracking ? orderSubjects : orderSubjects.slice(0, 4)).map(subject => ({ subject }));
        const terms = source.trackingRecipients
          ? source.trackingRecipients.map(to => ({ to }))
          : [...["raffle", "drawing", "lottery", "selected", "winner", "you won", "chosen", "congratulations",
            "selection", "purchase opportunity", "purchase window"].map(subject => ({ subject })), ...orderTerms];
        const uids = await client.search({ since: new Date(cutoff - day), or: terms }, { uid: true });
        if (!uids?.length) return;
        // Prioritize the newest messages; retain successful reads if an inbox later times out.
        const newest = [...uids].filter(uid => !completed.has("uid:" + uid))
          .sort((a,b) => Number(b) - Number(a));
        for (let offset = 0; offset < newest.length; offset += headerBatchSize) {
          arm("fetch_headers");
          const messages = await client.fetchAll(newest.slice(offset, offset + headerBatchSize),
            { uid: true, envelope: true, internalDate: true, size: true }, { uid: true });
          idle();
          for (const row of messages) {
            if (new Date(row.internalDate).getTime() < cutoff) completed.add("uid:" + row.uid);
          }
          const recent = messages.filter(row => {
            if (new Date(row.internalDate).getTime() < cutoff || completed.has("uid:" + row.uid)) return false;
            const subject = row.envelope?.subject;
            if (!subject) return true;
            const sender = row.envelope.from?.[0]?.address;
            const couldBeWin = !source.trackingRecipients &&
              /raffle|draw|lottery|select|winner|won|chosen|congratulations|purchase opportunity|purchase window/i.test(subject);
            const couldBeCheckout = checkoutSubject.test(subject) && !failedCheckout.test(subject);
            if ((!sender || retailerForSender(sender)) && (couldBeWin || couldBeCheckout ||
                (source.hasRaffleTracking && shippingSubject.test(subject)))) return true;
            completed.add("uid:" + row.uid);
            return false;
          });
          for (const row of recent.filter(row => row.size > maxNoticeBytes)) {
            diagnostics.oversized++;
            completed.add("uid:" + row.uid);
          }
          const eligible = recent.filter(row => Number.isFinite(row.size) && row.size <= maxNoticeBytes);
          if (!eligible.length) continue;
          const fetchBatchSize = source.trackingRecipients ? 1 : bodyBatchSize;
          for (let start = 0; start < eligible.length; start += fetchBatchSize) {
            const batch = [];
            let fetchFailure;
            arm("fetch_messages");
            try {
              // Drain the small IMAP response first; parsing and DNS verification
              // must not hold the async FETCH iterator open or stall the socket.
              for await (const message of client.fetch(eligible.slice(start, start + fetchBatchSize).map(row => row.uid),
                { uid: true, source: true, envelope: true, internalDate: true }, { uid: true })) {
                batch.push(message);
                arm("fetch_messages");
              }
            } catch (failure) {
              fetchFailure = failure;
            } finally {
              idle();
            }
            // Preserve every complete response even when a later message fails.
            for (const message of batch) {
              const key = message.uid != null ? "uid:" + message.uid :
                message.envelope?.messageId ? "message:" + message.envelope.messageId : null;
              if (!message.source || (key && completed.has(key))) continue;
              const sender = message.envelope?.from?.[0]?.address;
              const subject = message.envelope?.subject;
              const receivedAt = new Date(message.internalDate).getTime();
              let parsed;
              try { parsed = await simpleParser(message.source, { skipTextToHtml: true }); }
              catch { diagnostics.parseErrors++; if (key) completed.add(key); continue; }
              if (key) completed.add(key);
              diagnostics.examined++;
              const win = identifyRaffleWin({ sender, subject, receivedAt, text: parsed.text, html: parsed.html }, products);
              const recipients = [...new Set((message.envelope?.to || []).map(item => emailAddress(item.address)).filter(Boolean))];
              const mailboxEmail = emailAddress(source.mailboxEmail);
              const recipientEmail = recipients.length === 1 ? recipients[0] : "";
              if (!win) {
                diagnostics.notSelection++;
                const evidence = { sender, subject, recipientEmail, receivedAt, messageId: message.envelope?.messageId, parsed };
                const details = { ...evidence, text: parsed.text, html: parsed.html };
                const orders = identifyRaffleCheckout(details, products);
                if (source.hasRaffleTracking && shippingSubject.test(subject)) {
                  const notices = identifyRaffleShipment(details, products);
                  if (notices.length && await authenticate(message.source, { ...evidence, retailer: notices[0].retailer })) {
                    shipments.push(...notices.map(notice => ({ ...notice, receivedAt: parsed.date.getTime() })));
                    diagnostics.authenticatedShipments += notices.length;
                  }
                }
                if (orders?.length) {
                  diagnostics.checkoutMatches++;
                  if (await authenticate(message.source, { ...evidence, retailer: orders[0].retailer })) {
                    diagnostics.authenticatedCheckouts++;
                    checkouts.push(...orders.map(order => ({ ...order, receivedAt: parsed.date.getTime() })));
                  }
                }
                continue;
              }
              if (win.selectionNotice) diagnostics.selectionNotices++;
              else diagnostics.possibleNotices++;
              const messageKey = message.envelope?.messageId || hash(sender, subject, parsed.text);
              const authenticated = win.selectionNotice && await authenticate(message.source,
                { retailer: win.retailer, sender, recipientEmail, messageId: message.envelope?.messageId, subject, parsed, receivedAt });
              if (authenticated) {
                const signedExpiry = nextDayEasternExpiration(parsed.date.getTime());
                if (signedExpiry < win.expiresAt) win.expiresAt = signedExpiry;
              }
              const legacyId = hash(source.accountId || "operator", messageKey);
              const emailKey = recipientEmail || mailboxEmail;
              const messageIdentity = emailKey ? hash("raffle-win-email", emailKey, messageKey) : legacyId;
              wins.push({ ...win, id: messageIdentity, legacyId, messageIdentity, mailboxEmail, recipientEmail, authenticated,
                accountId: source.accountId || null });
            }
            if (fetchFailure) throw fetchFailure;
          }
        }
      } finally {
        idle();
        lock.release();
      }
    } catch (failure) {
      let reason = mailboxFailureReason(failure);
      if (["connection_closed", "mailbox_scan_failed"].includes(reason) && client?.successMailboxError) {
        const underlying = mailboxFailureReason(client.successMailboxError);
        if (underlying !== "mailbox_scan_failed") reason = underlying;
      }
      if (timedOut && ["connection_closed", "mailbox_scan_failed"].includes(reason)) reason = "connection_timeout";
      throw Object.assign(new Error("Mailbox scan failed"), { scanFailure: reason, scanPhase: phase });
    } finally {
      try {
        idle();
        if (client?.usable) {
          const logoutDeadline = setTimeout(() => client.close(), 5000);
          try { await client.logout().catch(() => client.close()); }
          finally { clearTimeout(logoutDeadline); }
        } else client?.close();
      } catch { /* Cleanup must not hide the original failure. */ }
      finally { clearTimeout(deadline); }
    }
  }
  async function scan() {
    const sources = await getSources();
    const { products, wins = [], allocations = [] } = await store.read();
    const trackingWinIds = new Set(allocations.filter(unit => unit.source === "linked-imap" && unit.status === "sold").map(unit => unit.sourceId));
    const trackingRecipientsByMailbox = new Map();
    for (const win of wins) {
      const recipient = emailAddress(win.recipientEmail);
      if (!recipient || !trackingWinIds.has(win.id)) continue;
      for (const mailbox of new Set([emailAddress(win.mailboxEmail), recipient].filter(Boolean))) {
        if (!trackingRecipientsByMailbox.has(mailbox)) trackingRecipientsByMailbox.set(mailbox, new Set());
        trackingRecipientsByMailbox.get(mailbox).add(recipient);
      }
    }
    const result = { mailboxes: sources.length, scanned: 0, wins: 0, updated: 0, autoStocked: 0, checkedOut: 0, failures: {},
      failedInboxes: [], scannedAt: null,
      diagnostics: { examined: 0, oversized: 0, parseErrors: 0, notSelection: 0, selectionNotices: 0, possibleNotices: 0, partialInboxes: 0,
        reconnects: 0, recoveredInboxes: 0, checkoutMatches: 0, authenticatedCheckouts: 0, autoLinkedTracking: 0, authenticatedShipments: 0, appliedTrackingUpdates: 0, failureStages: {} } };
    progress = { completed: 0, total: sources.length };
    let cursor = 0;
    const checkouts = [];
    const shipments = [];
    const completeReceipts = [];
    async function worker() {
      while (cursor < sources.length) {
        const index = cursor++;
        const source = sources[index];
        try {
          const matches = [];
          const mailboxCheckouts = [];
          const mailboxShipments = [];
          const trackingRecipients = trackingRecipientsByMailbox.get(emailAddress(source.mailboxEmail));
          try {
            await scanSource({ ...source, hasRaffleTracking: Boolean(trackingRecipients) },
              products, matches, mailboxCheckouts, mailboxShipments, result.diagnostics);
            completeReceipts.push(...mailboxCheckouts);
            result.scanned++;
          } catch (failure) {
            const reason = failure.scanFailure || mailboxFailureReason(failure);
            const stage = failure.scanPhase || "unknown";
            const stageKey = stage + ":" + reason;
            result.diagnostics.failureStages[stageKey] = (result.diagnostics.failureStages[stageKey] || 0) + 1;
            result.failures[reason] = (result.failures[reason] || 0) + 1;
            result.failedInboxes.push({
              label: source.label?.slice(0, 254) || (source.accountId ? "Linked customer inbox " : "Operator inbox ") + (index + 1),
              reason
            });
            if (matches.length) result.diagnostics.partialInboxes++;
            if (trackingRecipients?.size && reason === "connection_timeout") {
              // Complete an independent receipt search for the sold wins. A partial
              // result cannot establish that there is only one matching receipt.
              const focusedReceipts = [];
              const focusedShipments = [];
              try {
                await scanSourceOnce({ ...source, hasRaffleTracking: true, trackingRecipients: [...trackingRecipients] },
                  products, [], focusedReceipts, focusedShipments, result.diagnostics, new Set());
                const receipts = focusedReceipts.filter(receipt => trackingRecipients.has(receipt.recipientEmail));
                completeReceipts.push(...receipts);
                mailboxCheckouts.push(...receipts);
                mailboxShipments.push(...focusedShipments.filter(notice => trackingRecipients.has(notice.recipientEmail)));
                result.diagnostics.recoveredTrackingInboxes = (result.diagnostics.recoveredTrackingInboxes || 0) + 1;
              } catch {
                result.diagnostics.failedTrackingInboxes = (result.diagnostics.failedTrackingInboxes || 0) + 1;
              }
            }
          }
          checkouts.push(...mailboxCheckouts);
          shipments.push(...mailboxShipments);
          if (!matches.length && !mailboxCheckouts.length && !mailboxShipments.length) continue;
          const changes = await store.change(state => {
            state.wins ||= [];
            const byId = new Map(state.wins.map(win => [win.id, win]));
            const byMessage = new Map(state.wins.filter(win => win.messageIdentity).map(win => [win.messageIdentity, win]));
            let added = 0, updated = 0;
            for (const win of matches) {
              const legacy = byId.get(win.legacyId);
              const existing = byMessage.get(win.messageIdentity) || (legacy?.messageIdentity ? null : legacy);
              if (!existing) {
                const { legacyId: _legacyId, ...record } = win;
                byId.set(record.id, record);
                byMessage.set(record.messageIdentity, record);
                state.wins.push(record);
                added++;
                continue;
              }
              // Preserve the original ID for inventory units already tied to this notice.
              byMessage.set(win.messageIdentity, existing);
              if (existing.selectionNotice && !win.selectionNotice) continue;
              if (existing.authenticated && !win.authenticated) continue;
              if (win.sku && existing.sku && win.sku !== existing.sku) continue;
              const mailboxEmail = existing.mailboxEmail || win.mailboxEmail;
              const recipientEmail = existing.recipientEmail || win.recipientEmail;
              const sameRecipient = !existing.recipientEmail || existing.recipientEmail === win.recipientEmail;
              const authenticated = Boolean(existing.authenticated || (win.authenticated && sameRecipient &&
                (!existing.sku || existing.sku === win.sku) && (!existing.item || existing.item === win.item) &&
                (!existing.imageUrl || existing.imageUrl === win.imageUrl)));
              const expiresAt = authenticated && win.authenticated && win.expiresAt < existing.expiresAt ? win.expiresAt : existing.expiresAt;
              const productIds = win.productIds.length ? win.productIds : existing.productIds;
              const item = !existing.item || (/(?:\.\.\.|…)\s*$/.test(existing.item) && win.item && !/(?:\.\.\.|…)\s*$/.test(win.item)) ? win.item : existing.item;
              const sku = existing.sku || win.sku;
              const imageUrl = existing.imageUrl || win.imageUrl;
              const productUrl = existing.productUrl || (sku === win.sku ? win.productUrl : undefined);
              const stockedProduct = existing.review?.status === "stocked" && productUrl &&
                state.products.find(product => product.id === existing.review.productId && product.sku === sku &&
                  normalize(product.retailer) === normalize(existing.retailer) && !product.productUrl);
              if (stockedProduct) stockedProduct.productUrl = productUrl;
              if (stockedProduct || Boolean(existing.selectionNotice) !== win.selectionNotice || Boolean(existing.possibleSelection) !== Boolean(win.possibleSelection) || authenticated !== Boolean(existing.authenticated) || expiresAt !== existing.expiresAt || existing.messageIdentity !== win.messageIdentity ||
                  mailboxEmail !== existing.mailboxEmail || recipientEmail !== existing.recipientEmail || item !== existing.item || sku !== existing.sku || imageUrl !== existing.imageUrl || productUrl !== existing.productUrl ||
                  JSON.stringify(productIds) !== JSON.stringify(existing.productIds)) {
                Object.assign(existing, { authenticated, selectionNotice: win.selectionNotice, possibleSelection: Boolean(win.possibleSelection), expiresAt, messageIdentity: win.messageIdentity, mailboxEmail, recipientEmail, item, sku, productIds, ...(imageUrl ? { imageUrl } : {}), ...(productUrl ? { productUrl } : {}) });
                updated++;
              }
            }
            const checkedOut = mailboxCheckouts.sort((a, b) => a.receivedAt - b.receivedAt)
              .reduce((count, checkout) => count + applyRaffleCheckout(state, checkout), 0);
            const tracked = applyRaffleTrackingEvidence(state, [...mailboxCheckouts.filter(item => item.orderNumber), ...mailboxShipments]);
            return added || updated || checkedOut || tracked ? { added, updated, checkedOut, tracked } : undefined;
          });
          if (changes) {
            result.wins += changes.added;
            result.updated += changes.updated;
            result.checkedOut += changes.checkedOut;
            result.diagnostics.appliedTrackingUpdates += changes.tracked;
            revision = randomUUID();
          }
        } finally {
          progress.completed++;
        }
      }
    }
    const workers = await Promise.allSettled(Array.from({ length: Math.min(3, sources.length) }, worker));
    const failed = workers.find(worker => worker.status === "rejected");
    if (failed) throw failed.reason;
    const stock = await store.change(state => {
      const autoStocked = autoStockVerifiedWins(state);
      const checkedOut = checkouts.sort((a, b) => a.receivedAt - b.receivedAt)
        .reduce((count, checkout) => count + applyRaffleCheckout(state, checkout), 0);
      const autoLinked = autoLinkRaffleTracking(state, completeReceipts);
      const tracked = applyRaffleTrackingEvidence(state, [...checkouts.filter(item => item.orderNumber), ...shipments]);
      if (autoStocked || checkedOut || tracked || autoLinked) return { autoStocked, checkedOut, autoLinked, tracked };
    });
    if (stock) {
      result.autoStocked = stock.autoStocked;
      result.checkedOut += stock.checkedOut;
      result.diagnostics.autoLinkedTracking += stock.autoLinked;
      result.diagnostics.appliedTrackingUpdates += stock.tracked;
      revision = randomUUID();
    }
    result.scannedAt = new Date().toISOString();
    return (lastResult = result);
  }
  function sync() {
    if (!running) {
      error = null;
      progress = null;
      running = scan().catch(failure => {
        error = "Unable to complete the mailbox scan.";
        throw failure;
      }).finally(() => { running = null; });
    }
    return running;
  }
  return { sync, status: () => ({ running: Boolean(running), lastResult, progress, error, revision }) };
}
