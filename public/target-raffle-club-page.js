import { byId as $, money, easternDate, node, action, link, request } from "./raffle-shop-client.js";

const api = "/api/account/raffle-shop";
const oldApi = "/api/account/raffle-club";
const params = new URLSearchParams(location.search);
const checkoutOnly = params.has("checkout");
const checkoutLink = params.get("checkout");
const returnedOrderId = params.get("order");
if (checkoutOnly) {
  $("page-title").textContent = "Raffle Checkout";
  $("store").hidden = true;
  $("cart").hidden = !checkoutLink;
  $("cart-nav").hidden = !checkoutLink;
  $("orders").hidden = !returnedOrderId;
  $("orders-nav").hidden = !returnedOrderId;
}
let catalog = { products: [], categories: [], discounts: [] };
let customer;
let sending = false;
let checkoutRequestId;
let redeemPoints = 0;
let discordCheckoutTicket = "";
let discordVerificationMode = "";
let discordPopup;
let discordCheckoutFlow;
let discordCheckoutChannel;
const redirectStorageKey = "sng-raffle-discord-return";
let returnedDiscord;

const notify = message => { $("message").textContent = message; };
async function run(task) {
  if (sending) return;
  sending = true;
  $("checkout").disabled = true;
  $("checkout-create").disabled = true;
  notify("");
  try { await task(); }
  catch (error) { notify(error.message); }
  finally { sending = false; $("checkout-create").disabled = !discordCheckoutTicket; renderCart(); }
}

function renderProducts() {
  const search = $("search").value.trim().toLowerCase();
  const category = $("category").value;
  const products = catalog.products.filter(product => (!category || product.categoryId === category) &&
    (!search || (product.name + " " + product.sku).toLowerCase().includes(search)));
  $("sale").hidden = !catalog.discounts.length;
  $("sale").textContent = catalog.discounts.map(sale => sale.name + (sale.endsAt ? " · ends " + easternDate(sale.endsAt) : "")).join(" · ");
  const cards = new Map();
  for (const product of products) {
    const card = node("article", undefined, "queue-item shop-card");
    if (product.imageUrl) {
      const image = node("img");
      image.alt = "";
      image.loading = "lazy";
      image.src = product.imageUrl;
      card.append(image);
    }
    const heading = node("h3");
    if (product.productUrl) {
      const item = node("a", product.name);
      item.href = product.productUrl;
      item.target = "_blank";
      item.rel = "noopener noreferrer";
      heading.append(item);
    } else heading.textContent = product.name;
    card.append(heading);
    const facts = node("dl");
    const price = node("dd", money(product.unitCents) + " each");
    if (product.regularUnitCents !== product.unitCents) price.append(" ", node("s", money(product.regularUnitCents)));
    const sku = node("dd");
    if (product.productUrl) {
      const skuLink = node("a", product.sku);
      skuLink.href = product.productUrl;
      skuLink.target = "_blank";
      skuLink.rel = "noopener noreferrer";
      sku.append(skuLink);
    } else sku.textContent = product.sku;
    const values = [
      ["Price", price], ["Available", node("dd", product.available + "/" + (product.stockTotal ?? product.available))],
      ["Retailer", node("dd", product.retailer)], ["Raffle expires", node("dd", easternDate(product.expiresAt))],
      ["Shipping", node("dd", product.shipping)], ["SKU", sku],
      ["Retailer checkout limit", node("dd", String(product.checkoutLimit))]
    ];
    for (const [title, value] of values) {
      const fact = node("div");
      fact.append(node("dt", title), value);
      facts.append(fact);
    }
    card.append(facts);
    if (customer) {
      const actions = node("div", undefined, "shop-actions");
      const label = node("label", "Quantity");
      const quantity = node("input");
      quantity.type = "number";
      quantity.min = 1;
      quantity.max = Math.min(100, product.available);
      quantity.value = customer.cart.lines.find(line => line.productId === product.id)?.quantity || 1;
      label.append(quantity);
      actions.append(label, action("Set cart quantity", () => run(async () => {
        if (!quantity.reportValidity() || !quantity.value) return;
        customer.cart = await request(api + "/cart", "PUT", { productId: product.id, quantity: quantity.valueAsNumber });
        checkoutRequestId = undefined;
        notify("Cart updated.");
      })));
      card.append(actions);
    }
    if (!cards.has(product.categoryId)) cards.set(product.categoryId, []);
    cards.get(product.categoryId).push(card);
  }
  const sections = catalog.categories.filter(category => cards.has(category.id)).map(category => {
    const section = node("section", undefined, "shop-category");
    section.append(node("h2", category.name, "shop-category-heading"), ...cards.get(category.id));
    return section;
  });
  $("products").replaceChildren(...(sections.length ? sections : [node("p", "No products available.")]));
}

