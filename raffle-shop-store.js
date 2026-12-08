import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { nextDayEasternExpiration, isShopAllocationAvailable } from "./raffle-shop-expiration.js";
import { quoteRaffleProduct } from "./raffle-shop-pricing.js";

export const shopId = value => /^[a-zA-Z0-9_-]{1,64}$/.test(String(value ?? ""));
export const snowflake = value => /^\d{17,22}$/.test(String(value ?? ""));
export const purchaseType = "raffle_shop";
const tables = ["categories", "products", "discounts", "allocations", "orders"];
const cleanText = (value, max) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const validInt = (value, min, max) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
export class ShopError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function createShopStore(dataDir) {
  const file = path.join(dataDir, "raffle-shop.json");
  let tail = Promise.resolve();
  async function read() {
    try {
      const state = JSON.parse(await fs.readFile(file, "utf8"));
      if (state.version !== 1 || tables.some(table => !Array.isArray(state[table]))) {
        throw new Error("Invalid raffle shop data");
      }
      return state;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { version: 1, ...Object.fromEntries(tables.map(table => [table, []])) };
    }
  }
  function change(edit) {
    const job = tail.then(async () => {
      const state = await read();
      const result = await edit(state);
      if (result === undefined) return;
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      const tmp = file + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
        await fs.rename(tmp, file);
      } finally {
        await fs.rm(tmp, { force: true });
      }
      return result;
    });
    tail = job.catch(() => {});
    return job;
  }
  return { read, change };
}

export function emailAllocationMatches(unit, product, win) {
  if (unit.source !== "linked-imap") return true;
  if (!product || !win || win.review?.productId !== product.id) return false;
  const sku = win.sku || win.verifiedSku;
  return sku ? sku === product.sku :
    win.productIds?.length === 1 && win.productIds[0] === product.id;
}

export function fulfillmentEmailKey(email) {
  return createHash("sha256").update("raffle-fulfillment-recipient:").update(String(email || "").trim().toLowerCase()).digest("hex");
}

export function winPhraseEnvelope(state, win) {
  if (!win?.recipientEmail) return null;
  if (win.fulfillmentPhrase) return { envelope: win.fulfillmentPhrase, scope: win.id };
  const scope = "email:" + fulfillmentEmailKey(win.recipientEmail);
  const envelope = state.fulfillmentByEmail?.[scope.slice(6)];
  return envelope ? { envelope, scope } : null;
}

function sellableUnits(state, now) {
  const products = new Map(state.products.map(product => [product.id, product]));
  const wins = new Map((state.wins || []).map(win => [win.id, win]));
  return state.allocations.filter(unit => isShopAllocationAvailable(unit, now) &&
    emailAllocationMatches(unit, products.get(unit.productId), wins.get(unit.sourceId)) &&
    (unit.source !== "linked-imap" || Boolean(winPhraseEnvelope(state, wins.get(unit.sourceId)))));
}

export function shopCatalog(state, now = Date.now()) {
  const categories = state.categories.filter(row => row.active);
  const available = new Map();
  for (const item of sellableUnits(state, now)) {
    const stock = available.get(item.productId) || { available: 0, expiresAt: item.expiresAt };
    stock.available++;
    if (item.expiresAt < stock.expiresAt) stock.expiresAt = item.expiresAt;
    available.set(item.productId, stock);
  }
  const products = state.products
    .filter(product => product.active && available.has(product.id) && categories.some(c => c.id === product.categoryId))
    .map(product => ({ ...product, ...available.get(product.id), ...quoteRaffleProduct(product, 1, state.discounts, now) }));
  const saleIds = new Set(products.map(product => product.discountId));
  const discounts = state.discounts.filter(discount => discount.scope === "store" && saleIds.has(discount.id));
  return { categories, products, discounts };
}

