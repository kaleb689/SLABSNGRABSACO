import { createHash, randomUUID } from "node:crypto";
import { shopCatalog, snowflake, setShopListingQuantity, setShopStockWithheld, rafflePointsEarned, ShopError } from "./raffle-shop-store.js";
import { christmasActive } from "./christmas-branding.js";
import { raffleTrackingForAccount } from "./raffle-item-tracking.js";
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

export function discordShopCatalog(catalog, view, festive = christmasActive()) {
  const categoryNames = new Map(catalog.categories.map(category => [category.id, category.name]));
  const categoryOrder = new Map(catalog.categories.map((category, index) => [category.id, index]));
  if (view.categoryId && !categoryNames.has(view.categoryId)) {
    view.categoryId = null;
    view.page = 0;
  }
  const matches = catalog.products.filter(product =>
    (!view.categoryId || product.categoryId === view.categoryId) &&
    (!view.search || (product.name + " " + product.sku).toLowerCase().includes(view.search.toLowerCase())))
    .sort((left, right) => categoryOrder.get(left.categoryId) - categoryOrder.get(right.categoryId));
  const pages = Math.max(1, Math.ceil(matches.length / 4));
  view.page = Math.max(0, Math.min(pages - 1, view.page));
  const visible = matches.slice(view.page * 4, view.page * 4 + 4);
  const count = matches.reduce((total, product) => total + product.available, 0);
  const sale = catalog.discounts.slice(0, 2).map(discount =>
    "🏷️ **" + safe(discount.name) + "**" + (discount.endsAt ? " · ends " + timestamp(discount.endsAt) : ""));
  const filters = [categoryNames.get(view.categoryId), view.search].filter(Boolean);
  const sections = [];
  for (const product of visible) {
    const previous = sections.at(-1);
    const section = previous?.id === product.categoryId ? previous : {
      id: product.categoryId,
      lines: ["**" + safe(categoryNames.get(product.categoryId)) + "**"]
    };
    if (section !== previous) sections.push(section);
    section.lines.push("• **" + product.available + "×** " + safe(product.name) +
      " · " + price(product) + " · limit " + product.checkoutLimit + " · expires " + timestamp(product.expiresAt));
  }
  const descriptions = [
    (filters.length ? filters.map(safe).join(" / ") : "Showing everything for sale") +
      " · **" + matches.length + " products, " + count + " items** · page " + (view.page + 1) + " of " + pages,
    ...sale,
    ...sections.map(section => section.lines.join("\n"))
  ];
  if (!visible.length) descriptions.push("No products available.");
  const embeds = [{ title: festive ? "🎄 Christmas Raffle Shop" : "Store", description: descriptions.join("\n\n"), color: festive ? 0x18794e : 0x5865f2 },
    ...visible.map(product => ({
      title: safe(product.name), color: festive ? 0xb42336 : 0x5865f2,
      ...(product.productUrl ? { url: product.productUrl } : {}),
      ...(product.imageUrl ? { thumbnail: { url: product.imageUrl } } : {}),
      fields: [
        { name: "Price", value: price(product), inline: true },
        { name: "Available", value: product.available + "/" + (product.stockTotal ?? product.available), inline: true },
        { name: "Retailer checkout limit", value: String(product.checkoutLimit), inline: true },
        { name: "Retailer", value: safe(product.retailer), inline: true },
        { name: "SKU", value: product.productUrl ? "[" + safe(product.sku) + "](<" + product.productUrl + ">)" : safe(product.sku), inline: true },
        { name: "Raffle expires", value: "⌛ Expires " + timestamp(product.expiresAt) },
        { name: "Shipping", value: safe(product.shipping) }
      ]
    }))];
  const components = [];
  if (visible.length) components.push(row({ type: 3, custom_id: "raffleshop:product:" + view.id,
    placeholder: "Choose a product", options: visible.map(product => ({
      label: product.name.length <= 100 ? product.name : "SKU " + product.sku, value: product.id,
      description: (product.available + " available · " + money(product.unitCents) + " each" +
        (product.regularUnitCents > product.unitCents ? " (" +
          Math.round(100 * (1 - product.unitCents / product.regularUnitCents)) + "% off)" : "")).slice(0, 100)
    })) }));
  view.categoryPage = Math.min(view.categoryPage, Math.max(0, Math.ceil(catalog.categories.length / 24) - 1));
  const categoryPage = view.categoryPage;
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

export function createShopDiscord({ store, phraseCodec, baseUrl, findAccount, getCart, updateCart, getOrders }) {
  let discord;
  const views = new Map();
  const dmInFlight = new Set();
  let removalsInFlight = false;
  let stockAlertInFlight = false;
  let roleProvisioning;
  let roleRetryAt = 0;
  const roleAssignments = new Set();
  const checkoutAnnouncements = new Set();
  const shopUrl = baseUrl + "/target-raffle-club.html";
  const status = () => discord ? {
    ready: true, guildId: discord.guildId, channelId: discord.channelId,
    ...(discord.controlsChannelId ? { controlsChannelId: discord.controlsChannelId } : {}),
    ...(discord.stockChannelId ? { stockChannelId: discord.stockChannelId } : {}),
    ...(discord.verifiedRoleId ? { verifiedRoleId: discord.verifiedRoleId } : {})
  } : { ready: false };
  function newView(userId) {
    return { id: randomUUID(), userId, page: 0, categoryPage: 0, search: "", categoryId: null };
  }
  async function deleteStoreView(view) {
    try {
      await view.api(view.responsePath, "DELETE");
      clearTimeout(view.expiry);
    } catch (error) {
      if (/HTTP 404/.test(error.message)) clearTimeout(view.expiry);
      else console.error("Could not remove a private Raffle Shop view.");
    }
  }
  function rememberStoreView(view, context, token) {
    const previous = views.get(view.userId);
    view.api = context.api;
    view.responsePath = "/webhooks/" + context.appId + "/" + token + "/messages/@original";
    // Interaction webhooks expire after 15 minutes. Retire the view while its response can still be deleted.
    view.expiry = setTimeout(() => {
      if (views.get(view.userId) === view) views.delete(view.userId);
      void deleteStoreView(view);
    }, 14 * 60000).unref();
    views.set(view.userId, view);
    if (previous) void deleteStoreView(previous);
  }
  async function provision(context) {
    const festive = christmasActive();
    const name = (festive ? "🎁│" : "🎯│") + "raffle-shop";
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
      embeds: [{ title: festive ? "🎁 Christmas Raffle Shop" : "Raffle Shop", color: festive ? 0x18794e : 0x5865f2,
        ...(festive ? { thumbnail: { url: baseUrl + "/slabsngrabs-aco-christmas-2026.png" } } : {}),
        description: "Browse products, check prices and availability, and manage your cart. Link Discord to your SLABSNGRABSACO account to buy and view your orders." }],
      components: [row(button(festive ? "🎁 Browse store" : "Browse store", "open", festive ? 3 : 1),
        { type: 2, style: 5, label: "Open shop website", url: shopUrl })],
      allowed_mentions: allowedMentions
    };
    await savePanel(context.api, channel.id, "panel", "raffle-shop-panel", payload);
    discord = { ...context, channelId: channel.id,
      controlsChannelId: discord?.guildId === context.guildId ? discord.controlsChannelId : undefined,
      checkoutChannelId: discord?.guildId === context.guildId ? discord.checkoutChannelId : undefined,
      stockChannelId: discord?.guildId === context.guildId ? discord.stockChannelId : undefined,
      helpChannelId: discord?.guildId === context.guildId ? discord.helpChannelId : undefined,
      stockRoleId: discord?.guildId === context.guildId ? discord.stockRoleId : undefined,
      verifiedRoleId: discord?.guildId === context.guildId ? discord.verifiedRoleId : undefined };
    void ensureVerifiedRole().catch(error => console.error("Raffle verified role provisioning:", error.message));
    return true;
  }


  async function configureStockAlerts(channelId, helpChannelId, checkoutChannelId) {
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
    discord.helpChannelId = helpChannelId;
    discord.checkoutChannelId = checkoutChannelId;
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
            !message.embeds?.some(embed => /^(?:📦 Raffle|🔔 Christmas raffle) stock update · \d+ available$/.test(embed.title || "") &&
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
      const festive = christmasActive();
      const pending = await store.change(state => {
        const products = shopCatalog(state, Date.now(), { includeSoldOut: true }).products.map(product => ({
          id: product.id, name: product.name, available: product.available, stockTotal: product.stockTotal,
          unitCents: product.unitCents, expiresAt: product.expiresAt, checkoutLimit: product.checkoutLimit
        })).sort((a,b) => a.id.localeCompare(b.id));
        const digest = createHash("sha256").update(JSON.stringify(products)).digest("hex");
        const prior = state.stockAlert;
        const sameChannel = prior?.channelId === context.stockChannelId;
        // Reuse the nonce only if the pending snapshot is still current.
        if (sameChannel && prior.pending?.digest === digest && Boolean(prior.pending.festive) === festive) return prior.pending;
        if (sameChannel && prior.digest === digest && Boolean(prior.festive) === festive && prior.messageId && !prior.pending) return;
        const event = { digest, products, festive, id: randomUUID(),
          initial: !sameChannel || prior.digest === digest };
        state.stockAlert = { ...(sameChannel ? prior : {}), channelId: context.stockChannelId, pending: event };
        return event;
      });
      if (pending) {
        const total = pending.products.reduce((sum, item) => sum + item.available, 0);
        const alertProducts = pending.products.slice(0, 10);
        const details = alertProducts.map(product =>
          "**" + product.available + "/" + (product.stockTotal ?? product.available) + (product.available ? " available" : " sold out") + "** · " + safe(product.name) + " — **" + money(product.unitCents) +
          "** · retailer checkout limit " + product.checkoutLimit + "\nExpires " + timestamp(product.expiresAt)).join("\n\n");
        const ping = !pending.initial;
        const sent = await context.api("/channels/" + context.stockChannelId + "/messages", "POST", {
          content: ping ? "<@&" + context.stockRoleId + ">" : "",
          embeds: [{ title: (pending.festive ? "🔔 Christmas raffle" : "📦 Raffle") + " stock update · " + total + " available",
            color: pending.festive ? 0xb42336 : 0xf4a940,
            description: (details || "No items are currently in stock.") +
              (pending.products.length > alertProducts.length ? "\n\n+" + (pending.products.length - alertProducts.length) + " more products in the shop." : ""),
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
          state.stockAlert = { channelId: context.stockChannelId, digest: pending.digest, festive: Boolean(pending.festive),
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

  async function provisionControls({ api, guildId, appId, ownerId, adminCategory, channels }) {
    if (!adminCategory?.id || !snowflake(ownerId) || !snowflake(appId) || discord?.guildId !== guildId) {
      throw new Error("The private raffle controls require the Admin Only category and store.");
    }
    const festive = christmasActive();
    const name = festive ? "🎄│raffle-controls" : "raffle-controls";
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
    let channel = channels.find(item => item.type === 0 && String(item.name || "").split("│").pop() === "raffle-controls" && item.parent_id === adminCategory.id);
    if (!channel) {
      channel = await api("/guilds/" + guildId + "/channels", "POST", {
        name, type: 0, parent_id: adminCategory.id, permission_overwrites: overwrites,
        topic: "Private controls for the Raffle Shop."
      });
    } else if (!permissionMatches(channel) || channel.name !== name) {
      await api("/channels/" + channel.id, "PATCH", {
        ...(channel.name !== name ? { name } : {}),
        ...(!permissionMatches(channel) ? { permission_overwrites: overwrites } : {})
      });
    }
    const checked = await api("/channels/" + channel.id);
    if (!permissionMatches(checked)) throw new Error("Could not verify private raffle controls permissions.");
    await savePanel(api, channel.id, "controlsPanel", "raffle-controls-panel", {
      embeds: [{ title: festive ? "🎄 Raffle Shop controls" : "Raffle Shop controls", color: festive ? 0x18794e : 0x5865f2,
        description: "Set the listed quantity for a SKU, or withhold the item from the store. Reopening restores the remaining eligible stock within its quantity limit." }],
      components: [row(button("Set shop quantity", "owner-quantity", 1),
        button("Withhold stock", "owner-withhold"), button("Reopen stock", "owner-reopen", 3),
        { type: 2, style: 5, label: "Open Raffle Shop Admin", url: baseUrl + "/raffle-shop-admin.html" })],
      allowed_mentions: allowedMentions
    });
    discord.controlsChannelId = channel.id;
    return channel.id;
  }
  async function handle(d) {
    if (!discord || d.guild_id !== discord.guildId ||
        (d.channel_id !== discord.channelId && d.channel_id !== discord.controlsChannelId && d.channel_id !== discord.stockChannelId && d.channel_id !== discord.helpChannelId)) return false;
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
      if (action === "checkout-limits" && d.channel_id === discord.helpChannelId) {
        const { products } = shopCatalog(await store.read());
        const visible = products.slice(0, 10);
        const description = visible.map(product =>
          "**" + safe(product.name) + "** · limit " + product.checkoutLimit + " · SKU " + safe(product.sku)).join("\n\n");
        return await respond(4, {
          flags: 64, allowed_mentions: allowedMentions,
          embeds: [{ title: "Retailer checkout limits", description: description || "No products are currently listed." }],
          components: [row(link("Open Raffle Shop"))]
        });
      }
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
      if (["owner-withhold", "owner-reopen", "owner-withhold-submit", "owner-reopen-submit"].includes(action)) {
        if (userId !== discord.ownerId || d.channel_id !== discord.controlsChannelId) {
          return await reply("Only the Discord server owner can change stock visibility in the private raffle controls.");
        }
        const withheld = action.startsWith("owner-withhold");
        if (!action.endsWith("-submit")) {
          return await modal(withheld ? "Withhold stock" : "Reopen stock", action + "-submit", "Product SKU", 64);
        }
        const inputs = (d.data.components || []).flatMap(component => component.components || [component.component]);
        const sku = String(inputs.find(input => input?.custom_id === "value")?.value || "").trim().toUpperCase();
        try {
          const { posted } = await store.change(state => setShopStockWithheld(state, sku, withheld));
          void publishStockAlerts();
          return await reply("SKU " + safe(sku) + (withheld
            ? " is withheld from the store." : " reopened · " + posted + " units posted."));
        } catch (error) {
          if (error instanceof ShopError) return await reply(error.message);
          throw error;
        }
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
          return await reply("SKU " + safe(sku) + " · " + result.posted + " of " + result.ready + " eligible units posted.");
        } catch (error) {
          if (error instanceof ShopError) return await reply(error.message);
          throw error;
        }
      }
      if (d.channel_id !== discord.channelId) return false;
      const view = action === "open" ? newView(userId) : views.get(userId);
      if (!view || (action !== "open" && view.id !== viewId)) {
        if (d.type === 3 && (d.message?.flags & 64)) {
          await respond(6);
          await deleteStoreView({ api: discord.api,
            responsePath: "/webhooks/" + discord.appId + "/" + d.token + "/messages/@original" });
          return;
        }
        return await reply("This store view expired. Open the store again.");
      }
      if (action === "search") return await modal("Search the store", "searched:" + view.id, "What are you looking for?", 80);
      if (action === "product") return await modal("Set cart quantity",
        "quantity:" + view.id + ":" + d.data.values[0], "Quantity (0 to remove)", 3);
      const value = String(d.data.components?.flatMap(component => component.components || [component.component])
        .find(component => component?.custom_id === "value")?.value || "");
      if (["quantity", "cart", "orders", "help"].includes(action)) {
        await respond(6);
        const back = button("Back to store", "back:" + view.id);
        const update = (content, ...components) => discord.api(
          "/webhooks/" + discord.appId + "/" + d.token + "/messages/@original",
          "PATCH", { content, embeds: [], components: [row(back, ...components)], allowed_mentions: allowedMentions });
        try {
          if (action === "help") return await update("Select a product and enter a quantity. Open Cart to check out. " +
            "Available stock closes at the displayed time. Paid orders appear in My orders and are confirmed by private Discord DM.");
          const account = await findAccount(userId);
          if (!account && action === "orders") return await update(
            "Sign in or create an account at checkout to view your orders.", link("Raffle Checkout", shopUrl + "?checkout="));
          const cartKey = account?.id ?? "discord:" + userId;
          if (action === "quantity") {
            if (!/^\d{1,3}$/.test(value)) throw new ShopError("Enter a quantity from 0 to 100.");
            await updateCart(cartKey, productId, Number(value));
          }
          if (action === "orders") {
            const orders = await getOrders(account.id);
            return await update(orders.slice(0, 10).map(order => "**" + order.id.slice(0, 8) + "** · " +
              order.status + " · " + money(order.totalCents)).join("\n") || "You have no shop orders.",
            link("View my orders", shopUrl + "#orders"));
          }
          const cart = await getCart(cartKey);
          const visibleLines = cart.lines.slice(0, 5);
          const summary = visibleLines.map(line =>
            line.quantity + "× " + safe(line.name.slice(0, 85)) + " · " +
              (line.quantity > line.available ? "unavailable" : money(line.unitCents * line.quantity)));
          return await update(summary.join("\n") + (cart.lines.length > visibleLines.length ? "\n+" + (cart.lines.length - visibleLines.length) + " more" : "") +
            (summary.length ? "\n**Total: " + money(cart.totalCents) + "**" : "Your cart is empty.") +
            (account ? "\nRaffle points: " + cart.points + " · Redeem at checkout." : ""),
            ...(cart.checkoutUrl ? [link("Open checkout", cart.checkoutUrl)] : []));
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
      if (action === "categories") view.categoryPage = (view.categoryPage + 1) % Math.max(1, Math.ceil(catalog.categories.length / 24));
      if (action === "searched" || action === "clear") {
        view.search = action === "searched" ? value.trim().slice(0, 80) : "";
        if (action === "clear") view.categoryId = null;
        view.page = 0;
      }
      const data = { ...discordShopCatalog(catalog, view), content: "" };
      if (action === "open") {
        const context = discord;
        await respond(4, { ...data, flags: 64 });
        rememberStoreView(view, context, d.token);
      } else await respond(7, data);
    } catch (error) {
      console.error("Raffle shop Discord interaction failed", error.name);
      if (!acknowledged) await reply("The store is temporarily unavailable.").catch(() => {});
    }
    return true;
  }
  async function publishCheckout(order) {
    if (!discord?.checkoutChannelId || !order.checkoutFeedPending || order.status !== "paid" ||
        checkoutAnnouncements.has(order.id)) return;
    checkoutAnnouncements.add(order.id);
    const context = discord;
    try {
      const account = await findAccount(order.discordUserId);
      const username = Array.from(String(account?.discordUsername || "").replace(/[^\p{L}\p{N}]/gu, ""));
      const prefix = safe(username.slice(0, Math.min(2, Math.max(0, username.length - 1))).join(""));
      const points = rafflePointsEarned(order);
      const components = [{ type: 10, content: "**" + prefix + "\\*\\*\\* checked out**\n**AWARDED " +
        points + (points === 1 ? " POINT!" : " POINTS!") + "**" }];
      for (let i = 0; i < order.lines.length; i += 8) {
        components.push({ type: 10, content: order.lines.slice(i, i + 8)
          .map(line => line.quantity + "× " + safe(line.name)).join("\n") });
      }
      const images = order.lines.filter(line => /^https:\/\//i.test(line.imageUrl || ""))
        .map(line => ({ media: { url: line.imageUrl }, description: line.name }));
      for (let i = 0; i < images.length; i += 10) components.push({ type: 12, items: images.slice(i, i + 10) });
      const sent = await context.api("/channels/" + context.checkoutChannelId + "/messages", "POST", {
        flags: 32768, components: [{ type: 17, accent_color: christmasActive() ? 0x18794e : 0x5865f2, components }],
        allowed_mentions: allowedMentions, nonce: order.id.replaceAll("-", "").slice(0, 24), enforce_nonce: true
      });
      if (!snowflake(sent?.id)) throw new Error("Discord did not confirm the raffle checkout post.");
      await store.change(state => {
        const current = state.orders.find(row => row.id === order.id);
        if (!current?.checkoutFeedPending) return;
        current.checkoutFeedPending = false;
        current.checkoutFeedMessageId = sent.id;
        return true;
      });
    } finally {
      checkoutAnnouncements.delete(order.id);
    }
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

  async function refreshTracking(order, state) {
    if (!discord || order.status !== "paid" || !snowflake(order.discordUserId)) return;
    const tracking = raffleTrackingForAccount(state, order.accountId)
      .filter(item => item.shopOrderId === order.id && item.status !== "pending_verification" && item.orderNumber);
    if (!tracking.length) return;
    // Status-only updates belong to the verified purchaser. Do not include
    // retailer order numbers, recipient addresses, or carrier tracking details.
    const groups = new Map();
    for (const item of tracking) {
      const label = safe(item.name) + " · " + item.status.replaceAll("_", " ");
      groups.set(label, (groups.get(label) || 0) + 1);
    }
    const lines = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([label, count]) => "• " + count + "× " + label);
    const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
    if (order.raffleTrackingFingerprint === digest) return;
    const account = await findAccount(order.discordUserId);
    if (!account || String(account.id) !== order.accountId) return;
    const dm = await discord.api("/users/@me/channels", "POST", { recipient_id: order.discordUserId });
    const chunks = [];
    for (const line of lines) {
      if (!chunks.length || chunks[chunks.length - 1].length + line.length + 1 > 1700) chunks.push(line);
      else chunks[chunks.length - 1] += "\n" + line;
    }
    for (const [index, description] of chunks.entries()) {
      const nonce = createHash("sha256").update(order.id + ":" + digest + ":" + index).digest("hex").slice(0, 24);
      await discord.api("/channels/" + dm.id + "/messages", "POST", {
        content: "**Raffle shipping update** · " + order.id.slice(0, 8) + "\n" + description,
        allowed_mentions: allowedMentions, nonce, enforce_nonce: true
      });
    }
    await store.change(latest => {
      const current = latest.orders.find(item => item.id === order.id && item.status === "paid");
      if (!current) return;
      current.raffleTrackingFingerprint = digest;
      return true;
    });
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
          content: "Raffle Shop fulfillment · " + order.id.slice(0, 8) + "\n```\n" + phrase.pair + "\n```" +
            (phrase.productUrl ? "\nView item: <" + phrase.productUrl + ">" : ""),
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
        content: prefix + summary.join("\n") + "\n**Paid: " + money(order.totalCents) + "**\n**AWARDED " +
          rafflePointsEarned(order) + (rafflePointsEarned(order) === 1 ? " POINT!**" : " POINTS!**") +
          "\n\n**Important – Multiple Raffle Purchases**\nWhen purchasing multiple raffles for the same product, a maximum of 3 orders may be shipped to the same address, and the same payment card may be used for a maximum of 3 orders. Exceeding either limit may result in order cancellations.",
        components: [row({ type: 2, style: 5, label: "View order & tracking", url: shopUrl + "?checkout=&order=" + order.id + "#orders" })],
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
  return { provision, provisionControls, handle, fulfill, assignVerifiedRole, notifyOwnerPaid, publishCheckout, refreshTracking, notifyRemovedStock, configureStockAlerts, publishStockAlerts, status };
}