const discountTotal = (total, points) => total - Math.round(total * points / 100);

function renderCart() {
  const cart = customer?.cart;
  $("cart-items").replaceChildren();
  if (!cart?.lines.length) $("cart-items").append(node("p", customer ? "Your cart is empty." : (checkoutOnly ? "Create an account or sign in above to load your saved cart." : "Sign in with a linked Discord account to open your cart.")));
  const open = customer?.orders.some(order => ["creating", "reserved"].includes(order.status));
  for (const line of cart?.lines || []) {
    const entry = node("div", undefined, "queue-item shop-cart-line");
    const details = node("div");
    details.append(node("strong", line.name), node("p",
      !line.available ? "Sold out. Remove this item to continue." : line.quantity > line.available
        ? "Only " + line.available + " available. Reduce the quantity to continue."
        : money(line.unitCents) + " each · " + money(line.quantity * line.unitCents)));
    const controls = node("div", undefined, "shop-actions");
    const edit = async quantity => {
      const payload = { productId: line.productId, quantity, ...(checkoutLink ? { checkout: checkoutLink } : {}) };
      try {
        customer.cart = await request(api + "/cart", "PUT", payload);
        checkoutRequestId = undefined;
        if (!checkoutOnly) renderProducts();
      } catch (error) {
        if (error.status === 409) await load();
        throw error;
      }
    };
    if (line.available > 0) {
      const label = node("label", "Quantity");
      const input = node("input");
      input.type = "number";
      input.inputMode = "numeric";
      input.min = "1";
      input.max = String(Math.min(100, line.available));
      input.value = String(Math.min(line.quantity, Number(input.max)));
      input.disabled = Boolean(open);
      label.append(input);
      const save = action("Update", () => {
        if (input.reportValidity()) void run(() => edit(input.valueAsNumber));
      });
      save.disabled = Boolean(open);
      controls.append(label, save);
    }
    const remove = action("Remove", () => run(() => edit(0)));
    remove.setAttribute("aria-label", "Remove " + line.name);
    remove.disabled = Boolean(open);
    controls.append(remove);
    entry.append(details, controls);
    $("cart-items").append(entry);
  }
  $("raffle-points").hidden = !cart;
  $("raffle-points").textContent = cart ? cart.points + " raffle points · Earn 1 point per item after payment." : "";
  const tiers = (cart?.pointTiers || []).filter(tier => tier <= cart.points && cart.totalCents > 0 &&
    discountTotal(cart.totalCents, tier) >= 50);
  if (!tiers.includes(redeemPoints)) redeemPoints = 0;
  $("raffle-redemption").hidden = !cart?.lines.length || !tiers.length;
  $("raffle-discount").replaceChildren(new Option("Keep my points", "0"), ...tiers.map(tier =>
    new Option(tier + " points for " + tier + "% off", String(tier))));
  $("raffle-discount").value = String(redeemPoints);
  $("raffle-discount").disabled = sending || Boolean(open);
  $("cart-total").textContent = cart?.lines.length ? "Total " + money(discountTotal(cart.totalCents, redeemPoints)) : "";
  $("checkout").disabled = sending || !cart?.lines.length || !!open || cart.lines.some(line => line.quantity > line.available);
}