export function saveShopSetting(state, table, input, id = randomUUID()) {
  if (!["categories", "products", "discounts"].includes(table) || !shopId(id)) throw new ShopError("Invalid catalog setting.");
  const current = state[table].find(item => item.id === id);
  const name = cleanText(input.name, table === "products" ? 160 : 80);
  if (!name || typeof input.active !== "boolean") throw new ShopError("Enter a name and activation status.");
  const row = { id, name, active: input.active };
  if (table === "products") {
    const sku = cleanText(input.sku, 64).toUpperCase();
    const retailer = cleanText(input.retailer, 60);
    const shipping = cleanText(input.shipping, 200);
    if (current && (sku !== current.sku || retailer.toLowerCase() !== current.retailer.toLowerCase()) &&
        state.allocations.some(unit => unit.productId === id && unit.source === "linked-imap")) {
      throw new ShopError("This product has email-linked inventory. Create a separate product for a different SKU or retailer.", 409);
    }
    let imageUrl = "";
    if (input.imageUrl) {
      let url;
      try { url = new URL(input.imageUrl); } catch { throw new ShopError("Enter a valid HTTPS image URL."); }
      if (url.protocol !== "https:" || url.username || url.password || url.href.length > 500) {
        throw new ShopError("Enter a valid HTTPS image URL.");
      }
      imageUrl = url.href;
    }
    let productUrl = "";
    const itemLink = input.productUrl ?? current?.productUrl;
    if (itemLink) {
      let url;
      try { url = new URL(itemLink); } catch { throw new ShopError("Enter a valid HTTPS product URL."); }
      if (url.protocol !== "https:" || url.username || url.password || url.href.length > 500) {
        throw new ShopError("Enter a valid HTTPS product URL.");
      }
      url.search = "";
      url.hash = "";
      if (retailer.toLowerCase() === "target" &&
          (!/^(?:[a-z0-9-]+\.)*target\.com$/i.test(url.hostname) ||
           url.pathname.match(/^\/p(?:\/[^/]+)?\/-\/A-(\d{8,10})\/?$/i)?.[1] !== sku)) {
        throw new ShopError("Enter the public Target product page URL for this SKU.");
      }
      productUrl = url.href;
    }
    if (!shopId(sku) || !retailer || !shipping || !validInt(input.priceCents, 0, 99999999) ||
        !state.categories.some(category => category.id === input.categoryId) ||
        state.products.some(product => product.sku === sku && product.id !== id)) {
      throw new ShopError("Enter a unique SKU, category, price, retailer and shipping details.");
    }
    Object.assign(row, { sku, retailer, shipping, imageUrl, ...(productUrl ? { productUrl } : {}), categoryId: input.categoryId, priceCents: input.priceCents });
  }
  if (table === "discounts") {
    const { scope, kind, targetId, startsAt, endsAt } = input;
    const targets = { category: state.categories, product: state.products };
    if (!["store", "category", "product"].includes(scope) ||
        (scope !== "store" && !targets[scope].some(item => item.id === targetId)) ||
        !["percent", "fixed"].includes(kind) ||
        (startsAt != null && !Number.isFinite(startsAt)) ||
        (endsAt != null && !Number.isFinite(endsAt)) ||
        (startsAt != null && endsAt != null && startsAt >= endsAt)) {
      throw new ShopError("Enter a valid discount scope and schedule.");
    }
    const field = kind === "percent" ? "basisPoints" : "amountCents";
    if (!validInt(input[field], 1, kind === "percent" ? 10000 : 99999999)) {
      throw new ShopError("Enter a valid discount amount.");
    }
    Object.assign(row, { scope, targetId: scope === "store" ? null : targetId, kind, [field]: input[field],
      startsAt: startsAt ?? null, endsAt: endsAt ?? null });
  }
  if (current) state[table][state[table].indexOf(current)] = row;
  else state[table].push(row);
  return row;
}

export function importShopAllocation(state, { sourceId, sku, quantity, receivedAt, source }, now = Date.now()) {
  if (state.allocations.some(row => row.sourceId === sourceId && row.source === source)) return;
  const product = state.products.find(row => row.sku === String(sku ?? "").trim().toUpperCase());
  if (!product || !shopId(sourceId) || !validInt(quantity, 1, 1000) ||
      !Number.isFinite(receivedAt) || receivedAt > now + 300000) {
    throw new ShopError("Invalid inventory allocation or unknown SKU.");
  }
  const expiresAt = nextDayEasternExpiration(receivedAt);
  const rows = Array.from({ length: quantity }, () => ({
    id: randomUUID(), productId: product.id, source, sourceId, receivedAt, expiresAt,
    status: Date.parse(expiresAt) > now ? "available" : "expired"
  }));
  state.allocations.push(...rows);
  return { added: rows.length, expiresAt };
}

