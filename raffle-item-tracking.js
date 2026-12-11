import { ShopError } from "./raffle-shop-store.js";
import { evaluateVerifiedEmailShippingTransition } from "./shipping-tracking-policy.js";

export const retailerOrderNumber = value => {
  const number = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z0-9][A-Z0-9-]{4,63}$/.test(number) ? number : "";
};

function trackingIndex(state) {
  return {
    units: new Map(state.allocations.map(unit => [unit.id, unit])),
    wins: new Map((state.wins || []).map(win => [win.id, win]))
  };
}

function purchasedItems({ units, wins }, order) {
  if (order.status !== "paid") return [];
  return order.lines.flatMap(line => (line.allocationIds || []).flatMap(id => {
    const unit = units.get(id);
    if (unit?.source !== "linked-imap" || unit.status !== "sold" ||
        unit.orderId !== order.id || unit.productId !== line.productId) return [];
    const win = wins.get(unit.sourceId);
    if (!win?.recipientEmail) return [];
    return [{ unit, win, line }];
  }));
}

export function raffleTrackingForAccount(state, accountId) {
  const index = trackingIndex(state);
  return state.orders.filter(order => order.accountId === String(accountId)).flatMap(order =>
    purchasedItems(index, order).map(({ unit, line, win }) => {
      const tracking = unit.raffleTracking;
      return { id: unit.id, shopOrderId: order.id, name: line.name, sku: line.sku, imageUrl: line.imageUrl,
        retailer: win.retailer, orderNumber: tracking?.orderNumber || null,
        status: tracking?.status || "pending_verification",
        carrier: tracking?.carrier || null, trackingUrl: tracking?.trackingUrl || null,
        updatedAt: tracking?.updatedAt || null };
    })).reverse();
}

export function claimRaffleTracking(state, accountId, allocationId, rawNumber) {
  const orderNumber = retailerOrderNumber(rawNumber);
  if (!orderNumber) throw new ShopError("Enter the retailer order number from your confirmation email.");
  const order = state.orders.find(row => row.accountId === String(accountId) &&
    row.status === "paid" && row.lines.some(line => line.allocationIds?.includes(allocationId)));
  const index = trackingIndex(state);
  const item = order && purchasedItems(index, order).find(({ unit }) => unit.id === allocationId);
  if (!item) throw new ShopError("That paid raffle item was not found.", 404);
  if (item.unit.raffleTracking?.orderNumber === orderNumber) return { saved: true };
  if (item.unit.raffleTracking?.verifiedAt) throw new ShopError("This raffle item already has a verified retailer order.", 409);
  const alreadyLinked = state.orders.some(other => other.accountId !== order.accountId &&
    purchasedItems(index, other).some(({ unit, win, line }) => unit.raffleTracking?.verifiedAt &&
      unit.raffleTracking.orderNumber === orderNumber && line.sku === item.line.sku &&
      win.retailer === item.win.retailer && win.recipientEmail.toLowerCase() === item.win.recipientEmail.toLowerCase()));
  if (alreadyLinked) throw new ShopError("This retailer order could not be linked to the item.", 409);
  item.unit.raffleTracking = { orderNumber };
  return { saved: true };
}

