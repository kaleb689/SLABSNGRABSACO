import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ShopError, emailAllocationMatches } from "./raffle-shop-store.js";

export function createPhraseCodec(secret = process.env.SUBMISSION_ENCRYPTION_KEY) {
  function key() {
    if (!secret) throw new ShopError("Raffle fulfillment encryption is unavailable.", 503);
    return createHash("sha256").update("raffle-shop-fulfillment:v1\0").update(secret).digest();
  }
  return {
    seal(value, winId) {
      const phrase = typeof value === "string" ? value.trim() : "";
      if (!phrase || phrase.length > 160 || /[\p{Cc}`]/u.test(phrase)) {
        throw new ShopError("Enter a fulfillment code phrase of up to 160 characters on one line.");
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key(), iv);
      cipher.setAAD(Buffer.from(winId, "utf8"));
      const data = Buffer.concat([cipher.update(phrase, "utf8"), cipher.final()]);
      return { iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
    },
    open(value, winId) {
      const cipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(value.iv, "base64"));
      cipher.setAAD(Buffer.from(winId, "utf8"));
      cipher.setAuthTag(Buffer.from(value.tag, "base64"));
      return Buffer.concat([cipher.update(Buffer.from(value.data, "base64")), cipher.final()]).toString("utf8");
    }
  };
}

export function saveWinFulfillment(state, win, phrase, codec) {
  if (!win || !/^[^\s<>@:`]+@[^\s<>@:`]+\.[^\s<>@:`]+$/.test(win.recipientEmail || "")) throw new ShopError("This win needs an identified recipient email before it can deliver a code phrase.", 409);
  const units = state.allocations.filter(unit => unit.source === "linked-imap" && unit.sourceId === win.id);
  if (units.length !== 1 || units[0].status !== "available" || Date.parse(units[0].expiresAt) <= Date.now()) {
    throw new ShopError("A fulfillment phrase can be set on one available, unreserved win unit.", 409);
  }
  const product = state.products.find(product => product.id === units[0].productId);
  if (!emailAllocationMatches(units[0], product, win)) throw new ShopError("Verify this win's SKU first.", 409);
  win.fulfillmentPhrase = codec.seal(phrase, win.id);
  return { configured: true };
}

export function paidWinPhrases(state, order, codec) {
  if (order.status !== "paid") return [];
  const units = new Map(state.allocations.map(unit => [unit.id, unit]));
  const wins = new Map((state.wins || []).map(win => [win.id, win]));
  const delivered = new Set(order.phraseDeliveredIds || []);
  const entries = [];
  for (const line of order.lines) {
    for (const id of line.allocationIds || []) {
      const unit = units.get(id);
      if (!unit || unit.source !== "linked-imap" || delivered.has(id)) continue;
      const win = wins.get(unit.sourceId);
      if (!win?.fulfillmentPhrase) continue;
      if (!win.recipientEmail || unit.orderId !== order.id || unit.status !== "sold" || unit.productId !== line.productId ||
          !emailAllocationMatches(unit, { id: line.productId, sku: line.sku }, win)) {
        throw new Error("Raffle fulfillment allocation mismatch");
      }
      entries.push({ id, pair: win.recipientEmail + ":" + codec.open(win.fulfillmentPhrase, win.id) });
    }
  }
  return entries;
}
