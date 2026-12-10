import { createHash, randomUUID } from "node:crypto";
import { shopCatalog, snowflake, setShopListingQuantity, shopApprovalSnapshot, submitShopApprovals, ShopError } from "./raffle-shop-store.js";
import { paidWinPhrases } from "./raffle-shop-fulfillment.js";

const money = cents => "$" + (cents / 100).toFixed(2);
const timestamp = iso => "<t:" + Math.floor(new Date(iso).getTime() / 1000) + ":f> (<t:" +
  Math.floor(new Date(iso).getTime() / 1000) + ":R>)";
const safe = value => String(value).replace(/([\\*_~`|<>\[\]])/g, "\\$1");
const button = (label, action, style = 2, disabled = false) =>
  ({ type: 2, label, custom_id: "raffleshop:" + action, style, disabled });
const row = (...components) => ({ type: 1, components });
const allowedMentions = { parse: [] };
const price = product => money(product.unitCents) + " each" +
  (product.unitCents < product.regularUnitCents ? " ~~" + money(product.regularUnitCents) + "~~" : "");

export function discordShopCatalog(catalog, view) {
  const matches = catalog.products.filter(product =>
    (!view.categoryId || product.categoryId === view.categoryId) &&
    (!view.search || (product.name + " " + product.sku).toLowerCase().includes(view.search.toLowerCase())));
  const pages = Math.max(1, Math.ceil(matches.length / 4));
  view.page = Math.max(0, Math.min(pages - 1, view.page));
  const visible = matches.slice(view.page * 4, view.page * 4 + 4);
  const count = matches.reduce((total, product) => total + product.available, 0);
  const sale = catalog.discounts.slice(0, 2).map(discount =>
    "🏷️ **" + safe(discount.name) + "**" + (discount.endsAt ? " · ends " + timestamp(discount.endsAt) : ""));
  const filters = [catalog.categories.find(category => category.id === view.categoryId)?.name, view.search].filter(Boolean);
  const descriptions = [
    (filters.length ? filters.map(safe).join(" / ") : "Showing everything for sale") +
      " · **" + matches.length + " products, " + count + " items** · page " + (view.page + 1) + " of " + pages,
    ...sale,
    ...visible.map(product => "• **" + product.available + "×** " + safe(product.name.slice(0, 80)) +
      " · " + price(product) + " · expires " + timestamp(product.expiresAt))
  ];
  if (!visible.length) descriptions.push("No products available.");
  const embeds = [{ title: "Store", description: descriptions.join("\n\n"), color: 0x5865f2 },
    ...visible.map(product => ({
      title: safe(product.name), color: 0x5865f2,
      ...(product.productUrl ? { url: product.productUrl } : {}),
      ...(product.imageUrl ? { thumbnail: { url: product.imageUrl } } : {}),
      fields: [
        { name: "Price", value: price(product), inline: true },
        { name: "Available", value: String(product.available), inline: true },
        { name: "Retailer", value: safe(product.retailer), inline: true },
        { name: "Raffle expires", value: "⌛ Expires " + timestamp(product.expiresAt) },
        { name: "Shipping", value: safe(product.shipping) }
      ]
    }))];
  const components = [];
  if (visible.length) components.push(row({ type: 3, custom_id: "raffleshop:product:" + view.id,
    placeholder: "Choose a product", options: visible.map(product => ({
      label: product.name.slice(0, 100), value: product.id,
      description: (product.available + " available · " + money(product.unitCents) + " each" +
        (product.regularUnitCents > product.unitCents ? " (" +
          Math.round(100 * (1 - product.unitCents / product.regularUnitCents)) + "% off)" : "")).slice(0, 100)
    })) }));
  const categoryPage = Math.min(view.categoryPage, Math.max(0, Math.ceil(catalog.categories.length / 24) - 1));
  if (catalog.categories.length) components.push(row({ type: 3, custom_id: "raffleshop:category:" + view.id,
    placeholder: "Filter by category", options: [
      { label: "All categories", value: "all", default: !view.categoryId },
      ...catalog.categories.slice(categoryPage * 24, categoryPage * 24 + 24).map(category => ({
        label: category.name, value: category.id, default: category.id === view.categoryId
      }))
    ] }));
  components.push(row(button("◀ Prev", "prev:" + view.id, 2, view.page === 0),
    button("Next ▶", "next:" + view.id, 2, view.page + 1 === pages),
    button("🔎 Search", "search:" + view.id),
    button("Clear filters", "clear:" + view.id, 2, !view.categoryId && !view.search),
    button("🛒 Cart", "cart:" + view.id, 1)));
  components.push(row(button("📦 My orders", "orders:" + view.id), button("Help", "help:" + view.id),
    ...(catalog.categories.length > 24 ? [button("More categories", "categories:" + view.id)] : [])));
  return { embeds, components, allowed_mentions: allowedMentions };
}

// Discord does not support sliders; a product menu and exact quantity modal
// provide the equivalent precise selection without requiring SKU entry.
export function discordApprovalDraft(draft) {
  const pages = Math.max(1, Math.ceil(draft.products.length / 8));
  draft.page = Math.max(0, Math.min(draft.page, pages - 1));
  const start = draft.page * 8;
  const visible = draft.products.slice(start, start + 8);
  const total = draft.products.reduce((sum, product) => sum + product.quantity, 0);
  const ready = draft.products.reduce((sum, product) => sum + product.ready, 0);
  const description = [
    "**" + total + " of " + ready + " units selected** · Page " + (draft.page + 1) + "/" + pages,
    "New stock stays private until you submit. Quantities are the total to have available for sale, including stock already posted.",
    ...visible.map(product => "**" + safe(product.name.slice(0, 110)) + "**\nSKU " + safe(product.sku) +
      " · " + product.ready + " eligible · " + product.posted + " live · **" + product.quantity + " selected**")
  ].join("\n\n");
  const components = [];
  if (visible.length) {
    components.push(row({ type: 3, custom_id: "raffleshop:approval-product:" + draft.id,
      placeholder: "Choose a product to enter a quantity", options: visible.map((product, index) => ({
        label: product.name.slice(0, 100), value: String(start + index),
        description: (product.quantity + " selected of " + product.ready + " eligible · " + product.sku).slice(0, 100)
      })) }));
    components.push(row(button("Select All Stock", "approval-all:" + draft.id, 1),
      button("Reset Draft", "approval-reset:" + draft.id),
      button("Previous", "approval-prev:" + draft.id, 2, draft.page === 0),
      button("Next", "approval-next:" + draft.id, 2, draft.page + 1 === pages)));
    components.push(row(button("Submit & Post Stock", "approval-submit:" + draft.id, 3),
      button("Cancel", "approval-cancel:" + draft.id, 4)));
  }
  return { embeds: [{ title: "Review & approve raffle stock", color: 0x5865f2, description }],
    components, allowed_mentions: allowedMentions };
}

export function createShopDiscord({ store, phraseCodec, baseUrl, findAccount, getCart, updateCart, getOrders }) {
  let discord;
  const views = new Map();
  const approvals = new Map();
  let approvalPanelDigest;
  let approvalPanelInFlight = false;
  const dmInFlight = new Set();
  let removalsInFlight = false;
  let stockAlertInFlight = false;
  let roleProvisioning;
  let roleRetryAt = 0;
  const roleAssignments = new Set();
  const shopUrl = baseUrl + "/target-raffle-club.html";
  const status = () => discord ? {
    ready: true, guildId: discord.guildId, channelId: discord.channelId,
    ...(discord.controlsChannelId ? { controlsChannelId: discord.controlsChannelId } : {}),
    ...(discord.stockChannelId ? { stockChannelId: discord.stockChannelId } : {}),
    ...(discord.verifiedRoleId ? { verifiedRoleId: discord.verifiedRoleId } : {})
  } : { ready: false };
  function newView(userId) {
    const now = Date.now();
    for (const [key, value] of views) if (now - value.createdAt > 1800000) views.delete(key);
    const id = randomUUID();
    const view = { id, userId, page: 0, categoryPage: 0, search: "", categoryId: null, createdAt: now };
    views.set(id, view);
    return view;
  }
  async function provision(context) {
    const name = "🎯│raffle-shop";
    const configuredId = process.env.RAFFLE_SHOP_DISCORD_CHANNEL_ID;
    let channel = context.channels.find(ch => ch.type === 0 && (configuredId ? ch.id === configuredId : String(ch.name || "").split(/[|│┃┊｜]/).pop().toLowerCase().replace(/[^a-z0-9]/g, "") === "raffleshop"));
    if (configuredId && !channel) throw Error("Configured raffle shop channel was not found in the guild.");
    if (!channel) channel = await context.api("/guilds/" + context.guildId + "/channels", "POST", {
      name, type: 0, topic: "Browse available products and pay securely through SLABSNGRABSACO.",
      permission_overwrites: [
        { id: context.guildId, type: 0, allow: "66560", deny: "2048" },
        { id: context.appId, type: 1, allow: "84992", deny: "0" }
      ]
    });
    const payload = {
      embeds: [{ title: "Raffle Shop", color: 0x5865f2,
        description: "Browse products, check prices and availability, and manage your cart. Link Discord to your SLABSNGRABSACO account to buy and view your orders." }],
      components: [row(button("Browse store", "open", 1),
        { type: 2, style: 5, label: "Open shop website", url: shopUrl })],
      allowed_mentions: allowedMentions
    };
    await savePanel(context.api, channel.id, "panel", "raffle-shop-panel", payload);
    discord = { ...context, channelId: channel.id,
      controlsChannelId: discord?.guildId === context.guildId ? discord.controlsChannelId : undefined,
      stockChannelId: discord?.guildId === context.guildId ? discord.stockChannelId : undefined,
      stockRoleId: discord?.guildId === context.guildId ? discord.stockRoleId : undefined,
      verifiedRoleId: discord?.guildId === context.guildId ? discord.verifiedRoleId : undefined };
    void ensureVerifiedRole().catch(error => console.error("Raffle verified role provisioning:", error.message));
    return true;
  }


  async function configureStockAlerts(channelId) {
    if (!discord || !snowflake(channelId)) throw new Error("Raffle stock alerts channel is not ready.");
    const { api, guildId } = discord;
    const name = "Raffle Stock Alerts";
    const roles = await api("/guilds/" + guildId + "/roles");
    const matching = roles.filter(role => String(role.name).toLowerCase() === name.toLowerCase());
    if (matching.length > 1) throw new Error("Duplicate Raffle Stock Alerts roles.");
    let role = matching[0];
    if (role && (role.managed || String(role.permissions) !== "0")) throw new Error("Stock alert role must be unprivileged.");
    if (!role) role = await api("/guilds/" + guildId + "/roles", "POST", {
      name, permissions: "0", mentionable: false, hoist: false
    });
    if (!snowflake(role?.id) || role.managed || String(role.permissions) !== "0") throw new Error("Stock alert role setup failed.");
    discord.stockChannelId = channelId;
    discord.stockRoleId = role.id;
    void publishStockAlerts();
  }

  // Only remove our own stock alerts; leave all other channel messages alone.
  async function cleanStockAlerts(context, keepId) {
    const route = "/channels/" + context.stockChannelId + "/messages";
    let before;
    let removed = 0;
    do {
      const page = await context.api(route + "?limit=100" + (before ? "&before=" + before : ""));
      if (!Array.isArray(page)) throw new Error("Could not read raffle stock message history.");
      for (const message of page) {
        if (message.id === keepId || message.author?.id !== context.appId || !snowflake(message.id) ||
            !message.embeds?.some(embed => /^📦 Raffle stock update · \d+ available$/.test(embed.title || "") &&
              embed.footer?.text === "Availability at time of posting · check Raffle Shop for current stock") ||
            !message.components?.some(group => group.components?.some(component => component.custom_id === "raffleshop:stock-toggle"))) continue;
        try {
          await context.api(route + "/" + message.id, "DELETE");
          removed++;
        } catch (error) {
          if (!/HTTP 404/.test(error.message)) throw error;
        }
      }
      before = page.length === 100 ? page[page.length - 1].id : undefined;
    } while (before);
    console.log("Raffle stock cleanup: removed " + removed + " previous alerts");
  }

  async function publishStockAlerts() {
    if (!discord?.stockChannelId || !discord.stockRoleId || stockAlertInFlight) return;
    stockAlertInFlight = true;
    try {
      const context = discord;
      const pending = await store.change(state => {
        const products = shopCatalog(state).products.map(product => ({
          id: product.id, name: product.name, available: product.available,
          unitCents: product.unitCents, expiresAt: product.expiresAt
        })).sort((a,b) => a.id.localeCompare(b.id));
        const digest = createHash("sha256").update(JSON.stringify(products)).digest("hex");
        const prior = state.stockAlert;
        const sameChannel = prior?.channelId === context.stockChannelId;
        // Reuse the nonce only if the pending snapshot is still current.
        if (sameChannel && prior.pending?.digest === digest) return prior.pending;
        if (sameChannel && prior.digest === digest && prior.messageId && !prior.pending) return;
        const event = { digest, products, id: randomUUID(),
          initial: !sameChannel || prior.digest === digest };
        state.stockAlert = { ...(sameChannel ? prior : {}), channelId: context.stockChannelId, pending: event };
        return event;
      });
      if (pending) {
        const total = pending.products.reduce((sum, item) => sum + item.available, 0);
        const details = pending.products.slice(0, 15).map(product =>
          "**" + product.available + "×** " + safe(product.name.slice(0, 130)) + " — **" + money(product.unitCents) +
          "**\nExpires " + timestamp(product.expiresAt)).join("\n\n");
        const ping = !pending.initial;
        const sent = await context.api("/channels/" + context.stockChannelId + "/messages", "POST", {
          content: ping ? "<@&" + context.stockRoleId + ">" : "",
          embeds: [{ title: "📦 Raffle stock update · " + total + " available", color: 0xf4a940,
            description: (details || "No items are currently in stock.") +
              (pending.products.length > 15 ? "\n\n+" + (pending.products.length - 15) + " more products in the shop." : ""),
            footer: { text: "Availability at time of posting · check Raffle Shop for current stock" },
            timestamp: new Date().toISOString() }],
          components: [row({ type: 2, style: 5, label: "Shop now", emoji: { name: "🛍️" },
            url: "https://discord.com/channels/" + context.guildId + "/" + context.channelId },
            button("🔔 Stock alerts on / off", "stock-toggle"))],
          allowed_mentions: { parse: [], roles: ping ? [context.stockRoleId] : [] },
          nonce: pending.id.replaceAll("-", "").slice(0, 24), enforce_nonce: true
        });
        if (!snowflake(sent?.id)) throw new Error("Stock alert post returned no message ID.");
        await store.change(state => {
          if (state.stockAlert?.pending?.id !== pending.id) return;
          state.stockAlert = { channelId: context.stockChannelId, digest: pending.digest,
            messageId: sent.id, cleanupPending: true };
          return true;
        });
        console.log("Raffle stock posted: " + total + " available across " + pending.products.length + " products");
      }
      // Post first, then remove old messages. Retry cleanup independently of stock changes.
      const latest = (await store.read()).stockAlert;
      if (latest?.channelId === context.stockChannelId && latest.cleanupPending && snowflake(latest.messageId)) {
        await cleanStockAlerts(context, latest.messageId);
        await store.change(state => {
          if (state.stockAlert?.messageId !== latest.messageId) return;
          delete state.stockAlert.cleanupPending;
          return true;
        });
      }
    } catch (error) {
      console.error("Raffle stock update:", error.message);
    } finally {
      stockAlertInFlight = false;
    }
  }

  async function savePanel(api, channelId, key, nonce, payload) {
    const route = "/channels/" + channelId + "/messages";
    const existing = (await store.read())[key];
    if (existing?.channelId === channelId) {
      try {
        await api(route + "/" + existing.messageId, "PATCH", payload);
        return;
      } catch (error) {
        if (!/HTTP 404/.test(error.message)) throw error;
      }
    }
    const sent = await api(route, "POST", { ...payload, nonce, enforce_nonce: true });
    await store.change(state => (state[key] = { channelId, messageId: sent.id }));
  }

  function approvalPanel(products) {
    const held = products.reduce((sum, product) => sum + product.ready - product.posted, 0);
    const lines = products.slice(0, 12).map(product => "**" + safe(product.name.slice(0, 105)) + "** · " +
      (product.ready - product.posted) + " awaiting approval · " + product.posted + " live");
    return {
      embeds: [{ title: "Raffle Shop controls", color: 0x5865f2,
        description: "**" + held + " eligible units awaiting approval**\n" +
          "New stock is held privately. Review quantities, select all or enter individual amounts, then submit to publish.\n\n" +
          (lines.join("\n") || "No eligible stock right now.") +
          (products.length > 12 ? "\n+" + (products.length - 12) + " more products in review." : "") }],
      components: [row(button("Review & approve stock", "approval-open", 1),
        button("Set shop quantity", "owner-quantity"),
        { type: 2, style: 5, label: "Open Raffle Shop Admin", url: baseUrl + "/raffle-shop-admin.html" })],
      allowed_mentions: allowedMentions
    };
  }

  async function refreshApprovalPanel() {
    if (!discord?.controlsChannelId || approvalPanelInFlight) return;
    approvalPanelInFlight = true;
    try {
      const context = discord;
      const products = shopApprovalSnapshot(await store.read());
      const digest = createHash("sha256").update(JSON.stringify([context.controlsChannelId, products])).digest("hex");
      if (digest === approvalPanelDigest) return;
      await savePanel(context.api, context.controlsChannelId, "controlsPanel", "raffle-controls-panel", approvalPanel(products));
      approvalPanelDigest = digest;
    } catch (error) {
      console.error("Raffle approval panel:", error.message);
    } finally { approvalPanelInFlight = false; }
  }

  async function provisionControls({ api, guildId, appId, ownerId, adminCategory, channels }) {
    if (!adminCategory?.id || !snowflake(ownerId) || !snowflake(appId) || discord?.guildId !== guildId) {
      throw new Error("The private raffle controls require the Admin Only category and store.");
    }
    const name = "raffle-controls";
    const overwrites = [
      { id: guildId, type: 0, deny: "1024" },
      { id: appId, type: 1, allow: "68624" },
      { id: ownerId, type: 1, allow: "68608" }
    ];
    const permissionMatches = channel => channel.parent_id === adminCategory.id &&
      channel.permission_overwrites?.length === overwrites.length &&
      overwrites.every(expected => channel.permission_overwrites.some(entry =>
        entry.id === expected.id && Number(entry.type) === expected.type &&
        String(entry.allow || "0") === (expected.allow || "0") &&
        String(entry.deny || "0") === (expected.deny || "0")));
    let channel = channels.find(item => item.type === 0 && item.name === name && item.parent_id === adminCategory.id);
    if (!channel) {
      channel = await api("/guilds/" + guildId + "/channels", "POST", {
        name, type: 0, parent_id: adminCategory.id, permission_overwrites: overwrites,
        topic: "Private controls for the Raffle Shop."
      });
    } else if (!permissionMatches(channel)) {
      await api("/channels/" + channel.id, "PATCH", { permission_overwrites: overwrites });
    }
    const checked = await api("/channels/" + channel.id);
    if (!permissionMatches(checked)) throw new Error("Could not verify private raffle controls permissions.");
    const products = shopApprovalSnapshot(await store.read());
    await savePanel(api, channel.id, "controlsPanel", "raffle-controls-panel", approvalPanel(products));
    discord.controlsChannelId = channel.id;
    approvalPanelDigest = createHash("sha256").update(JSON.stringify([channel.id, products])).digest("hex");
    return channel.id;
  }
  async function handle(d) {
    if (!discord || d.guild_id !== discord.guildId ||
        (d.channel_id !== discord.channelId && d.channel_id !== discord.controlsChannelId && d.channel_id !== discord.stockChannelId)) return false;
    const userId = String(d.member?.user?.id || "");
    if (!snowflake(userId)) return false;
    const [, action, viewId, productId] = String(d.data.custom_id).split(":");
    const callback = "/interactions/" + d.id + "/" + d.token + "/callback";
    let acknowledged = false;
    const respond = async (type, data) => {
      await discord.api(callback, "POST", { type, data });
      acknowledged = true;
    };
    const link = (label, url = shopUrl) => ({ type: 2, style: 5, label, url });
    const reply = (content, components = []) =>
      respond(4, { content, components, allowed_mentions: allowedMentions, flags: 64 });
    const modal = (title, actionId, label, max) => respond(9, {
      title, custom_id: "raffleshop:" + actionId,
      components: [row({ type: 4, style: 1, custom_id: "value", label, max_length: max, required: true })]
    });
    try {
      if (action === "stock-toggle") {
        if (d.channel_id !== discord.stockChannelId || !discord.stockRoleId) return await reply("Use the stock alerts channel.");
        const enabled = (d.member?.roles || []).includes(discord.stockRoleId);
        await respond(5, { flags: 64 });
        let content;
        try {
          await discord.api("/guilds/" + discord.guildId + "/members/" + userId + "/roles/" + discord.stockRoleId, enabled ? "DELETE" : "PUT");
          content = enabled ? "Raffle stock alerts are off." : "Raffle stock alerts are on.";
        } catch (error) { content = "Could not change your alert preference. Please try again."; }
        return await discord.api("/webhooks/" + discord.appId + "/" + d.token + "/messages/@original", "PATCH", { content, allowed_mentions: allowedMentions });
      }
      if (action?.startsWith("approval-")) {
        if (userId !== discord.ownerId) return await reply("Only the Discord server owner can approve stock.");
        if (d.channel_id !== discord.controlsChannelId) return await reply("Use the private raffle controls in Admin Only.");
        const now = Date.now();
        for (const [id, draft] of approvals) {
          if (now - draft.createdAt > 1800000) approvals.delete(id);
        }
        if (action === "approval-open") {
          const products = shopApprovalSnapshot(await store.read());
          if (!products.length) return await reply("There is no eligible stock to review. New arrivals will appear here after scanning and verification.");
          // Invalidate previous drafts for this owner so stale controls cannot overwrite a newer review.
          for (const [id, draft] of approvals) if (draft.userId === userId) approvals.delete(id);
          const draft = { id: randomUUID(), userId, createdAt: now, page: 0,
            products: products.map(product => ({ ...product, quantity: product.posted })) };
          approvals.set(draft.id, draft);
          return await respond(4, { ...discordApprovalDraft(draft), flags: 64 });
        }
        const draft = approvals.get(viewId);
        if (!draft || draft.userId !== userId || draft.submitting) return await reply("This review is no longer active. Open Review & approve stock again.");
        if (action === "approval-product") {
          const index = Number(d.data.values?.[0]);
          const product = draft.products[index];
          if (!Number.isInteger(index) || !product) return await reply("Choose a valid product.");
          return await respond(9, { title: "Set product quantity",
            custom_id: "raffleshop:approval-quantity:" + draft.id + ":" + index,
            components: [row({ type: 4, style: 1, custom_id: "value",
              label: "Quantity (0–" + product.ready + ", or ALL)", max_length: 10,
              value: String(product.quantity), required: true })] });
        }
        if (action === "approval-quantity") {
          const product = draft.products[Number(productId)];
          const value = String(d.data.components?.flatMap(component => component.components || [component.component])
            .find(component => component?.custom_id === "value")?.value || "").trim().toUpperCase();
          const quantity = value === "ALL" ? product?.ready : /^\d{1,9}$/.test(value) ? Number(value) : -1;
          if (!product || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > product.ready)
            return await reply("Enter a whole number from 0 to " + (product?.ready || 0) + " or ALL.");
          product.quantity = quantity;
          return await respond(7, discordApprovalDraft(draft));
        }
        if (action === "approval-all") draft.products.forEach(product => { product.quantity = product.ready; });
        else if (action === "approval-reset") draft.products.forEach(product => { product.quantity = product.posted; });
        else if (action === "approval-prev") draft.page--;
        else if (action === "approval-next") draft.page++;
        else if (action === "approval-cancel") {
          approvals.delete(draft.id);
          return await respond(7, { content: "Draft canceled. No stock was changed.", embeds: [], components: [], allowed_mentions: allowedMentions });
        } else if (action === "approval-submit") {
          draft.submitting = true;
          try {
            await respond(6);
            const result = await store.change(state => submitShopApprovals(state, draft.products));
            approvals.delete(draft.id);
            void notifyRemovedStock();
            void publishStockAlerts();
            void refreshApprovalPanel();
            return await discord.api("/webhooks/" + discord.appId + "/" + d.token + "/messages/@original", "PATCH", {
              content: "Approved and saved: " + result.posted + " of " + result.ready + " eligible units across " +
                result.products.length + " products. New arrivals still require approval.",
              embeds: [], components: [], allowed_mentions: allowedMentions
            });
          } catch (error) {
            approvals.delete(draft.id);
            if (!acknowledged) throw error;
            return await discord.api("/webhooks/" + discord.appId + "/" + d.token + "/messages/@original", "PATCH", {
              content: error instanceof ShopError ? error.message : "Unable to confirm stock approval. Reopen the review to check current inventory.",
              embeds: [], components: [], allowed_mentions: allowedMentions
            });
          }
        } else return await reply("Unknown approval action.");
        return await respond(7, discordApprovalDraft(draft));
      }
      if (action === "owner-quantity" || action === "owner-quantity-submit") {
        if (userId !== discord.ownerId) return await reply("Only the Discord server owner can change shop quantities.");
        if (d.channel_id !== discord.controlsChannelId) {
          return await reply("Use the private raffle controls in Admin Only.");
        }
        if (action === "owner-quantity") return await respond(9, {
          title: "Set shop quantity", custom_id: "raffleshop:owner-quantity-submit",
          components: [
            row({ type: 4, style: 1, custom_id: "sku", label: "Product SKU", max_length: 64, required: true }),
            row({ type: 4, style: 1, custom_id: "quantity", label: "Units to post (0 or ALL allowed)", max_length: 5, required: true })
          ]
        });
        const inputs = (d.data.components || []).flatMap(component => component.components || [component.component]);
        const sku = String(inputs.find(input => input?.custom_id === "sku")?.value || "").trim().toUpperCase();
        const amount = String(inputs.find(input => input?.custom_id === "quantity")?.value || "").trim().toUpperCase();
        if (amount !== "ALL" && !/^\d{1,5}$/.test(amount)) return await reply("Enter a whole number from 0 to 10,000 or ALL.");
        try {
          const result = await store.change(state =>
            setShopListingQuantity(state, state.products.find(product => product.sku === sku)?.id, amount === "ALL" ? null : Number(amount)));
          void notifyRemovedStock();
          void publishStockAlerts();
          void refreshApprovalPanel();
          return await reply("SKU " + safe(sku) + " · " + result.posted + " of " + result.ready + " eligible units posted.");
        } catch (error) {
          if (error instanceof ShopError) return await reply(error.message);
          throw error;
        }
      }
      if (d.channel_id !== discord.channelId) return false;
      const view = action === "open" ? newView(userId) : views.get(viewId);
      if (!view || view.userId !== userId || Date.now() - view.createdAt > 1800000) {
        return await reply("This store view expired. Open the store again.");
      }
      if (action === "search") return await modal("Search the store", "searched:" + view.id, "What are you looking for?", 80);
      if (action === "product") return await modal("Set cart quantity",
        "quantity:" + view.id + ":" + d.data.values[0], "Quantity (0 to remove)", 3);
      if (action === "help") return await reply("Select a product and enter a quantity. Open Cart to check out. " +
        "Available stock closes at the displayed time. Paid orders appear in My orders and are confirmed by private Discord DM.");
      const value = String(d.data.components?.flatMap(component => component.components || [component.component])
        .find(component => component?.custom_id === "value")?.value || "");
      if (["quantity", "cart", "orders"].includes(action)) {
        await respond(5, { flags: 64 });
        const update = (content, components = []) => discord.api(
          "/webhooks/" + discord.appId + "/" + d.token + "/messages/@original",
          "PATCH", { content, components, allowed_mentions: allowedMentions });
        try {
          const account = await findAccount(userId);
          if (!account) return await update("Link your Discord account on the website to continue.", [row(link("Open website"))]);
          if (action === "quantity") {
            if (!/^\d{1,3}$/.test(value)) throw new ShopError("Enter a quantity from 0 to 100.");
            await updateCart(account.id, productId, Number(value));
          }
          if (action === "orders") {
            const orders = await getOrders(account.id);
            return await update(orders.slice(0, 10).map(order => "**" + order.id.slice(0, 8) + "** · " +
              order.status + " · " + money(order.totalCents)).join("\n") || "You have no shop orders.",
            [row(link("View my orders", shopUrl + "#orders"))]);
          }
          const cart = await getCart(account.id);
          const summary = cart.lines.slice(0, 10).map(line =>
            line.quantity + "× " + safe(line.name.slice(0, 85)) + " · " +
              (line.quantity > line.available ? "unavailable" : money(line.unitCents * line.quantity)));
          return await update(summary.join("\n") + (cart.lines.length > 10 ? "\n+" + (cart.lines.length - 10) + " more" : "") +
            (summary.length ? "\n**Total: " + money(cart.totalCents) + "**" : "Your cart is empty."),
          [row(link("Open cart & checkout", shopUrl + "#cart"))]);
        } catch (error) {
          return await update(error instanceof ShopError ? error.message : "The shop could not update your request.");
        }
      }
      const catalog = shopCatalog(await store.read());
      if (action === "prev") view.page--;
      if (action === "next") view.page++;
      if (action === "category") {
        const selected = d.data.values?.[0];
        view.categoryId = catalog.categories.find(category => category.id === selected)?.id || null;
        view.page = 0;
      }
      if (action === "categories") view.categoryPage = (view.categoryPage + 1) % Math.ceil(catalog.categories.length / 24);
      if (action === "searched" || action === "clear") {
        view.search = action === "searched" ? value.trim().slice(0, 80) : "";
        if (action === "clear") view.categoryId = null;
        view.page = 0;
      }
      const data = discordShopCatalog(catalog, view);
      if (action === "open" || action === "searched") await respond(4, { ...data, flags: 64 });
      else await respond(7, data);
    } catch (error) {
      console.error("Raffle shop Discord interaction failed", error.name);
      if (!acknowledged) await reply("The store is temporarily unavailable.").catch(() => {});
    }
    return true;
  }
  async function notifyOwnerPaid(orderId, title, body, path) {
    if (!discord || !snowflake(discord.ownerId)) return false;
    const dm = await discord.api("/users/@me/channels", "POST", { recipient_id: discord.ownerId });
    const nonce = createHash("sha256").update("raffle-shop-paid:" + orderId).digest("hex").slice(0, 24);
    await discord.api("/channels/" + dm.id + "/messages", "POST", {
      content: "**" + safe(title) + "**\n" + safe(body),
      components: [row({ type: 2, style: 5, label: "View Admin orders", url: baseUrl + path })],
      allowed_mentions: allowedMentions, nonce, enforce_nonce: true
    });
    return true;
  }

  async function notifyRemovedStock() {
    if (!discord || !snowflake(discord.ownerId) || removalsInFlight) return;
    removalsInFlight = true;
    try {
      const { removalNotices = [] } = await store.read();
      if (!removalNotices.length) return;
      const dm = await discord.api("/users/@me/channels", "POST", { recipient_id: discord.ownerId });
      const chunkSize = 5;
      for (const notice of removalNotices) {
        for (let index = notice.sent; index < notice.removed.length; index += chunkSize) {
          const chunk = notice.removed.slice(index, index + chunkSize);
          const rows = chunk.map(unit => "• " + (unit.email ? safe(unit.email) : "No source email recorded for unit " + unit.id));
          const nonce = createHash("sha256").update(notice.id).update(String(index)).digest("hex").slice(0, 24);
          await discord.api("/channels/" + dm.id + "/messages", "POST", {
            content: "**Removed from Raffle Shop availability**\n" + safe(notice.name) + " · " + safe(notice.sku) +
              "\n" + rows.join("\n"),
            allowed_mentions: allowedMentions, nonce, enforce_nonce: true
          });
          await store.change(state => {
            const current = state.removalNotices.find(item => item.id === notice.id);
            if (!current) return;
            current.sent = index + chunk.length;
            if (current.sent === current.removed.length) {
              state.removalNotices = state.removalNotices.filter(item => item.id !== notice.id);
            }
            return true;
          });
        }
      }
    } catch (error) {
      console.error("Raffle Shop owner inventory notice failed:", error.name);
    } finally {
      removalsInFlight = false;
    }
  }

  async function ensureVerifiedRole() {
    if (!discord || discord.verifiedRoleId || Date.now() < roleRetryAt) return discord?.verifiedRoleId;
    if (!roleProvisioning) {
      const context = discord;
      roleProvisioning = (async () => {
        const name = "Raffle Club";
        const roles = await context.api("/guilds/" + context.guildId + "/roles");
        const matching = roles.filter(role => ["verified raffles", "raffle club"].includes(String(role.name).trim().toLowerCase()));
        if (matching.length > 1) throw new Error("Multiple Raffle Club or legacy VERIFIED RAFFLES roles exist; manual reconciliation required.");
        let role = matching[0];
        if (role && (role.managed || String(role.permissions) !== "0")) {
          throw new Error("The existing Raffle Club role has permissions or is managed.");
        }
        if (!role) role = await context.api("/guilds/" + context.guildId + "/roles", "POST", {
          name, permissions: "0", mentionable: false, hoist: false
        });
        else if (role.name !== name) role = await context.api("/guilds/" + context.guildId + "/roles/" + role.id, "PATCH", { name });
        if (!snowflake(role?.id) || role.name !== name || role.managed || String(role.permissions) !== "0") {
          throw new Error("Discord did not confirm the unprivileged Raffle Club role.");
        }
        context.verifiedRoleId = role.id;
        console.log("Raffle verified role ready:", role.id);
        return role.id;
      })().catch(error => {
        roleRetryAt = Date.now() + 60000;
        throw error;
      }).finally(() => { roleProvisioning = undefined; });
    }
    return roleProvisioning;
  }

  async function assignVerifiedRole(order) {
    if (!discord || order.status !== "paid" || order.totalCents <= 0 || order.verifiedRoleAssignedAt ||
        roleAssignments.has(order.id)) return;
    roleAssignments.add(order.id);
    try {
      const account = await findAccount(order.discordUserId);
      if (!account || String(account.id) !== order.accountId) return;
      const roleId = await ensureVerifiedRole();
      if (!roleId) return;
      await discord.api("/guilds/" + discord.guildId + "/members/" + order.discordUserId + "/roles/" + roleId, "PUT");
      await store.change(state => {
        const current = state.orders.find(item => item.id === order.id && item.status === "paid");
        if (!current || current.verifiedRoleAssignedAt) return;
        current.verifiedRoleAssignedAt = Date.now();
        return true;
      });
    } finally {
      roleAssignments.delete(order.id);
    }
  }

  async function fulfill(order) {
    if (!discord || order.discordDeliveredAt || dmInFlight.has(order.id)) return;
    dmInFlight.add(order.id);
    try {
      const account = await findAccount(order.discordUserId);
      if (!account || String(account.id) !== order.accountId) return;
      const state = await store.read();
      const completed = state.orders.find(item => item.id === order.id);
      if (completed?.status !== "paid" || completed.discordDeliveredAt) return;
      const phrases = paidWinPhrases(state, completed, phraseCodec);
      const dm = await discord.api("/users/@me/channels", "POST", { recipient_id: order.discordUserId });
      // One message per purchased win gives every phrase a stable idempotency key.
      for (const phrase of phrases) {
        const nonce = createHash("sha256").update(order.id).update(phrase.id).digest("hex").slice(0, 24);
        await discord.api("/channels/" + dm.id + "/messages", "POST", {
          content: "Raffle Shop fulfillment · " + order.id.slice(0, 8) + "\n```\n" + phrase.pair + "\n```",
          allowed_mentions: allowedMentions, nonce, enforce_nonce: true
        });
        await store.change(latest => {
          const current = latest.orders.find(item => item.id === order.id && item.status === "paid");
          if (!current) return;
          current.phraseDeliveredIds = [...new Set([...(current.phraseDeliveredIds || []), phrase.id])];
          return true;
        });
      }
      const summary = order.lines.slice(0, 8).map(line => line.quantity + "× " + safe(line.name.slice(0, 80)));
      const prefix = "**Raffle Shop order confirmed** · " + order.id.slice(0, 8) + "\n";
      const sent = await discord.api("/channels/" + dm.id + "/messages", "POST", {
        content: prefix + summary.join("\n") + "\n**Paid: " + money(order.totalCents) + "**",
        components: [row({ type: 2, style: 5, label: "View order", url: shopUrl + "?order=" + order.id + "#orders" })],
        allowed_mentions: allowedMentions, nonce: order.id.replaceAll("-", "").slice(0, 24), enforce_nonce: true
      });
      await store.change(state => {
        const current = state.orders.find(item => item.id === order.id);
        if (!current || current.discordDeliveredAt) return;
        current.discordDeliveredAt = new Date().toISOString();
        current.discordMessageId = sent.id;
        return true;
      });
    } finally {
      dmInFlight.delete(order.id);
    }
  }
  return { provision, provisionControls, handle, fulfill, assignVerifiedRole, notifyOwnerPaid, notifyRemovedStock, configureStockAlerts, publishStockAlerts, refreshApprovalPanel, status };
}