function renderOrders() {
  const orders = (customer?.orders || []).filter(order => !checkoutOnly || order.id === returnedOrderId);
  $("order-items").replaceChildren(...orders.map(order => {
    const card = node("article", undefined, "queue-item" + (params.get("order") === order.id ? " shop-progress" : ""));
    card.append(node("h3", order.id.slice(0, 8) + " · " + money(order.totalCents)),
      node("p", order.status + " · " + easternDate(order.createdAt)),
      node("p", order.lines.map(line => line.quantity + "× " + line.name).join(" · ")));
    for (const item of (customer.tracking || []).filter(row => row.shopOrderId === order.id)) {
      const detail = node("div", undefined, "shop-raffle-tracking");
      detail.append(node("strong", item.name), node("p", item.status.replaceAll("_", " ") +
        (item.orderNumber ? " · Order " + item.orderNumber : "")));
      if (item.trackingUrl) detail.append(link("Track package", item.trackingUrl));
      if (item.status === "pending_verification") {
        detail.append(node("p", "Tracking will appear after the retailer confirms this item."));
      }
      card.append(detail);
    }
    if (order.status === "paid") card.append(link("View payment receipt", api + "/orders/" + order.id + "/receipt"));
    if (order.pointsEarned) card.append(node("p", "AWARDED " + order.pointsEarned + (order.pointsEarned === 1 ? " POINT!" : " POINTS!")));
    if (order.pointsRedeemed && order.status !== "expired") card.append(node("p", order.pointsRedeemed + " points redeemed"));
    if (["creating", "reserved"].includes(order.status)) {
      const tools = node("div", undefined, "shop-actions");
      if (order.checkoutUrl) tools.append(link("Resume Stripe checkout", order.checkoutUrl));
      else if (order.status === "creating") tools.append(action("Retry Stripe checkout", () => run(async () => {
        const result = await request(api + "/orders/" + order.id + "/reconcile", "POST", { retry: true });
        if (result.checkoutUrl) location.assign(result.checkoutUrl);
        else await load();
      })));
      tools.append(action("Check payment", () => settle(order.id, false)));
      if (order.status === "reserved") tools.append(action("Cancel checkout", () => settle(order.id, true)));
      card.append(tools);
    }
    return card;
  }));
  if (!$("order-items").children.length) $("order-items").append(node("p", "No shop orders to display."));
}

function renderCategories() {
  const currentCategory = $("category").value;
  $("category").replaceChildren(new Option("All categories", ""), ...catalog.categories.map(row => new Option(row.name, row.id)));
  $("category").value = catalog.categories.some(row => row.id === currentCategory) ? currentCategory : "";
}

async function load() {
  const [products, account] = await Promise.all([
    checkoutOnly ? Promise.resolve(catalog) : request("/api/raffle-shop/catalog"),
    request(api + (checkoutLink ? "?checkout=" + encodeURIComponent(checkoutLink) : "")).catch(async error => {
      if (error.status === 401 || error.status === 403) {
          const loggedIn = await request("/api/account/session").catch(() => null);
          $("checkout-signup").hidden = Boolean(loggedIn?.account);
          $("checkout-register").hidden = !discordCheckoutTicket;
          $("checkout-account-title").textContent = loggedIn?.account ? "Connect your Discord" : "Create your free raffle account";
          $("checkout-login").hidden = Boolean(loggedIn?.account);
          $("checkout-connect").hidden = !loggedIn?.account || Boolean(loggedIn.account.discordLinked);
          if (loggedIn?.account?.discordLinked) throw error;
        return null;
      }
      throw error;
    })
  ]);
  catalog = products;
  if (catalog.discordUrl) $("discord").href = catalog.discordUrl;
  customer = account;
  $("checkout-signin").hidden = Boolean(customer);
  $("cart").hidden = checkoutOnly ? !checkoutLink || !customer : !customer;
  $("orders").hidden = checkoutOnly ? !returnedOrderId || !customer : !customer;
  $("cart-nav").hidden = $("cart").hidden;
  $("orders-nav").hidden = $("orders").hidden;
  if (!checkoutOnly) {
    renderCategories();
    renderProducts();
  }
  if (checkoutOnly && checkoutLink) {
    const openOrder = customer?.orders.find(order => ["creating", "reserved"].includes(order.status));
    if (openOrder) location.assign("?checkout=&order=" + openOrder.id + "#orders");
  }
  renderCart();
  renderOrders();
}

function settle(id, cancel) {
  return run(async () => {
    await request(api + "/orders/" + id + "/reconcile", "POST", { cancel });
    checkoutRequestId = undefined;
    await load();
  });
}

