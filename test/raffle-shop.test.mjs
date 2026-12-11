import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { registerRaffleShop } from "../raffle-shop.js";
import { createShopDiscord } from "../raffle-shop-discord.js";
import { nextDayEasternExpiration } from "../raffle-shop-expiration.js";
import { readAllocationManifest } from "../raffle-shop-imap.js";
import { createShopStore, importShopAllocation, shopCatalog, rafflePointBalance, stripeRaffleItems } from "../raffle-shop-store.js";
import { createPhraseCodec, importEmailPhrases } from "../raffle-shop-fulfillment.js";

const linkedAt = "2026-10-01T00:00:00.000Z";
const accounts = [
  { id: "buyer", discordUserId: "111111111111111111", discordLinkedAt: linkedAt, email: "buyer@example.test" },
  { id: "other", discordUserId: "222222222222222222", discordLinkedAt: linkedAt, email: "other@example.test" },
  { id: "forged-link", discordUserId: "333333333333333333", email: "unverified@example.test" }
];

test("next-day expiration observes Eastern daylight saving transitions", () => {
  assert.equal(nextDayEasternExpiration("2026-03-07T23:00:00Z"), "2026-03-08T15:00:00.000Z");
  assert.equal(nextDayEasternExpiration("2026-10-31T23:00:00Z"), "2026-11-01T16:00:00.000Z");
  assert.equal(nextDayEasternExpiration("2026-12-07T03:00:00Z"), "2026-12-07T16:00:00.000Z");
});

test("IMAP accepts signed manifests, rejects tampering and deduplicates receipts", () => {
  const key = "test signing key long enough to use safely";
  const json = JSON.stringify({ id: "allocation-1", sku: "TARGET-001", quantity: 2 });
  const signature = createHmac("sha256", key).update(json).digest("hex");
  const body = signature + "\n" + json;
  assert.equal(readAllocationManifest(body.replace('"quantity":2', '"quantity":3'), key), null);
  const receipt = readAllocationManifest(body, key);
  const state = { allocations: [], products: [{ id: "product", sku: "TARGET-001", active: true,
    categoryId: "cards", priceCents: 800 }], categories: [{ id: "cards", active: true }], discounts: [] };
  const now = Date.parse("2026-12-06T05:00:00Z");
  const input = { ...receipt, source: "imap", receivedAt: now - 1000 };
  assert.equal(importShopAllocation(state, input, now).added, 2);
  assert.equal(importShopAllocation(state, input, now), undefined);
  assert.equal(shopCatalog(state, now).products[0].available, 2);
  assert.equal(shopCatalog(state, Date.parse("2026-12-06T16:00:00Z")).products.length, 0);
});

