import { byId as $, node, money, easternDate, action, link, request } from "./raffle-shop-client.js";

import { groupRaffleWins } from "./raffle-shop-win-groups.js";

const api = "/api/admin/raffle-shop";
let state;
let ordersPage = 1;
let busy = false;
let inventoryPage = 0;
let productDraft;
const notify = message => { $("message").textContent = message; };

async function run(task) {
  if (busy) return;
  busy = true;
  notify("");
  try { await task(); }
  catch (error) { notify(error.status === 401 ? "Sign in from Admin Home to manage the shop." : error.message); }
  finally { busy = false; }
}

function control(form, label, name, { type = "text", value = "", options, required = true, ...attributes } = {}) {
  const wrapper = node("label", label);
  const input = node(options ? "select" : "input");
  if (options) input.replaceChildren(...options.map(([key, title]) => new Option(title, key)));
  else input.type = type;
  input.name = name;
  input.required = required;
  input.value = value ?? "";
  if (type === "checkbox") input.checked = Boolean(value);
  for (const [key, setting] of Object.entries(attributes)) input.setAttribute(key, setting);
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function submit(form, label, handler) {
  const button = node("button", label);
  button.type = "submit";
  form.append(button);
  form.onsubmit = event => {
    event.preventDefault();
    void run(() => handler(new FormData(form)));
  };
}

function catalogOptions(table) {
  return state[table].map(row => [row.id, row.name + (row.active ? "" : " (inactive)")]);
}
function timeInput(value) {
  if (value == null) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function catalogForm(form, table, item = {}) {
  form.replaceChildren();
  const editing = Boolean(item.id);
  form.className = "shop-form";
  control(form, "Name", "name", { value: item.name, maxlength: table === "products" ? 160 : 80 });
  control(form, "Active", "active", { type: "checkbox", value: item.active ?? true, required: false });
  if (table === "products") {
    control(form, "Category", "categoryId", { options: catalogOptions("categories"), value: item.categoryId ?? state.categories[0]?.id });
    control(form, "SKU", "sku", { value: item.sku, maxlength: 64, pattern: "[a-zA-Z0-9_\\-]{1,64}" });
    control(form, "Price (USD)", "price", { value: item.priceCents == null ? "" : (item.priceCents / 100).toFixed(2),
      type: "number", min: 0, max: 999999.99, step: ".01" });
    control(form, "Retailer checkout limit", "checkoutLimit", {
      value: item.checkoutLimit ?? (item.sku === "1013645543" ? 1 : 2), type: "number", min: 1, max: 100, step: 1
    });
    control(form, "Retailer", "retailer", { value: item.retailer, maxlength: 60 });
    control(form, "Shipping", "shipping", { value: item.shipping, maxlength: 200 });
    control(form, "Public product page URL", "productUrl", { value: item.productUrl, type: "url", required: false });
    control(form, "Product image URL", "imageUrl", { value: item.imageUrl, type: "url", required: false });
  }
  if (table === "discounts") {
    const scope = control(form, "Applies to", "scope", { value: item.scope || "store",
      options: [["store", "Entire shop"], ["category", "Category"], ["product", "Product"]] });
    const target = control(form, "Category or product", "targetId", { options: [] });
    const refreshTargets = () => {
      const options = scope.value === "store" ? [] : catalogOptions(scope.value === "category" ? "categories" : "products");
      target.replaceChildren(...options.map(([key, title]) => new Option(title, key)));
      if (options.some(([key]) => key === item.targetId)) target.value = item.targetId;
      target.parentNode.hidden = scope.value === "store";
      target.required = scope.value !== "store";
    };
    refreshTargets();
    scope.addEventListener("change", refreshTargets);
    control(form, "Discount type", "kind", { value: item.kind || "percent", options: [["percent", "Percent"], ["fixed", "USD per item"]] });
    control(form, "Discount amount", "amount", { value: editing ? ((item.basisPoints ?? item.amountCents) / 100).toFixed(2) : "",
      type: "number", min: ".01", max: "999999.99", step: ".01" });
    control(form, "Starts (your local time)", "startsAt", { value: timeInput(item.startsAt), type: "datetime-local", required: false });
    control(form, "Ends (your local time)", "endsAt", { value: timeInput(item.endsAt), type: "datetime-local", required: false });
  }
  submit(form, editing ? "Save changes" : "Add " + ({ categories: "category", products: "product", discounts: "discount" })[table],
    async fields => {
      const body = Object.fromEntries(fields);
      body.active = fields.has("active");
      if (table === "products") {
        body.priceCents = Math.round(Number(body.price) * 100);
        body.checkoutLimit = Number(body.checkoutLimit);
      }
      if (table === "discounts") {
        body[body.kind === "percent" ? "basisPoints" : "amountCents"] = Math.round(Number(body.amount) * 100);
        body.startsAt = body.startsAt ? new Date(body.startsAt).getTime() : null;
        body.endsAt = body.endsAt ? new Date(body.endsAt).getTime() : null;
      }
      await request(api + "/catalog/" + table + (editing ? "/" + item.id : ""), editing ? "PUT" : "POST", body);
      if (table === "products" && !editing) productDraft = undefined;
      await load();
      notify("Saved " + body.name + ".");
    });
  if (editing) form.append(action("Delete", () => {
    if (!window.confirm("Delete " + item.name + "?")) return;
    void run(async () => {
      await request(api + "/catalog/" + table + "/" + item.id, "DELETE");
      await load();
      notify("Deleted " + item.name + ".");
    });
  }));
}

function listingQuantityForm(product) {
  const totals = state.listingQuantities?.[product.id];
  const details = node("details");
  details.append(node("summary", "Set posted quantity"));
  if (totals) details.append(node("p", totals.posted + " posted · " + (totals.ready - totals.posted) + " held · SKU " + product.sku));
  const form = node("form", undefined, "shop-form");
  control(form, "Units to post (0 or All allowed)", "quantity", {
    value: totals?.remaining ?? "All", maxlength: 5, pattern: "(?:[0-9]{1,5}|[Aa][Ll][Ll])"
  });
  submit(form, "Save posted quantity", async fields => {
    const raw = String(fields.get("quantity")).trim();
    const result = await request(api + "/inventory/" + product.id + "/listing-quantity", "PUT", {
      quantity: raw.toLowerCase() === "all" ? null : Number(raw)
    });
    await load();
    notify(result.posted + " of " + result.ready + " eligible units posted.");
  });
  details.append(form);
  return details;
}

function renderCatalog(table, formId) {
  catalogForm($(formId), table, table === "products" ? productDraft : undefined);
  $(table).replaceChildren(...state[table].map(item => {
    const details = node("details");
    const detail = table === "products" ? " · " + item.sku + " · " + money(item.priceCents) :
      table === "discounts" ? " · " + (item.kind === "percent" ? item.basisPoints / 100 + "%" : money(item.amountCents)) : "";
    details.append(node("summary", item.name + detail + (item.active ? "" : " · inactive")));
    const form = node("form");
    catalogForm(form, table, item);
    details.append(form);
    if (table === "products") details.append(listingQuantityForm(item));
    return details;
  }));
  if (!state[table].length) $(table).append(node("p", "No entries yet."));
}

function renderInventory() {
  const productId = $("inventory-product").value;
  const status = $("inventory-status").value;
  const all = state.allocations.filter(row => (!productId || row.productId === productId) && (!status || row.status === status)).reverse();
  const perPage = 20;
  const pages = Math.max(1, Math.ceil(all.length / perPage));
  inventoryPage = Math.min(inventoryPage, pages - 1);
  const products = new Map(state.products.map(p => [p.id, p]));
  $("inventory").replaceChildren(...all.slice(inventoryPage * perPage, (inventoryPage + 1) * perPage).map(item => {
    const card = node("article", undefined, "queue-item");
    const product = products.get(item.productId);
    card.append(node("strong", (product?.sku || item.productId) + " · " + (item.status === "review" ? "SKU review required" : item.status === "awaiting-phrase" ? "Awaiting fulfillment phrase" : item.status)),
      node("p", item.source + " · " + item.sourceId + " · Expires " + easternDate(item.expiresAt)));
    if (item.status === "available" || item.status === "removed" && Date.parse(item.expiresAt) > Date.now()) {
      card.append(action(item.status === "available" ? "Remove unit" : "Restore unit", () => void run(async () => {
        await request(api + "/inventory/" + item.id, "PATCH", { status: item.status === "available" ? "removed" : "available" });
        await load();
        notify("Inventory updated.");
      })));
    }
    return card;
  }));
  const prev = action("Previous", () => { inventoryPage--; renderInventory(); });
  prev.disabled = inventoryPage === 0;
  const next = action("Next", () => { inventoryPage++; renderInventory(); });
  next.disabled = inventoryPage + 1 === pages;
  $("inventory-pages").replaceChildren(prev, node("p", all.length + " units · Page " + (inventoryPage + 1) + " of " + pages), next);
}

function renderWinStatus() {
  const { lastResult, running, progress, error } = state.linkedMailbox;
  const failures = Object.values(lastResult?.failures || {}).reduce((a, b) => a + b, 0);
  $("win-scan-status").textContent = running
    ? (progress ? "Scanning linked inboxes · " + progress.completed + " of " + progress.total + " checked" : "Loading linked inboxes…")
    : error || (lastResult
      ? "Scan complete · " + lastResult.scanned + " of " + lastResult.mailboxes + " inboxes scanned · " +
        lastResult.wins + " new wins · " + (lastResult.updated || 0) + " updated · " + (lastResult.autoStocked || 0) + " listed automatically · " + (lastResult.checkedOut || 0) + " checked out by email · " +
        failures + " failed · " + easternDate(lastResult.scannedAt)
      : "Waiting for the first linked inbox scan.");
  const diagnostics = lastResult?.diagnostics;
  if (!running && diagnostics) {
    $("win-scan-status").textContent += " · " + diagnostics.selectionNotices + " selection notices found · " + (diagnostics.possibleNotices || 0) + " possible wins for review · " + diagnostics.examined + " candidate emails checked";
    if (diagnostics.oversized) $("win-scan-status").textContent += " · " + diagnostics.oversized + " oversized emails skipped";
    if (diagnostics.parseErrors) $("win-scan-status").textContent += " · " + diagnostics.parseErrors + " unreadable emails skipped";
    if (diagnostics.partialInboxes) $("win-scan-status").textContent += " · " + diagnostics.partialInboxes + " partial inbox results retained";
  }
  $("scan-wins").disabled = running;
  const failedInboxes = running ? [] : lastResult?.failedInboxes || [];
  const failureLabels = {
    authentication_failed: "Provider rejected IMAP sign-in",
    provider_throttled: "Provider is limiting requests",
    provider_access_restricted: "Provider restricted IMAP access",
    unsupported_provider: "Mailbox provider is unsupported",
    connection_timeout: "Connection timed out",
    connection_closed: "Connection closed during the scan",
    dns_failed: "Mailbox host could not be reached",
    tls_failed: "Secure connection failed",
    mailbox_command_rejected: "Provider rejected the scan",
    mailbox_scan_failed: "Mailbox scan failed"
  };
  $("win-scan-failures").hidden = !failedInboxes.length;
  $("win-scan-failures").replaceChildren(...failedInboxes.map(inbox =>
    node("li", inbox.label + " · " + (failureLabels[inbox.reason] || "Mailbox scan failed"))));
}

function startWinProduct(win) {
  productDraft = {
    name: (win.item || "").replace(/(?:\.\.\.|…)\s*$/, ""),
    sku: win.sku, retailer: win.retailer, imageUrl: win.imageUrl, productUrl: win.productUrl
  };
  if (!state.categories.length) {
    $("category-form").elements.name.focus();
    notify("Add a category first, then finish the prefilled product under Products & pricing.");
    return;
  }
  catalogForm($("product-form"), "products", productDraft);
  $("product-form").elements.name.focus();
  notify("Confirm the full item name and SKU, then enter its shop price and shipping details.");
}

function winEmailLabel(win) {
  if (!win.recipientEmail) return win.mailboxEmail ? "Scanned inbox " + win.mailboxEmail : "Email source awaiting rescan";
  if (!win.mailboxEmail || win.recipientEmail === win.mailboxEmail) return "Win email " + win.recipientEmail;
  return "Win email " + win.recipientEmail + " · scanned in " + win.mailboxEmail;
}

function renderWins() {
  renderWinStatus();
  const drafts = new Map(Array.from($("raffle-wins").querySelectorAll("form[data-win-id]"), form => [
    form.dataset.winId, { product: form.elements.productId, quantity: form.elements.quantity, authorized: form.elements.authorized }
  ]));
  const root = $("raffle-wins");
  const open = new Set(Array.from(root.querySelectorAll("details[open][data-win-group]"), details => details.dataset.winGroup));
  const now = Date.now();
  function renderWinDetail(win) {
    const card = node("div", undefined, "queue-item");
    card.append(node("p", (win.possibleSelection && !win.selectionNotice ? "Possible selection — review original email · " : "Selection notice · ") + win.source + " · Received " + easternDate(win.receivedAt)),
      node("p", winEmailLabel(win)),
      node("p", state.allocations.some(unit => unit.source === "linked-imap" && unit.sourceId === win.id && unit.status === "sold")
        ? "Purchased in Raffle Shop"
        : win.review ? (win.review.automatic ? "Listed automatically" : win.review.status) : "Inventory expires " + easternDate(win.expiresAt)));
    if (Date.parse(win.expiresAt) <= Date.now()) return card;
    if (!win.recipientEmail) {
      card.append(node("p", "A verified recipient email is required before this win can deliver a code phrase."));
    }
    if (win.review) {
      const units = state.allocations.filter(item => item.source === "linked-imap" && item.sourceId === win.id);
      if (win.recipientEmail && win.review.status === "stocked" && units.length === 1 &&
          ["available", "awaiting-phrase"].includes(units[0].status)) {
        const form = node("form", undefined, "shop-form");
        control(form, "Fulfillment code phrase", "fulfillmentPhrase", { type: "password", maxlength: 160, autocomplete: "new-password" });
        submit(form, win.fulfillmentConfigured ? "Replace phrase" : "Save phrase", async fields => {
          await request(api + "/wins/" + win.id + "/fulfillment", "PUT", { fulfillmentPhrase: fields.get("fulfillmentPhrase") });
          await load();
          notify("Fulfillment phrase saved for this win.");
        });
        card.append(form);
      }
      return card;
    }
    const products = state.products.filter(product => product.retailer.localeCompare(win.retailer, undefined, { sensitivity: "base" }) === 0);
    const match = win.sku ? products.find(product => product.sku === win.sku)
      : products.find(product => win.productIds.length === 1 && win.productIds[0] === product.id);
    const choices = win.sku || win.productIds?.length === 1 ? (match ? [match] : []) : products;
    const dismiss = action("Dismiss", () => void run(async () => {
      await request(api + "/wins/" + win.id + "/review", "POST", { dismiss: true });
      await load();
    }));
    if (win.possibleSelection && !win.selectionNotice) {
      card.append(node("p", "This email may be a win but is not a confirmed selection. Check the original retailer email; no inventory can be added from this record."), dismiss);
      return card;
    }
    if (!choices.length) {
      card.append(node("p", "No matching shop listing yet. Use Create shop listing on this product, then review the win."), dismiss);
      return card;
    }
    const form = node("form", undefined, "shop-form");
    form.dataset.winId = win.id;
    const draft = drafts.get(win.id);
    const productField = control(form, "Shop product", "productId", { options: [["", "Select product"], ...choices.map(product =>
      [product.id, product.name + " · " + money(product.priceCents)])], value: match?.id || "" });
    if (draft && draft.product.value !== draft.product.dataset.initialValue &&
        (draft.product.value === "" || choices.some(product => product.id === draft.product.value))) {
      productField.value = draft.product.value;
    }
    const initialMatch = match?.id || "";
    productField.dataset.initialValue = initialMatch;
    if (!win.sku && win.productIds?.length !== 1) {
      control(form, "Verify exact SKU from the win email or item page", "verifiedSku", { maxlength: 64 });
    }
    control(form, "Authorized units", "quantity", { type: "number", min: 1, max: 1, step: 1, value: 1 });
    if (win.recipientEmail) {
      control(form, "Fulfillment code phrase", "fulfillmentPhrase", { type: "password", maxlength: 160, autocomplete: "new-password" });
    }
    control(form, "I have permission to sell this stock", "authorized", { type: "checkbox",
      value: draft?.authorized.checked && draft.product.value === productField.value });
    submit(form, "Add to inventory", async fields => {
      await request(api + "/wins/" + win.id + "/review", "POST", { productId: fields.get("productId"),
        quantity: Number(fields.get("quantity")), verifiedSku: fields.get("verifiedSku"),
        fulfillmentPhrase: fields.get("fulfillmentPhrase"), authorized: fields.has("authorized") });
      await load();
      notify("Win added to shop inventory.");
    });
    if (!win.recipientEmail) form.querySelector("button[type=submit]").disabled = true;
    card.append(form, dismiss);
    return card;
  }
  root.replaceChildren(...groupRaffleWins(state.wins, state.products).map(group => {
    const { product, wins, key } = group;
    const sample = wins.find(win => win.sku || win.verifiedSku) || wins[0];
    const item = wins.find(win => win.item && !/(?:\.\.\.|…)\s*$/.test(win.item)) || sample;
    const imageUrl = product?.imageUrl || wins.find(win => win.imageUrl)?.imageUrl;
    const productUrl = product?.productUrl || wins.find(win => win.productUrl)?.productUrl;
    const confirmed = wins.filter(win => win.selectionNotice);
    const possible = wins.filter(win => win.possibleSelection && !win.selectionNotice && !win.review).length;
    const pending = confirmed.filter(win => !win.review && Date.parse(win.expiresAt) > now).length;
    const listed = confirmed.filter(win => win.review?.status === "stocked").length;
    const summary = [confirmed.length + (confirmed.length === 1 ? " win" : " wins")];
    if (possible) summary.push(possible + " possible — review required");
    if (pending) summary.push(pending + " awaiting review");
    if (listed) summary.push(listed + " added to inventory");
    if (product) summary.push(money(product.priceCents));
    const card = node("article", undefined, "queue-item");
    card.append(node("h3", product?.name || item.item || sample.sku || "Product needs review"),
      node("p", sample.retailer + " · " + summary.join(" · ")));
    if (imageUrl) {
      const image = node("img");
      image.src = imageUrl;
      image.alt = "Product image";
      image.width = 120;
      image.loading = "lazy";
      card.append(image);
    }
    if (productUrl) card.append(link("View retailer item", productUrl));
    if (product) {
      card.append(action("Edit shop listing", () => {
        catalogForm($("product-form"), "products", product);
        $("product-form").elements.price.focus();
      }), listingQuantityForm(product));
    } else if (pending) {
      card.append(action("Create shop listing", () => startWinProduct({
        ...sample, item: item.item, sku: sample.sku || sample.verifiedSku, imageUrl, productUrl
      })));
    }
    const details = node("details");
    details.dataset.winGroup = key;
    details.open = open.has(key);
    details.append(node("summary", "View " + wins.length + (wins.length === 1 ? " raffle email" : " raffle emails")),
      ...wins.map(renderWinDetail));
    card.append(details);
    return card;
  }));
  if (!state.wins.length) root.append(node("p", "No confirmed or possible selection notices in the current scan window."));
}

async function load() {
  state = await request(api + "?ordersPage=" + ordersPage);
  ordersPage = state.ordersPage;
  $("shop-admin").hidden = false;
  renderCatalog("categories", "category-form");
  renderCatalog("products", "product-form");
  renderCatalog("discounts", "discount-form");
  const inventoryForm = $("inventory-form");
  inventoryForm.replaceChildren();
  const skuOptions = state.products.map(row => [row.sku, row.sku + " · " + row.name]);
  control(inventoryForm, "Product", "sku", { options: skuOptions, value: skuOptions[0]?.[0] });
  control(inventoryForm, "Units", "quantity", { type: "number", min: 1, max: 1000, step: 1, value: 1 });
  control(inventoryForm, "Received (your local time)", "receivedAt", { type: "datetime-local", required: false });
  submit(inventoryForm, "Add inventory", async fields => {
    const receipt = fields.get("receivedAt");
    const result = await request(api + "/inventory", "POST", {
      sku: fields.get("sku"), quantity: Number(fields.get("quantity")), receivedAt: receipt ? new Date(receipt).toISOString() : undefined
    });
    await load();
    notify("Added " + result.added + " units. Expires " + easternDate(result.expiresAt) + ".");
  });
  const filter = $("inventory-product");
  const selected = filter.value;
  filter.replaceChildren(new Option("All products", ""), ...catalogOptions("products").map(([id, name]) => new Option(name, id)));
  filter.value = state.products.some(item => item.id === selected) ? selected : "";
  renderInventory();
  renderWins();
  $("scan").disabled = !state.mailbox.configured;
  const result = state.mailbox.lastResult;
  $("imap-status").textContent = !state.mailbox.configured ? "IMAP allocation mailbox is unconfigured." :
    result ? (result.error || result.added + " added · " + result.rejected + " rejected") + " · " + easternDate(result.scannedAt) :
    "IMAP allocation mailbox is connected to the shop configuration.";
  $("discord-status").textContent = state.discord.ready ? "Discord storefront connected." : "Discord storefront awaiting bot provisioning.";
  $("orders").replaceChildren(...state.orders.map(order => {
    const card = node("article", undefined, "queue-item");
    card.append(node("strong", order.id.slice(0, 8) + " · " + order.status + " · " + money(order.totalCents)),
      node("p", easternDate(order.createdAt) + " · " + order.lines.map(line => line.quantity + "× " + line.name).join(" · ")));
    if (order.emailSources?.length) {
      const details = node("details");
      details.append(node("summary", "Source emails by product"));
      for (const line of order.emailSources) {
        details.append(node("strong", line.name + " · " + line.sku));
        const sources = node("ul");
        for (const source of line.sources) {
          sources.append(node("li", source.quantity + "× · " + winEmailLabel(source) +
            (source.receivedAt ? " · Received " + easternDate(source.receivedAt) : "") +
            (source.detectedSku && source.detectedSku !== line.sku ? " · Source SKU differs: " + source.detectedSku : "")));
        }
        details.append(sources);
      }
      card.append(details);
    }
    if (order.status === "paid") {
      card.append(node("p", (order.customerEmail || "") + " · " + (order.receiptSentAt
        ? "Receipt emailed " + easternDate(order.receiptSentAt) : "Receipt email pending")),
        link("View payment receipt", api + "/orders/" + order.id + "/receipt"));
    }
    if (order.status === "paid") card.append(node("p", order.discordDeliveredAt
      ? "Private Discord confirmation sent " + easternDate(order.discordDeliveredAt) : "Private Discord confirmation pending"));
    if (order.stripeSessionId && order.status === "paid") {
      const mode = order.stripeSessionId.startsWith("cs_test_") ? "test/" : "";
      card.append(link("Shipping details in Stripe", "https://dashboard.stripe.com/" + mode +
        "checkout/sessions/" + encodeURIComponent(order.stripeSessionId)));
    }
    return card;
  }));
  if (!state.orders.length) $("orders").append(node("p", "No shop orders yet."));
  const previous = action("Newer", () => run(async () => { ordersPage--; await load(); }));
  const next = action("Older", () => run(async () => { ordersPage++; await load(); }));
  previous.disabled = ordersPage <= 1;
  next.disabled = ordersPage >= state.orderPages;
  $("order-pages").replaceChildren(previous, node("span", state.orderCount + " transactions · Page " + ordersPage +
    " of " + state.orderPages), next);
}
$("refresh").addEventListener("click", () => void run(load));
let winPollTimer;

function scheduleWinPoll(delay = 0) {
  clearTimeout(winPollTimer);
  winPollTimer = setTimeout(async () => {
    let retry = 0;
    let stopped = false;
    try {
      if (!state || busy) return;
      const snapshot = state;
      const data = await request(api + "/wins/status?revision=" + encodeURIComponent(snapshot.linkedMailbox.revision));
      if (busy || snapshot !== state) return;
      state.linkedMailbox = data.linkedMailbox;
      if (data.wins) {
        state.wins = data.wins;
        renderWins();
      } else renderWinStatus();
    } catch (error) {
      if (error.status !== 401 && error.status !== 403) retry = 10000;
      else {
        stopped = true;
        $("win-scan-status").textContent = "Sign in to view linked inbox status.";
        return;
      }
      $("win-scan-status").textContent = "Scan status unavailable. Retrying…";
    } finally {
      if (!stopped) {
        scheduleWinPoll(retry || (state?.linkedMailbox.running ? 3000 : 10000));
      }
    }
  }, delay);
}

$("scan-wins").addEventListener("click", () => void run(async () => {
  $("scan-wins").disabled = true;
  try {
    const revision = state.linkedMailbox.revision;
    state.linkedMailbox = { ...await request(api + "/wins/sync", "POST"), revision };
  } finally {
    renderWinStatus();
    scheduleWinPoll();
  }
}));
$("scan").addEventListener("click", () => void run(async () => {
  const result = await request(api + "/imap/sync", "POST");
  await load();
  notify("Mailbox scan complete. " + result.added + " added · " + result.rejected + " rejected.");
}));
for (const id of ["inventory-product", "inventory-status"]) $(id).addEventListener("change", () => {
  inventoryPage = 0;
  renderInventory();
});
void run(async () => {
  await load();
  scheduleWinPoll();
});