async function checkout() {
  checkoutRequestId ||= crypto.randomUUID();
  try {
    const order = await request(api + "/checkout", "POST", {
      requestId: checkoutRequestId, totalCents: discountTotal(customer.cart.totalCents, redeemPoints),
      points: redeemPoints, cartVersion: customer.cart.cartVersion,
      ...(checkoutLink ? { checkout: checkoutLink } : {})
    });
    if (order.checkoutUrl) location.assign(order.checkoutUrl);
    else await load();
  } catch (error) {
    if (error.status === 409) checkoutRequestId = undefined;
    await load();
    throw error;
  }
}
$("raffle-discount").addEventListener("change", event => {
  redeemPoints = Number(event.target.value);
  checkoutRequestId = undefined;
  renderCart();
});
const checkoutLimits = $("checkout-limits");
$("checkout").addEventListener("click", () => {
  $("checkout-limits-items").replaceChildren(...customer.cart.lines.map(line =>
    node("li", line.name + " · limit " + line.checkoutLimit)));
  checkoutLimits.returnValue = "";
  checkoutLimits.showModal();
});
checkoutLimits.addEventListener("close", () => {
  if (checkoutLimits.returnValue === "continue") void run(checkout);
});
$("refresh").addEventListener("click", () => run(load));
function verifyCheckoutDiscord(mode) {
  discordVerificationMode = mode;
  discordCheckoutFlow = crypto.randomUUID();
  discordCheckoutChannel?.close();
  if (typeof BroadcastChannel !== "undefined") {
    discordCheckoutChannel = new BroadcastChannel("raffle-discord-" + discordCheckoutFlow);
    discordCheckoutChannel.addEventListener("message", event => acceptCheckoutDiscord(event.data));
  }
  const url = "/api/discord/oauth/start?context=" + mode + "&checkoutFlow=" + discordCheckoutFlow;
  // Stay in the same browser tab (including mobile Discord's in-app browser).
  // Never put the verification ticket or a password in a URL.
  try {
    sessionStorage.setItem(redirectStorageKey, JSON.stringify({
      flow: discordCheckoutFlow, mode, returnTo: location.pathname + location.search + location.hash,
      expiresAt: Date.now() + 10 * 60 * 1000
    }));
    location.assign(url);
    return;
  } catch {
    // Browsers that disallow session storage can still use the original pop-up.
  }
  discordPopup = window.open(url, "raffle-checkout-discord", "popup=yes,width=540,height=760");
  if (!discordPopup) {
    discordVerificationMode = "";
    discordCheckoutChannel?.close();
    notify("Allow pop-ups to verify your Discord account.");
  }
}

function acceptCheckoutDiscord(result) {
  if (!discordVerificationMode || result?.type !== "slabsngrabsaco-discord" ||
      result.checkoutFlow !== discordCheckoutFlow) return;
  const mode = discordVerificationMode;
  discordVerificationMode = "";
  discordCheckoutChannel?.close();
  if (result.error) return notify(result.error);
  if (mode === "checkout-login" && result.signedIn) return void run(load);
  if (mode === "account" && result.linked) return void run(load);
  if (mode === "signup" && result.ticket) {
    discordCheckoutTicket = result.ticket;
    $("checkout-create").disabled = false;
    $("checkout-register").hidden = false;
    $("checkout-verify").classList.add("secondary");
    $("checkout-verify").textContent = "Use a different Discord account";
    $("checkout-step").textContent = "Step 2 of 2 · Finish creating your account";
    notify("Discord verified as " + result.username + ". Create your account to continue.");
  }
}