export function autoLinkRaffleTracking(state, receipts) {
  if (!state.orders?.length || !receipts.length) return 0;
  const index = trackingIndex(state);
  const items = state.orders.flatMap(order => purchasedItems(index, order)
    .map(item => ({ ...item, order })));
  const keys = new Map();
  for (const receipt of receipts) {
    if (!receipt.verifiedLineItem || !receipt.orderNumber || receipt.status) continue;
    const key = JSON.stringify([receipt.retailer, receipt.recipientEmail, receipt.productId, receipt.orderNumber]);
    if (!keys.has(key)) keys.set(key, receipt);
  }
  const matchesByUnit = new Map();
  const matchesByReceipt = new Map();
  for (const [key, receipt] of keys) {
    const sameItem = item => item.line.productId === receipt.productId && item.win.retailer === receipt.retailer &&
      item.win.recipientEmail.toLowerCase() === receipt.recipientEmail;
    const ownerAlreadyLinked = items.some(item => sameItem(item) && item.unit.raffleTracking?.orderNumber === receipt.orderNumber);
    if (ownerAlreadyLinked) continue;
    const matches = items.filter(item => sameItem(item) && !item.unit.raffleTracking &&
      (item.order.phraseDeliveredIds?.includes(item.unit.id) || item.order.discordDeliveredAt) &&
      receipt.receivedAt >= (item.order.paidAt || item.order.createdAt) &&
      receipt.receivedAt < Date.parse(item.win.expiresAt));
    if (!matches.length) continue;
    matchesByReceipt.set(key, matches);
    for (const item of matches) {
      if (!matchesByUnit.has(item.unit.id)) matchesByUnit.set(item.unit.id, []);
      matchesByUnit.get(item.unit.id).push(key);
    }
  }
  let linked = 0;
  for (const [key, matches] of matchesByReceipt) {
    const receipt = keys.get(key);
    const owners = new Set(matches.map(item => item.order.accountId));
    if (owners.size !== 1 || matches.length !== receipt.quantity ||
        matches.some(item => matchesByUnit.get(item.unit.id).length !== 1)) continue;
    for (const item of matches) {
      item.unit.raffleTracking = { orderNumber: receipt.orderNumber };
      linked++;
    }
  }
  return linked;
}

export function applyRaffleTrackingEvidence(state, evidence) {
  let changed = 0;
  if (!state.orders?.length || !evidence.length || !state.allocations.some(unit => unit.raffleTracking)) return changed;
  const index = trackingIndex(state);
  const claimed = state.orders.flatMap(order => purchasedItems(index, order)
    .filter(({ unit }) => unit.raffleTracking).map(item => ({ ...item, order })));
  for (const event of [...evidence].sort((a, b) => Number(Boolean(a.status)) - Number(Boolean(b.status)) || a.receivedAt - b.receivedAt)) {
    const matches = claimed.filter(({ unit, win, line, order }) => unit.raffleTracking.orderNumber === event.orderNumber &&
      line.productId === event.productId && win.retailer === event.retailer &&
      win.recipientEmail.toLowerCase() === event.recipientEmail && event.receivedAt >= (order.paidAt || order.createdAt));
    const accounts = new Set(matches.map(item => item.order.accountId));
    if (accounts.size !== 1) continue;
    for (const { unit } of matches) {
      const prior = unit.raffleTracking;
      const eventAt = new Date(event.receivedAt).toISOString();
      if (!event.status) {
        if (prior.verifiedAt || matches.length > event.quantity) continue;
        Object.assign(prior, { verifiedAt: eventAt, status: "ordered", updatedAt: eventAt });
      } else {
        if (!prior.verifiedAt || event.receivedAt < Date.parse(prior.verifiedAt) ||
            (prior.trackingNumber && event.trackingNumber && prior.trackingNumber !== event.trackingNumber)) continue;
        if (prior.status === "cancelled") continue;
        if (event.status === "cancelled") {
          if (event.receivedAt < Date.parse(prior.updatedAt) || prior.status === "delivered") continue;
        } else {
          const transition = evaluateVerifiedEmailShippingTransition(prior, {
            status: event.status, eventAt, deliveryProof: event.status === "delivered" ? "explicit_email" : null
          });
          if (!transition.accept) continue;
        }
        Object.assign(prior, { status: event.status, updatedAt: eventAt, statusUpdatedAt: eventAt,
          carrier: event.carrier || prior.carrier, trackingUrl: event.trackingUrl || prior.trackingUrl,
          trackingNumber: event.trackingNumber || prior.trackingNumber,
          deliveryProof: event.status === "delivered" ? "explicit_email" : null });
      }
      changed++;
    }
  }
  return changed;
}
