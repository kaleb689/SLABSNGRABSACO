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
export function retailerCheckoutLimit(product) {
  return validInt(product.checkoutLimit, 1, 100) ? product.checkoutLimit : product.sku === "1013645543" ? 1 : 2;
}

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
    (unit.source !== "linked-imap" || Boolean(wins.get(unit.sourceId)?.selectionNotice && winPhraseEnvelope(state, wins.get(unit.sourceId)))));
}

function listingInventory(state, now) {
  const eligible = new Map();
  for (const unit of sellableUnits(state, now).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id))) {
    if (!eligible.has(unit.productId)) eligible.set(unit.productId, []);
    eligible.get(unit.productId).push(unit);
  }
  const used = new Map();
  const unavailable = new Map();
  for (const unit of state.allocations) {
    if (!["reserved", "sold", "checked-out"].includes(unit.status)) continue;
    if (Date.parse(unit.expiresAt) > now) {
      if (!unavailable.has(unit.productId)) unavailable.set(unit.productId, []);
      unavailable.get(unit.productId).push(unit);
    }
    if (unit.listingLimitId) used.set(unit.listingLimitId, (used.get(unit.listingLimitId) || 0) + 1);
  }
  return new Map(state.products.map(product => {
    const units = eligible.get(product.id) || [];
    const limit = product.listingLimit;
    const remaining = limit ? Math.max(0, limit.quantity - (used.get(limit.id) || 0)) : null;
    const posted = remaining === null ? units : units.slice(0, remaining);
    const depleted = (unavailable.get(product.id) || []).filter(unit => !limit || unit.listingLimitId === limit.id);
    return [product.id, { units, posted, remaining, depleted, withheld: Boolean(product.stockWithheld) }];
  }));
}

export function shopListingQuantities(state, now = Date.now()) {
  return Object.fromEntries([...listingInventory(state, now)].map(([id, { units, posted, remaining, withheld }]) =>
    [id, { ready: units.length, posted: withheld ? 0 : posted.length, remaining }]));
}

function queueRemovedStock(state, product, units) {
  if (!units.length) return;
  const byWin = new Map((state.wins || []).map(win => [win.id, win]));
  const removed = units.map(unit => {
    const win = unit.source === "linked-imap" ? byWin.get(unit.sourceId) : null;
    return { id: unit.id, email: win?.recipientEmail || win?.mailboxEmail || null };
  });
  state.removalNotices ||= [];
  state.removalNotices.push({ id: randomUUID(), name: product.name, sku: product.sku, removed, sent: 0 });
}

export function setShopListingQuantity(state, productId, quantity, now = Date.now()) {
  const product = state.products.find(row => row.id === productId);
  if (!product) throw new ShopError("Product not found.", 404);
  if (quantity !== null && !validInt(quantity, 0, 10000)) {
    throw new ShopError("Set a whole-number quantity from 0 to 10,000, or choose all eligible units.");
  }
  const before = listingInventory(state, now).get(productId).posted;
  if (quantity === null) delete product.listingLimit;
  else product.listingLimit = { quantity, id: randomUUID() };
  const inventory = listingInventory(state, now).get(productId);
  const visible = new Set(inventory.posted.map(unit => unit.id));
  const removed = before.filter(unit => !visible.has(unit.id));
  if (!product.stockWithheld && product.active && state.categories.some(category => category.id === product.categoryId && category.active)) {
    queueRemovedStock(state, product, removed);
  }
  return { ready: inventory.units.length, posted: inventory.withheld ? 0 : inventory.posted.length, removed: inventory.withheld ? 0 : removed.length };
}

export function setShopStockWithheld(state, sku, withheld, now = Date.now()) {
  const product = state.products.find(row => row.sku === sku);
  if (!product) throw new ShopError("Product not found.", 404);
  if (withheld) product.stockWithheld = true;
  else delete product.stockWithheld;
  const posted = shopCatalog(state, now).products.find(row => row.id === product.id)?.available ?? 0;
  return { posted };
}

export function removeShopAllocation(state, unit) {
  const product = state.products.find(row => row.id === unit.productId);
  if (product) queueRemovedStock(state, product, [unit]);
  unit.status = "removed";
}