{
  window.addEventListener("message", event => {
    if (event.origin === location.origin && event.source === discordPopup) acceptCheckoutDiscord(event.data);
  });
}
// Consume the OAuth return once, in the original tab and only for its flow.
try {
  const pending = JSON.parse(sessionStorage.getItem(redirectStorageKey) || "null");
  sessionStorage.removeItem(redirectStorageKey);
  if (pending?.result && pending.expiresAt > Date.now() &&
      pending.returnTo === location.pathname + location.search + location.hash &&
      pending.result.checkoutFlow === pending.flow) {
    discordCheckoutFlow = pending.flow;
    discordVerificationMode = pending.mode;
    returnedDiscord = pending.result;
  }
} catch {}
$("checkout-show-password").addEventListener("change", event => {
  $("checkout-password").type = event.target.checked ? "text" : "password";
});
$("checkout-verify").addEventListener("click", () => {
  discordCheckoutTicket = "";
  $("checkout-register").hidden = true;
  $("checkout-create").disabled = true;
  verifyCheckoutDiscord("signup");
});
$("checkout-discord-login").addEventListener("click", () => verifyCheckoutDiscord("checkout-login"));
$("checkout-connect").addEventListener("click", () => verifyCheckoutDiscord("account"));
$("checkout-register").addEventListener("submit", event => {
  event.preventDefault();
  if (!discordCheckoutTicket) return notify("Verify Discord to continue.");
  const fields = new FormData(event.currentTarget);
  void run(async () => {
    try {
      await request("/api/account/register", "POST", {
        email: fields.get("email"), password: fields.get("password"),
        age18Confirmed: fields.has("age18Confirmed"), discordVerificationTicket: discordCheckoutTicket,
        ...(checkoutLink ? { raffleCheckout: checkoutLink } : {})
      });
    } catch (error) {
      if (/verify.*discord.*again/i.test(error.message)) {
        discordCheckoutTicket = "";
        $("checkout-register").hidden = true;
        $("checkout-verify").hidden = false;
        $("checkout-step").textContent = "Step 1 of 2 · Connect Discord";
        $("checkout-register").reset();
        $("checkout-password").type = "password";
      }
      throw error;
    }
    discordCheckoutTicket = "";
    $("checkout-register").reset();
    $("checkout-password").type = "password";
    $("checkout-create").disabled = true;
    await load();
  });
});
$("checkout-login-form").addEventListener("submit", event => {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  void run(async () => {
    await request("/api/account/login", "POST", { email: fields.get("email"), password: fields.get("password") });
    $("checkout-login-form").reset();
    await load();
  });
});
$("search").addEventListener("input", renderProducts);
$("category").addEventListener("change", renderProducts);
$("legacy-billing").addEventListener("click", () => run(async () => {
  const billing = await request(oldApi + "/manage", "POST");
  location.assign(billing.url);
}));

async function legacy() {
  const id = params.get("session_id");
  if (id && (params.get("raffle") === "success" || params.get("items") === "success")) {
    const endpoint = params.get("raffle") === "success" ? "/claim" : "/items/claim";
    await request(oldApi + endpoint, "POST", { sessionId: id }).catch(error => notify(error.message));
  }
  const [status, records] = await Promise.all([request(oldApi + "/status"), request(oldApi + "/orders")]);
  const orders = Array.isArray(records) ? records : records.orders || [];
  $("legacy").hidden = !status.active && !orders.length;
  $("legacy-billing").hidden = !status.active;
  $("legacy-orders").textContent = orders.map(order =>
    order.id.slice(0, 8) + " · " + money(order.totalCents) + " · " + order.status).join(" | ");
}

run(async () => {
  await load();
  const returned = customer?.orders.find(order => order.id === params.get("order") && order.status === "reserved");
  if (returned) {
    await request(api + "/orders/" + returned.id + "/reconcile", "POST");
    await load();
  }
  if (!checkoutOnly && customer) await legacy().catch(() => {});
  if (returnedDiscord) {
    const result = returnedDiscord;
    returnedDiscord = undefined;
    // Login/link sessions have already been established in the callback.
    if (result.error || result.ticket) acceptCheckoutDiscord(result);
  }
});

let refreshingStock = false;
setInterval(async () => {
  if (checkoutOnly || document.hidden || checkoutLimits.open || sending || refreshingStock || $("products").contains(document.activeElement)) return;
  const current = catalog;
  refreshingStock = true;
  try {
    const next = await request("/api/raffle-shop/catalog");
    if (sending || current !== catalog || $("products").contains(document.activeElement) ||
        JSON.stringify(next) === JSON.stringify(current)) return;
    catalog = next;
    renderCategories();
    if (customer) {
      for (const line of customer.cart.lines) {
        const product = catalog.products.find(product => product.id === line.productId);
        line.available = product?.available ?? 0;
        line.checkoutLimit = product?.checkoutLimit ?? null;
      }
    }
    renderProducts();
    renderCart();
  } catch {
    // Keep the last loaded stock until the next refresh.
  } finally {
    refreshingStock = false;
  }
}, 15000);