async function setup(t, { sendAdminPush, sendReceiptEmail, customers = accounts } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "raffle-shop-test-"));
  const app = express();
  app.use(express.json());
  let createCalls = 0;
  let failCreate = false;
  const sessions = new Map();
  const options = [];
  const stripe = { checkout: { sessions: {
    async create(input, option) {
      createCalls++;
      options.push(option);
      if (failCreate) throw new Error("simulated timeout before retry");
      const id = "cs_test_" + input.metadata.shop_order_id;
      if (!sessions.has(id)) sessions.set(id, { ...input, id, status: "open", payment_status: "unpaid",
        amount_total: input.line_items.reduce((sum, line) => sum + line.quantity * line.price_data.unit_amount, 0),
        currency: "usd", url: "https://checkout.stripe.com/c/pay/" + id });
      return { ...sessions.get(id) };
    },
    async retrieve(id) { return { ...sessions.get(id) }; },
    async expire(id) {
      const session = sessions.get(id);
      if (session.status !== "open") throw new Error("already complete");
      Object.assign(session, { status: "expired", url: null });
      return { ...session };
    }
  } } };
  const service = registerRaffleShop({ app, stripe, dataDir, baseUrl: "https://slabsngrabsaco.example",
    getAccounts: async () => customers, sendAdminPush, sendReceiptEmail, phraseCodec: createPhraseCodec("test-only-raffle-key"), runTimers: false,
    requireCustomer(req, res, next) {
      req.customerAccount = customers.find(account => account.id === req.get("x-test-account"));
      if (!req.customerAccount) return res.sendStatus(401);
      next();
    },
    requireAdmin(req, res, next) {
      if (req.get("x-test-account") !== "admin") return res.sendStatus(401);
      next();
    }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  async function http(route, { method = "GET", account = "", body } = {}) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/" + route, {
      method, headers: { "x-test-account": account, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  }
  const admin = (route = "", method = "GET", body) =>
    http("admin/raffle-shop" + route, { method, body, account: "admin" });
  const customer = (account, route = "", method = "GET", body) =>
    http("account/raffle-shop" + route, { method, body, account });
  const category = (await admin("/catalog/categories", "POST", { name: "Pokémon", active: true })).data;
  const product = (await admin("/catalog/products", "POST", { name: "Elite Trainer Box", active: true, sku: "94888888",
    productUrl: "https://www.target.com/p/-/A-94888888?campaign=hidden",
    categoryId: category.id, priceCents: 500, retailer: "Target",
    shipping: "Pre-order: ships once received", imageUrl: "https://example.test/product.png" })).data;
  assert.equal((await admin("/inventory", "POST", { sku: product.sku, quantity: 1 })).status, 200);
  return { store: createShopStore(dataDir), service, http, admin, customer, category, product, sessions, options,
    createCalls: () => createCalls, setCreateFailure: value => { failCreate = value; } };
}

test("catalog, private carts, Stripe reservations and paid Discord fulfillment", async t => {
  const { service, http, admin, customer, product, category, sessions, createCalls } = await setup(t);
  const discount = await admin("/catalog/discounts", "POST", {
    name: "40% off", active: true, scope: "category", targetId: category.id, kind: "percent", basisPoints: 4000
  });
  assert.equal(discount.status, 200);
  assert.equal((await http("admin/raffle-shop")).status, 401);
  assert.equal((await customer("forged-link")).status, 403);
  const calls = [];
  const guildId = "555555555555555555", channelId = "666666666666666666", appId = "777777777777777777";
  await service.discord.provision({ guildId, appId, channels: [{ id: channelId, type: 0, name: "raffle-shop" }],
    async api(route, method, payload) {
      calls.push({ route, method, payload });
      return { id: route === "/users/@me/channels" ? "private-dm" : "message-id" };
    }
  });
  assert.equal((await http("raffle-shop/catalog")).data.discordUrl, "https://discord.com/channels/" + guildId + "/" + channelId);
  const click = (action, user, extra) => service.discord.handle({ guild_id: guildId, channel_id: channelId,
    id: "test", token: "interaction", member: { user: { id: user } },
    data: { custom_id: "raffleshop:" + action, ...extra } });

  await click("open", accounts[0].discordUserId);
  const catalog = calls.at(-1).payload.data;
  assert.equal(catalog.flags, 64);
  assert.equal(catalog.embeds.length, 2);
  assert.match(catalog.embeds[1].fields[0].value, /\$3\.00 each ~~\$5\.00~~/);
  assert.equal(catalog.embeds[1].thumbnail.url, "https://example.test/product.png");
  assert.equal(catalog.embeds[1].url, "https://www.target.com/p/-/A-94888888");
  assert.equal((await http("raffle-shop/catalog")).data.products[0].productUrl, catalog.embeds[1].url);
  const viewId = catalog.components[0].components[0].custom_id.split(":").at(-1);
  await click("search:" + viewId, accounts[0].discordUserId);
  assert.equal(calls.at(-1).payload.type, 9);
  await click("orders:" + viewId, accounts[1].discordUserId);
  assert.match(calls.at(-1).payload.data.content, /expired/);

  await click("quantity:" + viewId + ":" + product.id, accounts[0].discordUserId, {
    components: [{ components: [{ custom_id: "value", value: "1" }] }]
  });
  assert.equal((await customer("buyer")).data.cart.totalCents, 300);
  assert.equal((await customer("other", "/cart", "PUT", { productId: product.id, quantity: 1 })).status, 200);
  const pay = (account, price = 300) => customer(account, "/checkout", "POST", { requestId: account + "-request", totalCents: price });
  assert.equal((await pay("buyer", 500)).status, 409);
  const contenders = await Promise.all([pay("buyer"), pay("other")]);
  assert.deepEqual(contenders.map(x => x.status).sort(), [200, 409]);
  const winnerIndex = contenders.findIndex(x => x.status === 200);
  const winner = accounts[winnerIndex], loser = accounts[1 - winnerIndex];
  const order = contenders[winnerIndex].data;
  assert.equal((await pay(winner.id)).data.id, order.id);
  assert.equal(createCalls(), 1);
  assert.equal((await http("raffle-shop/catalog")).data.products.length, 0);
  assert.equal((await customer(loser.id, "/orders/" + order.id + "/reconcile", "POST", { cancel: true })).status, 404);
  const stripeSession = [...sessions.values()][0];
  assert.deepEqual(stripeSession.shipping_address_collection.allowed_countries, ["US"]);
  assert.equal(stripeSession.mode, "payment");
  const paid = { ...stripeSession, status: "complete", payment_status: "paid", url: null };
  const event = session => ({ type: "checkout.session.completed", data: { object: session } });
  await assert.rejects(() => service.onStripeEvent(event({ ...paid, amount_total: 299 })), /mismatch/);
  await service.onStripeEvent(event(paid));
  await service.onStripeEvent(event(paid));
  await service.sweep();
  assert.equal((await customer(winner.id)).data.orders[0].status, "paid");
  assert.deepEqual((await customer(loser.id)).data.orders, []);
  assert.equal((await customer(winner.id)).data.cart.lines.length, 0);
  assert.equal((await admin()).data.allocations[0].status, "sold");
  const dms = calls.filter(x => x.route === "/channels/private-dm/messages");
  assert.equal(dms.length, 1);
  assert.equal(calls.find(x => x.route === "/users/@me/channels").payload.recipient_id, winner.discordUserId);
  assert.doesNotMatch(dms[0].payload.content, /@example\.test/);
  assert.equal((await admin("/catalog/discounts/" + discount.data.id, "DELETE")).status, 200);
});

test("failed Stripe creation can be retried and canceled without losing inventory", async t => {
  const { admin, customer, product, options, setCreateFailure } = await setup(t);
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 1 });
  setCreateFailure(true);
  assert.equal((await customer("buyer", "/checkout", "POST", { requestId: "retry", totalCents: 500 })).status, 502);
  const order = (await customer("buyer")).data.orders[0];
  assert.equal(order.status, "creating");
  const allocation = (await admin()).data.allocations[0];
  assert.equal((await admin("/inventory/" + allocation.id, "PATCH", { status: "removed" })).status, 409);
  setCreateFailure(false);
  const opened = await customer("buyer", "/orders/" + order.id + "/reconcile", "POST", { retry: true });
  assert.equal(opened.data.status, "reserved");
  assert.equal(options[0].idempotencyKey, options[1].idempotencyKey);
  const canceled = await customer("buyer", "/orders/" + order.id + "/reconcile", "POST", { cancel: true });
  assert.equal(canceled.data.status, "expired");
  assert.equal((await admin()).data.allocations[0].status, "available");
  assert.equal((await admin("/inventory/" + allocation.id, "PATCH", { status: "removed" })).status, 200);
  assert.equal((await admin("/inventory/" + allocation.id, "PATCH", { status: "available" })).status, 200);
});