export function applyRaffleCheckout(state, checkout, now = Date.now()) {
  if (state.allocations.some(unit => unit.retailerCheckout &&
    (unit.retailerCheckout.id === checkout.id ||
      (checkout.orderId && unit.retailerCheckout.orderId === checkout.orderId)))) return 0;

  const product = state.products.find(row => row.id === checkout.productId);
  if (!product || product.retailer.toLowerCase() !== checkout.retailer.toLowerCase()) return 0;
  const wins = new Map((state.wins || []).filter(win => win.selectionNotice &&
    win.recipientEmail?.toLowerCase() === checkout.recipientEmail &&
    win.receivedAt <= checkout.receivedAt && checkout.receivedAt < Date.parse(win.expiresAt)).map(win => [win.id, win]));
  const candidates = state.allocations.filter(unit => unit.source === "linked-imap" && unit.productId === product.id &&
    Date.parse(unit.expiresAt) > now && checkout.receivedAt < Date.parse(unit.expiresAt) &&
    emailAllocationMatches(unit, product, wins.get(unit.sourceId)));
  if (new Set(candidates.map(unit => unit.sourceId)).size !== 1) return 0;
  if (candidates.some(row => ["reserved", "sold"].includes(row.status))) return 0;
  const quantity = validInt(checkout.quantity, 1, 10000) ? checkout.quantity : 1;
  const units = candidates.filter(row => row.status === "available")
    .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt) || left.id.localeCompare(right.id))
    .slice(0, quantity);
  if (!units.length) return 0;

  const listing = listingInventory(state, now).get(product.id);
  const posted = new Set(listing.posted.map(unit => unit.id));
  queueRemovedStock(state, product, units);
  for (const unit of units) {
    if (product.listingLimit && posted.has(unit.id)) unit.listingLimitId = product.listingLimit.id;
    else delete unit.listingLimitId;
    unit.status = "checked-out";
    unit.retailerCheckout = { id: checkout.id, orderId: checkout.orderId, receivedAt: checkout.receivedAt };
  }
  return units.length;
}

const targetCatalogTitles = new Map([
  ["1012850570", ["30TH UPC DAY", "Pokémon Trading Card Game: 30th Celebration Ultra-Premium Collection- Day"]],
  ["1013645543", ["UNOVA HEAVY HITTERS", "Pokémon Trading Card Game: Unova Heavy Hitters Premium Collection"]],
  ["1012438500", ["One Piece Card Game: Vinsmoke", "One Piece Card Game: Vinsmoke Sanji/Charlotte Pudding - Illustration Box IB-09"]],
  ["1012438501", ["One Piece Card Game - Shanks/B", "One Piece Card Game - Shanks/Benn.Beckman - Illustration Box IB-10"]]
]);

export function shopProductUrl(product) {
  if (!product) return "";
  if (product.productUrl) return product.productUrl;
  return product.retailer?.trim().toLowerCase() === "target" && /^\d{8,10}$/.test(product.sku)
    ? "https://www.target.com/p/-/A-" + product.sku : "";
}

function publicProductDetails(product) {
  if (product.retailer?.trim().toLowerCase() !== "target" || !/^\d{8,10}$/.test(product.sku)) return {};
  const titles = targetCatalogTitles.get(product.sku);
  return {
    name: product.name === titles?.[0] ? titles[1] : product.name,
    productUrl: shopProductUrl(product)
  };
}