export function reserveShopOrder(state, account, cart, requestId, now = Date.now()) {
  const accountId = String(account.id);
  if (!shopId(requestId) || !Array.isArray(cart) || !cart.length || cart.length > 20) {
    throw new ShopError("Choose up to 20 products for checkout.");
  }
  const fingerprint = JSON.stringify(cart.map(line => [line?.productId, line?.quantity]).sort());
  const earlier = state.orders.find(row => row.accountId === accountId && row.requestId === requestId);
  if (earlier) {
    if (earlier.fingerprint !== fingerprint) throw new ShopError("Start a new checkout for the changed cart.", 409);
    return earlier;
  }
  if (state.orders.some(row => row.accountId === accountId && ["creating", "reserved"].includes(row.status))) {
    throw new ShopError("Finish or cancel your existing checkout before starting another.", 409);
  }
  const catalog = shopCatalog(state, now);
  const availableUnits = sellableUnits(state, now);
  const seen = new Set();
  const lines = cart.map(line => {
    const { productId, quantity } = line ?? {};
    if (!validInt(quantity, 1, 100) || seen.has(productId)) throw new ShopError("Invalid or duplicate cart quantity.");
    seen.add(productId);
    const product = catalog.products.find(row => row.id === productId);
    if (!product || product.available < quantity) throw new ShopError("A selected product has insufficient inventory.", 409);
    const units = availableUnits.filter(row => row.productId === productId)
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)).slice(0, quantity);
    return { productId, sku: product.sku, name: product.name, quantity, unitCents: product.unitCents,
      discountId: product.discountId, allocationIds: units.map(unit => unit.id) };
  });
  const totalCents = lines.reduce((total, line) => total + line.unitCents * line.quantity, 0);
  if (totalCents > 99999999 || (totalCents > 0 && totalCents < 50)) {
    throw new ShopError("Checkout must be free or between $0.50 and $999,999.99.");
  }
  const order = { id: randomUUID(), accountId, discordUserId: String(account.discordUserId), email: account.email,
    fingerprint, requestId, lines, totalCents, status: "creating", createdAt: now,
    stripeExpiresAt: Math.floor(now / 1000) + 35 * 60 };
  const ids = new Set(lines.flatMap(line => line.allocationIds));
  for (const unit of state.allocations) {
    if (ids.has(unit.id)) Object.assign(unit, { status: "reserved", orderId: order.id });
  }
  state.orders.push(order);
  return order;
}

export function applyShopSession(state, session, now = Date.now()) {
  if (session.metadata?.purchase_type !== purchaseType) return;
  const order = state.orders.find(row => row.id === session.metadata.shop_order_id);
  if (!order || order.accountId !== session.client_reference_id || session.mode !== "payment" ||
      (order.sessionId && session.id !== order.sessionId) || session.amount_total !== order.totalCents ||
      session.currency !== "usd") throw new Error("Stripe raffle shop session mismatch");
  if (order.status === "paid" || order.status === "expired") return order;
  order.sessionId = session.id;
  const paid = session.status === "complete" && (session.payment_status === "paid" ||
    (order.totalCents === 0 && session.payment_status === "no_payment_required"));
  if (paid || session.status === "expired") {
    order.status = paid ? "paid" : "expired";
    order.checkoutUrl = null;
    if (paid) order.paidAt = now;
    for (const unit of state.allocations.filter(row => row.orderId === order.id)) {
      unit.status = paid ? "sold" : Date.parse(unit.expiresAt) > now ? "available" : "expired";
      if (!paid) delete unit.orderId;
    }
  } else {
    order.status = "reserved";
    order.checkoutUrl = session.url;
  }
  return order;
}

export function publicShopOrder(order) {
  return { id: order.id, status: order.status, createdAt: order.createdAt, paidAt: order.paidAt,
    checkoutUrl: order.status === "reserved" ? order.checkoutUrl : null, totalCents: order.totalCents,
    lines: order.lines.map(({ productId, name, sku, quantity, unitCents }) => ({ productId, name, sku, quantity, unitCents })) };
}