test("checkout keeps Heavy Hitters and UPC purchases tied to their own win emails", async t => {
  const { store, admin, customer, service, sessions, category, product: upc } = await setup(t);
  const heavy = (await admin("/catalog/products", "POST", { name: "Unova Heavy Hitters", active: true, sku: "1013645543",
    categoryId: category.id, priceCents: 500, retailer: "Target", shipping: "Pre-order" })).data;
  const receivedAt = Date.now() - 1000;
  await store.change(state => {
    state.allocations[0].status = "removed";
    state.wins = [
      { id: "upc-win", selectionNotice: true, retailer: "Target", sku: upc.sku, productIds: [upc.id], receivedAt,
        expiresAt: nextDayEasternExpiration(receivedAt), recipientEmail: "upc-inbox@example.test" },
      { id: "heavy-win", selectionNotice: true, retailer: "Target", sku: heavy.sku, productIds: [heavy.id], receivedAt,
        expiresAt: nextDayEasternExpiration(receivedAt), recipientEmail: "heavy-inbox@example.test" }
    ];
    return true;
  });
  const approve = (win, productId) => admin("/wins/" + win + "/review", "POST",
    { productId, quantity: 1, authorized: true });
  assert.equal((await approve("upc-win", heavy.id)).status, 409);
  assert.equal((await approve("heavy-win", upc.id)).status, 409);
  assert.equal((await approve("upc-win", upc.id)).status, 200);
  assert.equal((await approve("heavy-win", heavy.id)).status, 200);
  assert.equal((await admin()).data.allocations.find(unit => unit.sourceId === "heavy-win").status, "awaiting-phrase");
  const fulfill = (win, fulfillmentPhrase) => admin("/wins/" + win + "/fulfillment", "PUT", { fulfillmentPhrase });
  const codec = createPhraseCodec("test-only-raffle-key");
  const bulk = "upc-inbox@example.test:demo UPC phrase\nheavy-inbox@example.test:demo Heavy Hitters phrase\n" +
    "HEAVY-INBOX@example.test:demo Heavy Hitters phrase\nfuture-inbox@example.test:future win phrase";
  const imported = await store.change(state => importEmailPhrases(state, bulk, codec));
  assert.deepEqual(imported, { added: 3, unchanged: 0, conflicts: 0, matchingWins: 2 });
  const repeated = await store.change(state => importEmailPhrases(state, bulk, codec));
  assert.equal(repeated.unchanged, 3);
  const changed = await store.change(state => importEmailPhrases(state, "heavy-inbox@example.test:wrong replacement phrase", codec));
  assert.equal(changed.conflicts, 1);
  assert.doesNotMatch(JSON.stringify(await store.read()), /demo (?:UPC|Heavy Hitters) phrase/);
  assert.doesNotMatch(JSON.stringify((await admin()).data), /demo (?:UPC|Heavy Hitters) phrase|fulfillmentPhrase/);
  const deliveries = [];
  await service.discord.provision({
    guildId: "444444444444444444", appId: "555555555555555555",
    channels: [{ id: "666666666666666666", type: 0, name: "raffle-shop" }],
    async api(route, method, body) {
      if (route === "/users/@me/channels") {
        assert.equal(body.recipient_id, accounts[0].discordUserId);
        return { id: "private-buyer-dm" };
      }
      if (route === "/channels/private-buyer-dm/messages" && method === "POST") deliveries.push(body.content);
      return { id: "777777777777777777" };
    }
  });

  await store.change(state => {
    importShopAllocation(state, { source: "linked-imap", sourceId: "legacy-bad-match", sku: heavy.sku, receivedAt, quantity: 1 });
    state.wins.push({ id: "legacy-bad-match", sku: upc.sku, retailer: "Target", receivedAt,
      review: { status: "stocked", productId: heavy.id } });
    return true;
  });
  assert.equal((await admin()).data.allocations.find(unit => unit.sourceId === "legacy-bad-match").status, "review");
  await customer("buyer", "/cart", "PUT", { productId: heavy.id, quantity: 1 });
  const purchase = await customer("buyer", "/checkout", "POST", { requestId: "purchase-heavy", totalCents: 500 });
  assert.equal(purchase.status, 200);
  assert.deepEqual(deliveries, []);
  assert.equal((await fulfill("heavy-win", "cannot edit after reservation")).status, 409);
  const session = [...sessions.values()][0];
  const event = { type: "checkout.session.completed", data: { object: {
    ...session, status: "complete", payment_status: "paid", url: null
  } } };
  await service.onStripeEvent(event);
  for (let attempts = 0; attempts < 30 && !(await store.read()).orders[0].discordDeliveredAt; attempts++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await service.onStripeEvent(event);
  assert.equal(deliveries.filter(text => text.includes("heavy-inbox@example.test:demo Heavy Hitters phrase")).length, 1);
  assert.match(deliveries.find(text => text.includes("heavy-inbox@example.test:demo Heavy Hitters phrase")),
    /phrase\n```\nView item: <https:\/\/www\.target\.com\/p\/-\/A-1013645543>/);
  assert.doesNotMatch(deliveries.join("\n"), /upc-inbox|demo UPC phrase|A-94888888/);
  const snapshot = (await admin()).data;
  assert.equal(snapshot.orders[0].emailSources[0].sources[0].recipientEmail, "heavy-inbox@example.test");
  assert.equal(snapshot.orders[0].emailSources[0].sku, heavy.sku);
  assert.equal(snapshot.allocations.find(unit => unit.sourceId === "upc-win").status, "available");
  assert.doesNotMatch(JSON.stringify((await customer("buyer")).data.orders), /inbox@example/);
});

test("posted quantities cap purchases and notify only the owner of each removed win email", async t => {
  const { store, admin, customer, service, http, product } = await setup(t);
  const ownerId = "888888888888888888";
  const receivedAt = Date.now() - 1000;
  await store.change(state => {
    state.allocations[0].status = "removed";
    state.wins = Array.from({ length: 10 }, (_, index) => {
      const win = { id: "draw-" + index, sku: product.sku, selectionNotice: true, recipientEmail: "win" + index + "@example.test",
        review: { status: "stocked", productId: product.id }, receivedAt, expiresAt: nextDayEasternExpiration(receivedAt) };
      importShopAllocation(state, { source: "linked-imap", sourceId: win.id, sku: product.sku, receivedAt, quantity: 1 });
      return win;
    });
    importEmailPhrases(state, state.wins.map(win => win.recipientEmail + ":sample phrase").join("\n"),
      createPhraseCodec("test-only-raffle-key"));
    return true;
  });
  const messages = [];
  const callbacks = [];
  const recipients = [];
  const guildId = "444444444444444444", appId = "555555555555555555", channel = "666666666666666666";
  const controls = "777777777777777777", adminCategory = { id: "999999999999999999" };
  let created;
  const panels = new Map();
  const api = async (route, method, body) => {
    if (route === "/guilds/" + guildId + "/channels" && method === "POST") {
      created = { id: controls, ...body };
      return created;
    }
    if (route === "/channels/" + controls && !method) return created;
    if (route.startsWith("/interactions/")) callbacks.push(body);
    if (route === "/users/@me/channels") {
      recipients.push(body.recipient_id);
      return { id: "owner-dm" };
    }
    if (route === "/channels/owner-dm/messages") messages.push(body.content);
    if (route === "/channels/" + channel + "/messages" || route === "/channels/" + controls + "/messages") {
      panels.set(route, body);
    }
    return { id: "777777777777777778" };
  };
  const channels = [{ id: channel, type: 0, name: "raffle-shop" }];
  await service.discord.provision({ ownerId, guildId, appId, channels, api });
  await service.discord.provisionControls({ ownerId, guildId, appId, channels, api, adminCategory });
  assert.equal(created.parent_id, adminCategory.id);
  assert.ok(created.permission_overwrites.some(row => row.id === guildId && row.deny === "1024"));
  assert.doesNotMatch(JSON.stringify(panels.get("/channels/" + channel + "/messages")), /Set shop quantity/);
  assert.match(JSON.stringify(panels.get("/channels/" + controls + "/messages")), /Set shop quantity/);
  const action = (user, quantity, channelId = controls) => service.discord.handle({ guild_id: guildId, channel_id: channelId,
    member: { user: { id: user } }, id: "test", token: "token", data: {
      custom_id: "raffleshop:owner-quantity-submit", components: [
        { components: [{ custom_id: "sku", value: product.sku }] },
        { components: [{ custom_id: "quantity", value: quantity }] }
      ]
    } });
  await action(accounts[0].discordUserId, "3");
  assert.match(callbacks.at(-1).data.content, /Only the Discord server owner/);
  assert.equal((await http("raffle-shop/catalog")).data.products[0].available, 10);
  await action(ownerId, "3", channel);
  assert.match(callbacks.at(-1).data.content, /private raffle controls/);
  await action(ownerId, "3");
  assert.match(callbacks.at(-1).data.content, /3 of 10/);
  for (let i = 0; i < 30 && (await store.read()).removalNotices?.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(recipients, [ownerId]);
  const sentEmails = messages.join("\n").match(/win\d+@example\.test/g);
  assert.equal(new Set(sentEmails).size, 7);
  assert.equal(sentEmails.length, 7);
  assert.doesNotMatch(messages.join("\n"), /sample phrase/);
  assert.equal((await http("raffle-shop/catalog")).data.products[0].available, 3);
  assert.equal((await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 4 })).status, 409);
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 1 });
  const reservation = await customer("buyer", "/checkout", "POST", { requestId: "capped-one", totalCents: 500 });
  assert.equal(reservation.status, 200);
  assert.equal((await http("raffle-shop/catalog")).data.products[0].available, 2);
  const visibility = (user, action) => service.discord.handle({
    guild_id: guildId, channel_id: controls, member: { user: { id: user } }, id: "test", token: "token",
    data: { custom_id: "raffleshop:owner-" + action + "-submit",
      components: [{ components: [{ custom_id: "value", value: product.sku }] }] }
  });
  await visibility(accounts[0].discordUserId, "withhold");
  assert.match(callbacks.at(-1).data.content, /Only the Discord server owner/);
  await visibility(ownerId, "withhold");
  assert.deepEqual((await http("raffle-shop/catalog")).data.products, []);
  assert.deepEqual(shopCatalog(await store.read(), Date.now(), { includeSoldOut: true }).products, []);
  await admin("/inventory", "POST", { sku: product.sku, quantity: 1 });
  assert.deepEqual((await http("raffle-shop/catalog")).data.products, []);
  assert.equal((await customer("other", "/cart", "PUT", { productId: product.id, quantity: 1 })).status, 409);
  await visibility(ownerId, "reopen");
  assert.match(callbacks.at(-1).data.content, /2 units posted/);
  assert.equal((await http("raffle-shop/catalog")).data.products[0].available, 2);
  assert.equal((await customer("buyer", "/orders/" + reservation.data.id + "/reconcile", "POST", { cancel: true })).status, 200);
  assert.equal((await http("raffle-shop/catalog")).data.products[0].available, 3);
  assert.equal((await admin("/inventory/" + product.id + "/listing-quantity", "PUT", { quantity: null })).data.posted, 11);
  await admin("/inventory/" + (await store.read()).allocations.find(unit => unit.sourceId === "draw-0").id, "PATCH", { status: "removed" });
  for (let i = 0; i < 30 && (await store.read()).removalNotices?.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(messages.at(-1), /win0@example\.test/);
});

test("confirmed purchases alert Admin push and the server owner once without sharing fulfillment details", async t => {
  const pushes = [];
  const ownerId = "888888888888888888";
  const { customer, service, admin, sessions, product } = await setup(t, {
    async sendAdminPush(_dir, category, title, body, url, eventKey) {
      pushes.push({ category, title, body, url, eventKey });
      return true;
    }
  });
  const notifications = [];
  const assignedRoles = [];
  const roleId = "999999999999999999";
  await service.discord.provision({
    ownerId, guildId: "444444444444444444", appId: "555555555555555555",
    channels: [{ type: 0, name: "raffle-shop", id: "666666666666666666" }],
    async api(route, method, body) {
      if (route === "/guilds/444444444444444444/roles") {
        if (!method) return [];
        assert.equal(method, "POST");
        assert.equal(body.name, "Raffle Club");
        assert.equal(body.permissions, "0");
        return { id: roleId, ...body };
      }
      if (route.includes("/members/") && method === "PUT") assignedRoles.push(route);
      if (route === "/users/@me/channels") return { id: body.recipient_id === ownerId ? "owner-dm" : "buyer-dm" };
      if (route === "/channels/owner-dm/messages" && method === "POST") notifications.push(body);
      return { id: "777777777777777777" };
    }
  });
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 1 });
  const created = await customer("buyer", "/checkout", "POST", { requestId: "notify-owner", totalCents: product.priceCents });
  assert.equal(created.status, 200);
  assert.equal(pushes.length, 0);
  assert.equal(notifications.length, 0);
  assert.deepEqual(assignedRoles, []);
  const session = [...sessions.values()][0];
  const event = { type: "checkout.session.completed", data: { object: {
    ...session, status: "complete", payment_status: "paid", url: null
  } } };
  await Promise.all([service.onStripeEvent(event), service.onStripeEvent(event)]);
  for (let i = 0; i < 30 && (!pushes.length || !notifications.length || !assignedRoles.length); i++) await new Promise(resolve => setTimeout(resolve, 5));
  await service.sweep();
  assert.equal(pushes.length, 1);
  assert.equal(notifications.length, 1);
  assert.deepEqual(assignedRoles, ["/guilds/444444444444444444/members/" + accounts[0].discordUserId + "/roles/" + roleId]);
  assert.equal(pushes[0].category, "newOrders");
  assert.equal(pushes[0].url, "/raffle-shop-admin.html#orders");
  assert.match(notifications[0].content, /New Raffle Shop purchase/);
  assert.match(notifications[0].content, /\$5\.00.*Elite Trainer Box/);
  assert.doesNotMatch(JSON.stringify([pushes, notifications]), /buyer@example\.test/);
  assert.equal((await admin()).data.orders[0].status, "paid");
});

test("Discord opens one private catalog per user and searches update it in place", async () => {
  const state = { categories: [], products: [], allocations: [], discounts: [] };
  const shop = createShopDiscord({ store: { read: async () => state, change: async edit => edit(state) },
    baseUrl: "https://shop.example.test" });
  const guildId = "111111111111111111";
  const appId = "222222222222222222";
  const channelId = "333333333333333333";
  const userId = "444444444444444444";
  const otherId = "555555555555555555";
  const calls = [];
  const api = async (path, method, body) => {
    calls.push({ path, method, body });
    if (path.endsWith("/roles")) return [{ id: "666666666666666666", name: "Raffle Club", permissions: "0" }];
    return { id: "777777777777777777" };
  };
  await shop.provision({ guildId, appId, api, channels: [{ id: channelId, name: "raffle-shop", type: 0 }] });
  const send = (token, customId, user = userId, options = {}) => shop.handle({
    id: "888888888888888888", token, type: 3, channel_id: channelId, guild_id: guildId,
    member: { user: { id: user } }, data: { custom_id: customId }, ...options
  });
  await send("first", "raffleshop:open");
  await send("other", "raffleshop:open", otherId);
  await send("current", "raffleshop:open");
  const deleted = calls.filter(call => call.method === "DELETE");
  assert.deepEqual(deleted.map(call => call.path), ["/webhooks/" + appId + "/first/messages/@original"]);
  const current = calls.find(call => call.path.endsWith("/current/callback"));
  const search = current.body.data.components.flatMap(group => group.components)
    .find(component => component.custom_id.startsWith("raffleshop:search:"));
  const id = search.custom_id.split(":").at(-1);
  await send("search", "raffleshop:searched:" + id, userId, { type: 5, data: {
    custom_id: "raffleshop:searched:" + id,
    components: [{ components: [{ custom_id: "value", value: "One Piece" }] }]
  } });
  const searched = calls.find(call => call.path.endsWith("/search/callback"));
  assert.equal(searched.body.type, 7);
  assert.match(searched.body.data.embeds[0].description, /One Piece/);
});

test("Discord edits the cart in place and its checkout link purchases only the saved selection", async t => {
  const { service, customer, product, sessions } = await setup(t);
  const calls = [];
  const guildId = "111111111111111111", channelId = "222222222222222222", appId = "333333333333333333";
  await service.discord.provision({
    guildId, appId, channels: [{ id: channelId, type: 0, name: "raffle-shop" }],
    async api(route, method, body) {
      calls.push({ route, method, body });
      if (route.endsWith("/roles")) return [{ id: "666666666666666666", name: "Raffle Club", permissions: "0" }];
      return { id: "777777777777777777" };
    }
  });
  const click = (action, extra) => service.discord.handle({
    guild_id: guildId, channel_id: channelId, id: "test", token: "interaction",
    member: { user: { id: accounts[0].discordUserId } }, data: { custom_id: "raffleshop:" + action, ...extra }
  });
  await click("open");
  const original = calls.find(call => call.route.endsWith("/callback")).body.data;
  const viewId = original.components[0].components[0].custom_id.split(":").at(-1);
  await click("quantity:" + viewId + ":" + product.id, {
    components: [{ components: [{ custom_id: "value", value: "1" }] }]
  });
  assert.equal(calls.at(-2).body.type, 6);
  const cart = calls.at(-1);
  assert.equal(cart.method, "PATCH");
  assert.deepEqual(cart.body.embeds, []);
  const link = cart.body.components[0].components.find(component => component.url);
  const checkoutId = new URL(link.url).searchParams.get("checkout");
  assert.ok(checkoutId);
  assert.equal((await customer("other", "?checkout=" + checkoutId)).status, 404);
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 0 });
  const snapshot = await customer("buyer", "?checkout=" + checkoutId);
  assert.deepEqual(snapshot.data.cart.lines.map(line => [line.productId, line.quantity]), [[product.id, 1]]);
  const purchase = await customer("buyer", "/checkout", "POST", { checkout: checkoutId, totalCents: 500 });
  assert.equal(purchase.status, 200);
  const [session] = sessions.values();
  assert.deepEqual(session.line_items.map(line => [line.price_data.product_data.name, line.quantity]), [[product.name, 1]]);
  assert.match(session.success_url, /\?checkout=&order=/);
});

test("a Discord shopper without an account can keep their cart through account creation", async t => {
  const customers = [...accounts];
  const { service, customer, product, sessions } = await setup(t, { customers });
  const guest = "999999999999999998";
  const guildId = "111111111111111111", channelId = "222222222222222222", appId = "333333333333333333";
  let latest;
  await service.discord.provision({
    guildId, appId, channels: [{ id: channelId, type: 0, name: "raffle-shop" }],
    async api(route, method, body) {
      if (route.endsWith("/roles")) return [{ id: "666666666666666666", name: "Raffle Club", permissions: "0" }];
      latest = body;
      return { id: "777777777777777777" };
    }
  });
  const click = (action, extra) => service.discord.handle({
    guild_id: guildId, channel_id: channelId, id: "test", token: "interaction",
    member: { user: { id: guest } }, data: { custom_id: "raffleshop:" + action, ...extra }
  });
  await click("open");
  const viewId = latest.data.components[0].components[0].custom_id.split(":").at(-1);
  await click("quantity:" + viewId + ":" + product.id, {
    components: [{ components: [{ custom_id: "value", value: "1" }] }]
  });
  const url = latest.components[0].components.find(component => component.url).url;
  const checkout = new URL(url).searchParams.get("checkout");
  assert.equal(await service.matchesCheckoutSignup(checkout, guest), true);
  assert.equal(await service.matchesCheckoutSignup(checkout, accounts[0].discordUserId), false);
  assert.equal((await customer("buyer", "?checkout=" + checkout)).status, 404);
  customers.push({ id: "registered-at-checkout", discordUserId: guest, discordLinkedAt: linkedAt,
    email: "new-shopper@example.test" });
  const cart = await customer("registered-at-checkout", "?checkout=" + checkout);
  assert.deepEqual(cart.data.cart.lines.map(line => [line.productId, line.quantity]), [[product.id, 1]]);
  const paid = await customer("registered-at-checkout", "/checkout", "POST", { checkout, totalCents: 500 });
  assert.equal(paid.status, 200);
  assert.equal([...sessions.values()][0].line_items[0].quantity, 1);
});

test("checkout holds redeemed points, releases them on cancel and awards one per paid raffle item", async t => {
  const { store, service, admin, customer, product, sessions } = await setup(t);
  await store.change(state => state.orders.push({
    id: "prior-paid", accountId: "buyer", status: "paid", lines: [{ quantity: 26 }],
    createdAt: Date.now() - 60000
  }));
  await admin("/inventory", "POST", { sku: product.sku, quantity: 2 });
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 3 });
  const start = (id, points, totalCents) => customer("buyer", "/checkout", "POST", { requestId: id, points, totalCents });
  assert.equal((await start("not-enough", 50, 750)).status, 409);
  const held = await start("temporary", 25, 1125);
  assert.equal(held.status, 200);
  assert.equal((await customer("buyer")).data.cart.points, 1);
  await customer("buyer", "/orders/" + held.data.id + "/reconcile", "POST", { cancel: true });
  assert.equal((await customer("buyer")).data.cart.points, 26);
  const paid = await start("use-ten", 10, 1350);
  assert.equal(paid.status, 200);
  const session = sessions.get("cs_test_" + paid.data.id);
  const event = { type: "checkout.session.completed", data: { object: { ...session, status: "complete", payment_status: "paid" } } };
  await service.onStripeEvent(event);
  await service.onStripeEvent(event);
  assert.equal(rafflePointBalance(await store.read(), "buyer"), 19);
  assert.equal((await customer("buyer")).data.orders[0].pointsEarned, 3);
  assert.equal(stripeRaffleItems({ pointsRedeemed: 25, lines: [
    { quantity: 3, unitCents: 501, name: "A" }, { quantity: 2, unitCents: 499, name: "B" }
  ] }).reduce((sum, line) => sum + line.quantity * line.price_data.unit_amount, 0), 1876);
});

test("a paid checkout posts one masked Discord card with each distinct product image", async () => {
  const account = { id: "buyer", discordUsername: "CardCollector" };
  const lines = Array.from({ length: 4 }, (_, index) => ({
    quantity: 1, name: "Box " + index, imageUrl: "https://example.test/image-" + index + ".png"
  }));
  const order = { id: "one-paid-order", discordUserId: "888888888888888888", status: "paid", checkoutFeedPending: true, lines };
  const state = { orders: [order], categories: [], products: [], allocations: [], discounts: [] };
  const shop = createShopDiscord({ store: { read: async () => state, change: async edit => edit(state) },
    baseUrl: "https://shop.example.test", findAccount: async () => account });
  const posts = [];
  const api = async (route, method, body) => {
    if (route.endsWith("/roles")) return [
      { id: "111111111111111111", name: "Raffle Club", permissions: "0" },
      { id: "222222222222222222", name: "Raffle Stock Alerts", permissions: "0" }
    ];
    if (method === "POST" && route.includes("/333333333333333333/")) posts.push(body);
    if ((method === "GET" || !method) && route.includes("/messages")) return [];
    return { id: "777777777777777777" };
  };
  await shop.provision({ api, guildId: "444444444444444444", appId: "555555555555555555",
    channels: [{ id: "666666666666666666", name: "raffle-shop", type: 0 }] });
  await shop.configureStockAlerts("999999999999999999", "123456789012345678", "333333333333333333");
  await shop.publishCheckout(order);
  await shop.publishCheckout(order);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].components[0].type, 17);
  assert.match(posts[0].components[0].components[0].content, /AWARDED 4 POINTS!/);
  assert.ok(!JSON.stringify(posts[0]).includes(account.discordUsername));
  assert.equal(posts[0].components[0].components.find(component => component.type === 12).items.length, 4);
});

test("a Discord checkout can remove a sold-out item without losing the remaining cart", async t => {
  const { store, admin, customer, product, category, sessions } = await setup(t);
  const second = (await admin("/catalog/products", "POST", { name: "Other box", sku: "1012850570",
    retailer: "Target", categoryId: category.id, priceCents: 500, shipping: "Pre-order", active: true })).data;
  await admin("/inventory", "POST", { sku: second.sku, quantity: 2 });
  const checkout = "saved-discord-cart";
  await store.change(state => {
    state.allocations.find(unit => unit.productId === product.id).status = "removed";
    const lines = [{ productId: product.id, quantity: 1 }, { productId: second.id, quantity: 2 }];
    state.carts = { buyer: lines };
    state.discordCheckouts = { buyer: { id: checkout, expiresAt: Date.now() + 60000, lines } };
    return true;
  });
  const before = (await customer("buyer", "?checkout=" + checkout)).data.cart;
  assert.equal(before.lines[0].available, 0);
  assert.equal((await customer("other", "/cart", "PUT", { checkout, productId: product.id, quantity: 0 })).status, 409);
  assert.equal((await customer("buyer", "/cart", "PUT", { checkout, productId: product.id, quantity: 0 })).status, 200);
  const reduced = await customer("buyer", "/cart", "PUT", { checkout, productId: second.id, quantity: 1 });
  assert.deepEqual(reduced.data.lines.map(line => [line.productId, line.quantity]), [[second.id, 1]]);
  assert.equal((await customer("buyer", "/checkout", "POST", { checkout, cartVersion: before.cartVersion, totalCents: 500 })).status, 409);
  assert.equal((await customer("buyer", "/checkout", "POST", { checkout, cartVersion: reduced.data.cartVersion, totalCents: 500 })).status, 200);
  assert.equal([...sessions.values()][0].line_items[0].quantity, 1);
});

test("Discord stock keeps sold-out stock totals until expiry while the shop excludes it", async t => {
  const { store, product } = await setup(t);
  await store.change(state => {
    state.allocations.find(unit => unit.productId === product.id).status = "sold";
    return true;
  });
  const state = await store.read();
  assert.deepEqual(shopCatalog(state).products, []);
  const [listing] = shopCatalog(state, Date.now(), { includeSoldOut: true }).products;
  assert.deepEqual([listing.available, listing.stockTotal], [0, 1]);
  assert.deepEqual(shopCatalog(state, Date.parse(listing.expiresAt), { includeSoldOut: true }).products, []);
});

test("paid raffle receipts are saved and emailed once, with access limited to the owner and Admin", async t => {
  const emails = [];
  const { store, admin, customer, product, service, sessions } = await setup(t, {
    sendReceiptEmail: async mail => { emails.push(mail); }
  });
  await customer("buyer", "/cart", "PUT", { productId: product.id, quantity: 1 });
  const created = await customer("buyer", "/checkout", "POST", { requestId: "receipt-test", totalCents: 500 });
  const session = [...sessions.values()][0];
  const event = { type: "checkout.session.completed", data: { object: {
    ...session, status: "complete", payment_status: "paid"
  } } };
  await service.onStripeEvent(event);
  await service.onStripeEvent(event);
  const path = "/orders/" + created.data.id + "/receipt";
  assert.equal((await customer("other", path)).status, 404);
  assert.equal((await customer("buyer", path)).status, 200);
  assert.equal((await admin(path)).status, 200);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, accounts[0].email);
  assert.match(emails[0].text, /Total paid: \$5\.00 USD/);
  assert.match((await store.read()).orders[0].receipt.text, /SKU 94888888/);
  assert.equal((await admin()).data.orderCount, 1);
});