export function shopCatalog(state, now = Date.now(), { includeSoldOut = false } = {}) {
  const categories = state.categories.filter(row => row.active);
  const inventory = listingInventory(state, now);
  const products = state.products
    .filter(product => {
      const { posted, depleted } = inventory.get(product.id);
      return product.active && !product.stockWithheld && (posted.length || includeSoldOut && depleted.length) &&
        categories.some(category => category.id === product.categoryId);
    })
    .map(product => {
      const { listingLimit, ...listing } = product;
      const { posted, depleted } = inventory.get(product.id);
      const expiresAt = posted[0]?.expiresAt || depleted.map(unit => unit.expiresAt).sort().at(-1);
      return { ...listing, ...publicProductDetails(product), checkoutLimit: retailerCheckoutLimit(product),
        available: posted.length, stockTotal: posted.length + depleted.length, expiresAt,
        ...quoteRaffleProduct(product, 1, state.discounts, now) };
    });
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
    if (current?.listingLimit) row.listingLimit = current.listingLimit;
    if (current?.stockWithheld) row.stockWithheld = true;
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
    if (input.checkoutLimit !== undefined && !validInt(input.checkoutLimit, 1, 100)) {
      throw new ShopError("Enter a checkout limit from 1 to 100.");
    }
    const checkoutLimit = input.checkoutLimit ?? current?.checkoutLimit;
    Object.assign(row, { sku, retailer, shipping, imageUrl, ...(checkoutLimit === undefined ? {} : { checkoutLimit }), ...(productUrl ? { productUrl } : {}), categoryId: input.categoryId, priceCents: input.priceCents });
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

export const pointTiers = [10, 25, 50];

export function rafflePointsEarned(order) {
  return order.lines.reduce((total, line) => total + line.quantity, 0);
}

export function rafflePointBalance(state, accountId) {
  return state.orders.reduce((balance, order) => {
    if (order.accountId !== String(accountId) || order.status === "expired") return balance;
    return balance + (order.status === "paid" ? rafflePointsEarned(order) : 0) - (order.pointsRedeemed || 0);
  }, 0);
}

export function raffleDiscountedTotal(total, points) {
  return total - Math.round(total * points / 100);
}

export function stripeRaffleItems(order) {
  const items = [];
  let runningSubtotal = 0;
  let runningTotal = 0;
  for (const line of order.lines) {
    runningSubtotal += line.unitCents * line.quantity;
    const newTotal = raffleDiscountedTotal(runningSubtotal, order.pointsRedeemed || 0);
    const lineTotal = newTotal - runningTotal;
    runningTotal = newTotal;
    const unitAmount = Math.floor(lineTotal / line.quantity);
    const remainder = lineTotal % line.quantity;
    for (const [quantity, cents] of [[line.quantity - remainder, unitAmount], [remainder, unitAmount + 1]]) {
      if (quantity) items.push({ quantity, price_data: {
        currency: "usd", unit_amount: cents, product_data: { name: line.name }
      } });
    }
  }
  return items;
}

export function reserveShopOrder(state, account, cart, requestId, now = Date.now(), points = 0) {
  const accountId = String(account.id);
  if (!shopId(requestId) || !Array.isArray(cart) || !cart.length || cart.length > 20) {
    throw new ShopError("Choose up to 20 products for checkout.");
  }
  const fingerprint = JSON.stringify(cart.map(line => [line?.productId, line?.quantity]).sort());
  const earlier = state.orders.find(row => row.accountId === accountId && row.requestId === requestId);
  if (earlier) {
    if (earlier.fingerprint !== fingerprint || (earlier.pointsRedeemed || 0) !== points) throw new ShopError("Start a new checkout for the changed cart.", 409);
    return earlier;
  }
  if (state.orders.some(row => row.accountId === accountId && ["creating", "reserved"].includes(row.status))) {
    throw new ShopError("Finish or cancel your existing checkout before starting another.", 409);
  }
  if (points !== 0 && (!pointTiers.includes(points) || rafflePointBalance(state, accountId) < points)) {
    throw new ShopError("You don’t have enough points for that discount.", 409);
  }
  const catalog = shopCatalog(state, now);
  const inventory = listingInventory(state, now);
  const seen = new Set();
  const lines = cart.map(line => {
    const { productId, quantity } = line ?? {};
    if (!validInt(quantity, 1, 100) || seen.has(productId)) throw new ShopError("Invalid or duplicate cart quantity.");
    seen.add(productId);
    const product = catalog.products.find(row => row.id === productId);
    if (!product || product.available < quantity) throw new ShopError("A selected product has insufficient inventory.", 409);
    const units = inventory.get(productId).posted.slice(0, quantity);
    return { productId, sku: product.sku, name: product.name, quantity, unitCents: product.unitCents,
      imageUrl: product.imageUrl, productUrl: product.productUrl, discountId: product.discountId, allocationIds: units.map(unit => unit.id) };
  });
  const subtotalCents = lines.reduce((total, line) => total + line.unitCents * line.quantity, 0);
  if (points && subtotalCents === 0) throw new ShopError("A discount is not needed on a free cart.");
  const totalCents = raffleDiscountedTotal(subtotalCents, points);
  if (totalCents > 99999999 || (totalCents > 0 && totalCents < 50)) {
    throw new ShopError("Checkout must be free or between $0.50 and $999,999.99.");
  }
  const order = { id: randomUUID(), accountId, discordUserId: String(account.discordUserId), email: account.email,
    fingerprint, requestId, lines, subtotalCents, totalCents, pointsRedeemed: points, status: "creating", createdAt: now,
    stripeExpiresAt: Math.floor(now / 1000) + 35 * 60 };
  const limits = new Map(state.products.map(product => [product.id, product.listingLimit?.id]));
  const ids = new Set(lines.flatMap(line => line.allocationIds));
  for (const unit of state.allocations) {
    if (!ids.has(unit.id)) continue;
    Object.assign(unit, { status: "reserved", orderId: order.id, listingLimitId: limits.get(unit.productId) });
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
    pointsEarned: order.status === "paid" ? rafflePointsEarned(order) : 0, pointsRedeemed: order.pointsRedeemed || 0,
    lines: order.lines.map(({ productId, name, sku, quantity, unitCents }) => ({ productId, name, sku, quantity, unitCents })) };
}
