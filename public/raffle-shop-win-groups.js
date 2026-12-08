const normalized = value => String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const productName = value => {
  const name = normalized(value);
  return name && !/(?:\.\.\.|…)\s*$/.test(name) ? name : "";
};
const productImage = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin + url.pathname : "";
  } catch {
    return "";
  }
};

export function groupRaffleWins(wins, products) {
  const productsById = new Map(products.map(product => [product.id, product]));
  const skuKey = (retailer, sku) => normalized(retailer) + ":sku:" + normalized(sku);
  const bySku = new Map(products.map(product => [skuKey(product.retailer, product.sku), product]));
  const aliases = new Map();
  const evidence = row => {
    const retailer = normalized(row.retailer);
    const image = productImage(row.imageUrl);
    const name = productName(row.item || row.name);
    return { image: image ? retailer + ":image:" + image : "", name: name ? retailer + ":name:" + name : "" };
  };
  function anchor(key, row) {
    if (!key) return;
    for (const alias of Object.values(evidence(row))) {
      if (!alias) continue;
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias).add(key);
    }
  }
  for (const [key, product] of bySku) anchor(key, product);
  const direct = new Map();
  for (const win of wins) {
    const sku = win.sku || win.verifiedSku || productsById.get(win.review?.productId)?.sku;
    if (!sku) continue;
    const key = skuKey(win.retailer, sku);
    direct.set(win.id, key);
    anchor(key, win);
  }
  const groups = new Map();
  for (const win of wins) {
    const seen = evidence(win);
    // Keep a truncated name from merging different variants. If a photo is
    // shared by known distinct SKUs, an unidentifiable win stays on its own.
    const alias = seen.image || seen.name;
    const keys = aliases.get(alias);
    const key = direct.get(win.id) || (keys?.size === 1 ? keys.values().next().value :
      alias && !keys?.size ? alias : "win:" + win.id);
    const group = groups.get(key) || { key, product: bySku.get(key), wins: [] };
    group.wins.push(win);
    groups.set(key, group);
  }
  return [...groups.values()];
}
