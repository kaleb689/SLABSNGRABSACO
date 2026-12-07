// Pure pricing helpers for the Raffle Shop. All monetary values are integer cents.
function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(name);
  return value;
}
export function quoteRaffleProduct(product, quantity, discounts = [], now = Date.now()) {
  const base = integer(product.priceCents, 0, 100000000, 'priceCents');
  integer(quantity, 1, 100, 'quantity');
  if (product.active !== true) throw new Error('Product unavailable');
  if (!Number.isFinite(now)) throw new TypeError('Invalid quote time');
  let unit = base;
  let discountId = null;
  for (const d of discounts) {
    if (d.active !== true) continue;
    if (d.scope === 'product' && d.targetId !== product.id) continue;
    if (d.scope === 'category' && d.targetId !== product.categoryId) continue;
    if (!['store','product','category'].includes(d.scope)) continue;
    if (d.startsAt != null && (!Number.isFinite(d.startsAt) || now < d.startsAt)) continue;
    if (d.endsAt != null && (!Number.isFinite(d.endsAt) || now >= d.endsAt)) continue;
    let candidate;
    if (d.kind === 'percent') {
      const bp = integer(d.basisPoints, 0, 10000, 'basisPoints');
      candidate = Math.round(base * (10000 - bp) / 10000);
    } else if (d.kind === 'fixed') {
      candidate = Math.max(0, base - integer(d.amountCents, 0, 100000000, 'amountCents'));
    } else continue;
    // Best single discount wins; no accidental stacking.
    if (candidate < unit) { unit = candidate; discountId = d.id; }
  }
  return { productId: product.id, quantity, currency: 'usd', regularUnitCents: base, unitCents: unit, totalCents: unit * quantity, discountId };
}
