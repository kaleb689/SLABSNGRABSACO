import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import {
  createShopStore, shopCatalog, shopId, snowflake, saveShopSetting, importShopAllocation,
  reserveShopOrder, applyShopSession, emailAllocationMatches, winPhraseEnvelope, shopListingQuantities, setShopListingQuantity, removeShopAllocation, publicShopOrder, retailerCheckoutLimit, rafflePointBalance, rafflePointsEarned, raffleDiscountedTotal, stripeRaffleItems, pointTiers, ShopError, purchaseType
} from "./raffle-shop-store.js";
import { raffleReceipt } from "./raffle-order-receipts.js";
import { sendBackgroundAdminPush } from "./admin-push.js";
import { createShopDiscord } from "./raffle-shop-discord.js";
import { claimRaffleTracking, raffleTrackingForAccount } from "./raffle-item-tracking.js";
import { createShopMailbox } from "./raffle-shop-imap.js";
import { createLinkedWinScanner, approveRaffleWin, autoStockVerifiedWins } from "./raffle-shop-wins.js";
import { createPhraseCodec, importEmailPhrases, saveWinFulfillment } from "./raffle-shop-fulfillment.js";

const sessionEvents = new Set(["checkout.session.completed", "checkout.session.expired"]);
const discordCartKey = userId => "discord:" + userId;
const hasAccess = account => account?.id && account.id !== "demo" && !account.disabled;

export function registerRaffleShop({ app, stripe, requireCustomer, requireAdmin, dataDir, baseUrl, getAccounts,
  getWinSources = async () => [], sendReceiptEmail, phraseCodec = createPhraseCodec(), sendAdminPush = sendBackgroundAdminPush, runTimers = true }) {
  const store = createShopStore(dataDir);
  const mailbox = createShopMailbox(store);
  const winScanner = createLinkedWinScanner({ store, getSources: getWinSources });
  const work = new Map();
  const ownerAlertsInFlight = new Set();
  const receiptsInFlight = new Set();
  const findAccount = async userId => {
    const accounts = (await getAccounts()).filter(a => hasAccess(a) && a.discordLinkedAt && String(a.discordUserId) === String(userId));
    return accounts.length === 1 ? accounts[0] : null;
  };
  async function verifiedAccount(req) {
    const account = req.customerAccount;
    if (!hasAccess(account) || req.customerAdminPreview || !account.discordLinkedAt || !snowflake(account.discordUserId) ||
        String((await findAccount(account.discordUserId))?.id) !== String(account.id)) {
      throw new ShopError("Link your Discord account to an active website account to continue.", 403);
    }
    return account;
  }
  async function getOrders(accountId) {
    return (await store.read()).orders.filter(order => order.accountId === String(accountId))
      .reverse().map(publicShopOrder);
  }
  function savedCheckout(state, account, checkoutId) {
    const snapshots = state.discordCheckouts || {};
    return [snapshots[String(account.id)], snapshots[discordCartKey(account.discordUserId)]]
      .find(saved => saved?.id === checkoutId && saved.expiresAt > Date.now());
  }
  function cartQuote(state, accountId, checkoutId, discordUserId) {
    const catalog = shopCatalog(state);
    let selected = state.carts?.[String(accountId)] || [];
    if (checkoutId !== undefined) {
      const saved = savedCheckout(state, { id: accountId, discordUserId }, checkoutId);
      if (!saved) {
        throw new ShopError("This checkout link has expired. Open your cart again in Discord.", 404);
      }
      selected = state.orders.some(order => order.accountId === String(accountId) && order.requestId === checkoutId &&
        ["paid", "expired"].includes(order.status)) ? [] : saved.lines;
    }
    const lines = selected.map(line => {
      const product = catalog.products.find(row => row.id === line.productId);
      const name = product?.name || state.products.find(row => row.id === line.productId)?.name || "Unavailable product";
      return { ...line, name, unitCents: product?.unitCents ?? null, available: product?.available ?? 0, checkoutLimit: product?.checkoutLimit ?? null };
    });
    return { lines, totalCents: lines.reduce((total, line) => total + line.quantity * (line.unitCents ?? 0), 0),
      cartVersion: createHash("sha256").update(JSON.stringify(lines.map(({ productId, quantity }) => [productId, quantity]))).digest("hex"),
      points: rafflePointBalance(state, accountId), pointTiers };
  }
  async function updateCart(accountId, productId, quantity, checkoutId, discordUserId) {
    if (!shopId(productId) || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100) {
      throw new ShopError("Choose a valid product and quantity.");
    }
    return store.change(state => {
      const saved = checkoutId === undefined ? null : savedCheckout(state, { id: accountId, discordUserId }, checkoutId);
      if (checkoutId !== undefined && (!saved || state.orders.some(order =>
        order.accountId === String(accountId) && order.requestId === checkoutId))) {
        throw new ShopError("This checkout can no longer be edited. Open your cart again in Discord.", 409);
      }
      const guestKey = discordCartKey(discordUserId);
      const key = saved && state.discordCheckouts?.[guestKey] === saved ? guestKey : String(accountId);
      const current = state.carts?.[key] || [];
      const source = saved?.lines ?? current;
      const original = source.find(line => line.productId === productId);
      if (saved && !original) throw new ShopError("This product isn't in your checkout.", 404);
      const selected = source.filter(line => line.productId !== productId);
      if (quantity) {
        const product = shopCatalog(state).products.find(row => row.id === productId);
        if (!product || product.available < quantity) throw new ShopError("This quantity is no longer available.", 409);
        if (selected.length >= 20) throw new ShopError("Your cart can hold up to 20 products.");
        selected.push({ productId, quantity });
      }
      if (saved) {
        saved.lines = selected;
        if (current.find(line => line.productId === productId)?.quantity === original.quantity) {
          state.carts[key] = current.filter(line => line.productId !== productId)
            .concat(quantity ? [{ productId, quantity }] : []);
        }
      } else {
        state.carts = { ...state.carts, [key]: selected };
      }
      return cartQuote(state, accountId, checkoutId, discordUserId);
    });
  }
  const discord = createShopDiscord({ store, phraseCodec, baseUrl, findAccount, updateCart, getOrders,
    getCart: accountId => store.change(state => {
      const cart = cartQuote(state, accountId);
      if (!cart.lines.length) return cart;
      const key = String(accountId);
      state.discordCheckouts ||= {};
      const saved = state.discordCheckouts[key];
      const lines = cart.lines.map(({ productId, quantity }) => ({ productId, quantity }));
      const reusable = saved && saved.expiresAt > Date.now() && JSON.stringify(saved.lines) === JSON.stringify(lines) &&
        !state.orders.some(order => order.accountId === key && order.requestId === saved.id &&
          ["paid", "expired"].includes(order.status));
      const checkout = reusable ? saved : { id: randomUUID(), lines, expiresAt: Date.now() + 30 * 60000 };
      state.discordCheckouts[key] = checkout;
      return { ...cart, checkoutUrl: baseUrl + "/target-raffle-club.html?checkout=" + checkout.id };
    }) });

  function serializeOrder(id, job) {
    const prior = work.get(id) || Promise.resolve();
    const promise = prior.catch(() => {}).then(job).finally(() => {
      if (work.get(id) === promise) work.delete(id);
    });
    work.set(id, promise);
    return promise;
  }
  async function syncSession(session) {
    const synced = await store.change(state => {
      const prior = state.orders.find(order => order.id === session.metadata?.shop_order_id)?.status;
      const order = applyShopSession(state, session);
      if (order?.status === "paid" && prior !== "paid") {
        order.ownerPurchaseAlert = {};
        order.checkoutFeedPending = true;
        order.receipt ||= raffleReceipt(order, baseUrl);
      }
      if (order?.status === "paid" && state.carts) {
        const key = order.guestDiscordCart ? discordCartKey(order.discordUserId) : order.accountId;
        const current = state.carts[key] || [];
        const quantities = new Map(order.lines.map(line => [line.productId, line.quantity]));
        if (!order.cartSettledAt) {
          state.carts[key] = current.map(line => ({
            ...line, quantity: line.quantity - (quantities.get(line.productId) || 0)
          })).filter(line => line.quantity > 0);
          order.cartSettledAt = Date.now();
        }
      }
      return order;
    });
    if (synced?.status === "paid" && !synced.receiptSentAt &&
        Date.now() - (synced.receiptAttemptedAt || 0) > 10 * 60000) {
      void deliverReceipt(synced).catch(error => console.error("Raffle receipt delivery failed:", error.message));
    }
    return synced;
  }
  async function onStripeEvent(event) {
    const session = event.data?.object;
    if (!sessionEvents.has(event.type) || session?.metadata?.purchase_type !== purchaseType) return false;
    const order = await syncSession(session);
    if (order.status === "paid") void deliver(order);
    return true;
  }
  async function alertOwner(order) {
    if (!order.ownerPurchaseAlert || ownerAlertsInFlight.has(order.id) ||
        Date.now() - order.paidAt >= 7 * 86400000) return;
    ownerAlertsInFlight.add(order.id);
    const title = "New Raffle Shop purchase";
    const subtotal = "$" + (order.totalCents / 100).toFixed(2);
    const items = order.lines.slice(0, 3).map(line => line.quantity + "× " + line.name.replace(/\s+/g, " ").slice(0, 55));
    const remaining = order.lines.length - items.length;
    const body = subtotal + " · " + items.join(", ") + (remaining ? " +" + remaining + " more" : "") +
      " · Order " + order.id.slice(0, 8);
    const path = "/raffle-shop-admin.html#orders";
    async function send(channel, delivery) {
      if (order.ownerPurchaseAlert[channel]) return;
      try {
        if (!await delivery()) return;
        await store.change(state => {
          const current = state.orders.find(item => item.id === order.id);
          if (!current?.ownerPurchaseAlert) return;
          current.ownerPurchaseAlert[channel] = Date.now();
          return true;
        });
      } catch (error) {
        console.error("Raffle Shop purchase alert failed:", channel, error.name);
      }
    }
    try {
      await Promise.all([
        send("push", () => sendAdminPush(dataDir, "newOrders", title, body, path, "raffle-shop-paid:" + order.id)),
        send("discord", () => discord.notifyOwnerPaid(order.id, title, body, path))
      ]);
    } finally {
      ownerAlertsInFlight.delete(order.id);
    }
  }
  async function deliverReceipt(order) {
    if (order.status !== "paid" || order.receiptSentAt || receiptsInFlight.has(order.id)) return;
    receiptsInFlight.add(order.id);
    try {
      const current = await store.change(state => {
        const row = state.orders.find(item => item.id === order.id && item.status === "paid");
        if (!row || row.receiptSentAt || row.receipt &&
            (!sendReceiptEmail || Date.now() - (row.receiptAttemptedAt || 0) <= 10 * 60000)) return;
        row.receipt ||= raffleReceipt(row, baseUrl);
        if (sendReceiptEmail) row.receiptAttemptedAt = Date.now();
        return row;
      });
      if (!current || !sendReceiptEmail) return;
      await sendReceiptEmail({ ...current.receipt, to: current.email, idempotencyKey: "raffle-receipt-" + current.id });
      await store.change(state => {
        const row = state.orders.find(item => item.id === current.id);
        if (!row || row.receiptSentAt) return;
        row.receiptSentAt = Date.now();
        return true;
      });
    } finally {
      receiptsInFlight.delete(order.id);
    }
  }

  async function deliver(order) {
    await Promise.all([
      alertOwner(order),
      discord.publishCheckout(order).catch(error => console.error("Raffle checkout feed failed:", error.name)),
      discord.assignVerifiedRole(order).catch(error => console.error("Raffle verified role assignment:", error.message)),
      discord.fulfill(order).catch(error => console.error("Raffle Shop private delivery failed:", error.name))
    ]);
  }
  async function checkout(order) {
    return serializeOrder(order.id, async () => {
      const existing = (await store.read()).orders.find(row => row.id === order.id);
      if (existing.status !== "creating") return existing;
      if (existing.stripeExpiresAt - Math.floor(Date.now() / 1000) < 31 * 60) {
        throw new ShopError("This checkout is being reconciled. Check My orders shortly.", 409);
      }
      const shop = baseUrl + "/target-raffle-club.html";
      const returnUrl = shop + (order.discordCheckout ? "?checkout=&order=" : "?order=") + order.id + "#orders";
      const session = await stripe.checkout.sessions.create({
        mode: "payment", payment_method_types: ["card"], client_reference_id: order.accountId,
        customer_email: order.email, expires_at: order.stripeExpiresAt,
        shipping_address_collection: { allowed_countries: ["US"] },
        custom_text: { submit: { message: "When purchasing multiple raffles for the same product, a maximum of 3 orders may be shipped to the same address, and the same payment card may be used for a maximum of 3 orders. Exceeding either limit may result in order cancellations." } },
        line_items: stripeRaffleItems(order),
        success_url: returnUrl, cancel_url: returnUrl,
        metadata: { purchase_type: purchaseType, shop_order_id: order.id },
        ...(order.totalCents > 0 ? { payment_intent_data: { metadata: {
          purchase_type: purchaseType, shop_order_id: order.id
        } } } : {})
      }, { idempotencyKey: "raffle-shop-" + order.id, timeout: 15000, maxNetworkRetries: 1 });
      return syncSession(session);
    });
  }
  async function reconcile(id, cancel = false) {
    return serializeOrder(id, async () => {
      const order = (await store.read()).orders.find(row => row.id === id);
      if (!["creating", "reserved"].includes(order.status)) return order;
      if (order.sessionId) {
        let session = await stripe.checkout.sessions.retrieve(order.sessionId);
        if (cancel && session.status === "open") {
          try { session = await stripe.checkout.sessions.expire(order.sessionId); }
          catch { session = await stripe.checkout.sessions.retrieve(order.sessionId); }
        }
        return syncSession(session);
      }
      if (Date.now() < (order.stripeExpiresAt + 60) * 1000) return order;
      // A network error can hide a successful create. Match the immutable order ID
      // against Stripe before reusing inventory from an unconfirmed reservation.
      const created = { gte: Math.floor(order.createdAt / 1000) - 60, lte: order.stripeExpiresAt };
      for await (const session of stripe.checkout.sessions.list({ created, limit: 100 })) {
        if (session.metadata?.shop_order_id === order.id) return syncSession(session);
      }
      return store.change(state => {
        const latest = state.orders.find(row => row.id === id);
        if (latest.status !== "creating" || latest.sessionId) return latest;
        latest.status = "expired";
        for (const unit of state.allocations.filter(row => row.orderId === id)) {
          unit.status = Date.parse(unit.expiresAt) > Date.now() ? "available" : "expired";
          delete unit.orderId;
        }
        return latest;
      });
    });
  }

  let sweeping = false;
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      const now = Date.now();
      await store.change(state => {
        const expired = state.allocations.filter(row => row.status === "available" && Date.parse(row.expiresAt) <= now);
        for (const row of expired) row.status = "expired";
        const oldCategory = state.categories.find(row => row.name.trim().toLowerCase() === "30th upc day");
        const celebrations = state.categories.find(row => row.active && row.name.trim().toLowerCase() === "30th celebrations");
        const onePiece = state.categories.find(row => row.active && row.name.trim().toLowerCase() === "one piece");
        if (oldCategory && celebrations && onePiece && !state.upcDayCategoryRetired) {
          for (const product of state.products.filter(row => row.categoryId === oldCategory.id)) {
            const vinsmoke = product.sku === "1012438500" && product.retailer?.trim().toLowerCase() === "target";
            product.categoryId = vinsmoke ? onePiece.id : celebrations.id;
          }
          if (state.discounts.some(discount => discount.targetId === oldCategory.id)) oldCategory.active = false;
          else state.categories = state.categories.filter(row => row.id !== oldCategory.id);
          state.upcDayCategoryRetired = true;
          return true;
        }
        const expiredGuests = Object.entries(state.discordCheckouts || {})
          .filter(([key, saved]) => key.startsWith("discord:") && saved.expiresAt <= now);
        for (const [key] of expiredGuests) {
          delete state.discordCheckouts[key];
          if (state.carts) delete state.carts[key];
        }
        if (!state.onePieceConsumedStockPaused) {
          const affected = state.products.filter(product => ["1012438500", "1012438501"].includes(product.sku));
          for (const product of affected) setShopListingQuantity(state, product.id, 0, now);
          if (affected.length) {
            state.onePieceConsumedStockPaused = true;
            return true;
          }
        }
        if (expired.length || expiredGuests.length) return true;
      });
      const state = await store.read();
      const receiptBatch = state.orders.filter(order => order.status === "paid" &&
        (!order.receipt || sendReceiptEmail && !order.receiptSentAt &&
          now - (order.receiptAttemptedAt || 0) > 10 * 60000))
        .sort((a, b) => (a.receiptAttemptedAt || 0) - (b.receiptAttemptedAt || 0)).slice(0, 10);
      await Promise.allSettled(receiptBatch.map(deliverReceipt));
      for (const order of state.orders) {
        try {
          if (order.status === "paid" && (order.checkoutFeedPending || !order.discordDeliveredAt || (order.totalCents > 0 && !order.verifiedRoleAssignedAt) ||
              (order.ownerPurchaseAlert &&
              (!order.ownerPurchaseAlert.push || !order.ownerPurchaseAlert.discord)))) await deliver(order);
          if (order.status === "paid" && order.discordDeliveredAt) await discord.refreshTracking(order, state);
          if (["creating", "reserved"].includes(order.status) && order.stripeExpiresAt * 1000 <= now) {
            const settled = await reconcile(order.id, true);
            if (settled.status === "paid") await deliver(settled);
          }
        } catch (error) {
          console.error("Raffle Shop reconciliation failed:", error.name);
        }
      }
    } finally {
      sweeping = false;
    }
  }

  const route = handler => async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      if (!["GET", "HEAD"].includes(req.method) && req.get("sec-fetch-site") === "cross-site") {
        throw new ShopError("Cross-site requests are forbidden.", 403);
      }
      res.json(await handler(req));
    } catch (error) {
      if (error instanceof ShopError) return res.status(error.status).json({ error: error.message });
      console.error("Raffle Shop request failed:", error.name);
      res.status(502).json({ error: "The Raffle Shop could not complete the request. Try again shortly." });
    }
  };
  const customer = "/api/account/raffle-shop";
  const admin = "/api/admin/raffle-shop";
  app.get("/api/raffle-shop/catalog", route(async () => {
    const status = discord.status();
    return { ...shopCatalog(await store.read()), discordUrl: status.ready
      ? "https://discord.com/channels/" + status.guildId + "/" + status.channelId : null };
  }));
  app.get(customer + "/tracking", requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    return { items: raffleTrackingForAccount(await store.read(), account.id) };
  }));
  app.put(customer + "/tracking/:id", requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    const result = await store.change(state => claimRaffleTracking(state, account.id, req.params.id, req.body?.orderNumber));
    void winScanner.sync().catch(error => console.error("Raffle tracking scan failed:", error.name));
    return result;
  }));
  app.get(customer, requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    const state = await store.read();
    return { cart: cartQuote(state, account.id, req.query.checkout, account.discordUserId),
      orders: await getOrders(account.id), tracking: raffleTrackingForAccount(state, account.id) };
  }));
  app.put(customer + "/cart", requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    return updateCart(account.id, req.body?.productId, req.body?.quantity, req.body?.checkout, account.discordUserId);
  }));
  app.post(customer + "/checkout", requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    const checkoutId = req.body?.checkout;
    const requestId = checkoutId ?? req.body?.requestId;
    const order = await store.change(state => {
      const previous = state.orders.find(row => row.accountId === String(account.id) && row.requestId === requestId);
      const points = req.body?.points ?? 0;
      if (previous) {
        if ((previous.pointsRedeemed || 0) !== points) throw new ShopError("This checkout already has a different discount.", 409);
        return previous;
      }
      if (points !== 0 && !pointTiers.includes(points)) throw new ShopError("Choose an available points discount.");
      const cart = cartQuote(state, account.id, checkoutId, account.discordUserId);
      if ((req.body?.cartVersion && req.body.cartVersion !== cart.cartVersion) ||
          req.body?.totalCents !== raffleDiscountedTotal(cart.totalCents, points) || cart.lines.some(line => line.available < line.quantity)) {
        throw new ShopError("Inventory or pricing changed. Review your cart again.", 409);
      }
      const reserved = reserveShopOrder(state, account, cart.lines, requestId, Date.now(), points);
      if (checkoutId !== undefined) {
        reserved.discordCheckout = true;
        reserved.guestDiscordCart = state.discordCheckouts?.[discordCartKey(account.discordUserId)]?.id === checkoutId;
      }
      return reserved;
    });
    return publicShopOrder(await checkout(order));
  }));
  app.post(customer + "/orders/:id/reconcile", requireCustomer, route(async req => {
    const account = await verifiedAccount(req);
    const order = (await store.read()).orders.find(row => row.id === req.params.id && row.accountId === String(account.id));
    if (!order) throw new ShopError("Order not found.", 404);
    const settled = req.body?.retry === true && order.status === "creating"
      ? await checkout(order) : await reconcile(order.id, req.body?.cancel === true);
    if (settled.status === "paid") await deliver(settled);
    return publicShopOrder(settled);
  }));

  const recentWins = state => {
    const sorted = (state.wins || []).filter(win => win.selectionNotice || win.possibleSelection).sort((a,b) => b.receivedAt - a.receivedAt);
    const now = Date.now();
    const pending = sorted.filter(win => !win.review && Date.parse(win.expiresAt) > now);
    const ids = new Set(pending.map(win => win.id));
    return [...pending, ...sorted.filter(win => !ids.has(win.id)).slice(0, 200)]
    .map(({ accountId, messageIdentity, fulfillmentPhrase, ...win }) => ({
      ...win, fulfillmentConfigured: Boolean(winPhraseEnvelope(state, { ...win, fulfillmentPhrase })),
      source: accountId ? "Linked customer mailbox" : "Operator mailbox"
    }));
  };
  app.get(admin + "/wins/status", requireAdmin, route(async req => {
    const linkedMailbox = winScanner.status();
    return { linkedMailbox, ...(String(linkedMailbox.revision) !== req.query.revision
      ? { wins: recentWins(await store.read()) } : {}) };
  }));
  async function sendStoredReceipt(req, res, adminAccess) {
    res.set("Cache-Control", "no-store");
    const state = await store.read();
    const order = state.orders.find(row => row.id === req.params.id && row.status === "paid" &&
      (adminAccess || !req.customerAdminPreview && row.accountId === String(req.customerAccount?.id)));
    if (!order) return res.status(404).type("text").send("Receipt not found.");
    return res.type("text/plain").send((order.receipt || raffleReceipt(order, baseUrl)).text);
  }
  app.get(customer + "/orders/:id/receipt", requireCustomer, (req, res, next) =>
    sendStoredReceipt(req, res, false).catch(next));
  app.get(admin + "/orders/:id/receipt", requireAdmin, (req, res, next) =>
    sendStoredReceipt(req, res, true).catch(next));
  app.get(admin, requireAdmin, route(async req => {
    const state = await store.read();
    const orderPages = Math.max(1, Math.ceil(state.orders.length / 100));
    const ordersPage = Math.min(orderPages, Math.max(1, Number.parseInt(req.query.ordersPage, 10) || 1));
    const unitsById = new Map(state.allocations.map(unit => [unit.id, unit]));
    const winsById = new Map((state.wins || []).map(win => [win.id, win]));
    const productsById = new Map(state.products.map(product => [product.id, product]));
    const sourceForLine = (order, line) => {
      const sources = new Map();
      for (const unitId of line.allocationIds || []) {
        const unit = unitsById.get(unitId);
        if (!unit || unit.orderId !== order.id || unit.productId !== line.productId || unit.source !== "linked-imap") continue;
        const win = winsById.get(unit.sourceId);
        const key = unit.sourceId;
        if (!sources.has(key)) sources.set(key, { winId: key, quantity: 0, mailboxEmail: win?.mailboxEmail,
          recipientEmail: win?.recipientEmail, receivedAt: win?.receivedAt, detectedSku: win?.sku });
        sources.get(key).quantity++;
      }
      return { productId: line.productId, sku: line.sku, name: line.name, sources: [...sources.values()] };
    };
    return { categories: state.categories, products: state.products.map(product => ({ ...product, checkoutLimit: retailerCheckoutLimit(product) })), discounts: state.discounts,
      listingQuantities: shopListingQuantities(state), allocations: state.allocations.map(row => {
        if (row.status !== "available") return row;
        if (Date.parse(row.expiresAt) <= Date.now()) return { ...row, status: "expired" };
        if (!emailAllocationMatches(row, productsById.get(row.productId), winsById.get(row.sourceId))) {
          return { ...row, status: "review" };
        }
        const win = winsById.get(row.sourceId);
        if (row.source === "linked-imap" && !win?.selectionNotice) return { ...row, status: "review" };
        if (row.source === "linked-imap" && !winPhraseEnvelope(state, win)) {
          return { ...row, status: "awaiting-phrase" };
        }
        return row;
      }),
      orderPages, ordersPage, orderCount: state.orders.length,
      orders: state.orders.slice().reverse().slice((ordersPage - 1) * 100, ordersPage * 100)
        .map(row => ({ ...publicShopOrder(row), checkoutUrl: null, customerEmail: row.email, receiptSentAt: row.receiptSentAt,
        discordDeliveredAt: row.discordDeliveredAt, stripeSessionId: row.sessionId,
        emailSources: row.lines.map(line => sourceForLine(row, line)).filter(line => line.sources.length) })),
      wins: recentWins(state),
      linkedMailbox: winScanner.status(), mailbox: mailbox.status(), discord: discord.status() };
  }));
  app.post(admin + "/catalog/:table", requireAdmin, route(req => store.change(state => {
    const setting = saveShopSetting(state, req.params.table, req.body || {});
    if (req.params.table !== "discounts") autoStockVerifiedWins(state);
    return setting;
  })));
  app.put(admin + "/catalog/:table/:id", requireAdmin, route(req => store.change(state => {
    const { table, id } = req.params;
    if (!["categories", "products", "discounts"].includes(table) || !state[table].some(row => row.id === id)) {
      throw new ShopError("Catalog setting not found.", 404);
    }
    const setting = saveShopSetting(state, table, req.body || {}, id);
    if (table !== "discounts") autoStockVerifiedWins(state);
    return setting;
  })));
  app.delete(admin + "/catalog/:table/:id", requireAdmin, route(req => store.change(state => {
    const { table, id } = req.params;
    if (!["categories", "products", "discounts"].includes(table)) throw new ShopError("Invalid catalog setting.");
    if (table === "categories" && state.products.some(row => row.categoryId === id) ||
        table === "products" && state.allocations.some(row => row.productId === id) ||
        state.discounts.some(row => row.targetId === id)) {
      throw new ShopError("Deactivate this setting while it has associated records.", 409);
    }
    state[table] = state[table].filter(row => row.id !== id);
    return { ok: true };
  })));
  app.put(admin + "/inventory/:productId/listing-quantity", requireAdmin, route(async req => {
    const result = await store.change(state => setShopListingQuantity(state, req.params.productId, req.body?.quantity));
    void discord.notifyRemovedStock();
    return result;
  }));
  app.post(admin + "/inventory", requireAdmin, route(req => store.change(state =>
    importShopAllocation(state, { source: "manual", sourceId: randomUUID(), sku: req.body?.sku,
      quantity: req.body?.quantity, receivedAt: req.body?.receivedAt ? Date.parse(req.body.receivedAt) : Date.now() }))));
  app.patch(admin + "/inventory/:id", requireAdmin, route(async req => {
    const result = await store.change(state => {
      const item = state.allocations.find(row => row.id === req.params.id);
      if (!item) throw new ShopError("Inventory allocation not found.", 404);
      if (["reserved", "sold", "checked-out"].includes(item.status)) throw new ShopError("Reserved, sold, and checked-out stock cannot be changed.", 409);
      if (req.body?.status === "removed") {
        if (item.status !== "removed") removeShopAllocation(state, item);
      } else if (req.body?.status === "available" && Date.parse(item.expiresAt) > Date.now()) {
        item.status = "available";
      } else {
        throw new ShopError("Expired stock cannot be returned to sale.", 409);
      }
      return item;
    });
    void discord.notifyRemovedStock();
    return result;
  }));
  app.post(admin + "/wins/:id/review", requireAdmin, route(req => store.change(state => {
    const review = approveRaffleWin(state, req.params.id, req.body || {});
    if (req.body?.fulfillmentPhrase) {
      saveWinFulfillment(state, state.wins.find(win => win.id === req.params.id), req.body.fulfillmentPhrase, phraseCodec);
    }
    return review;
  })));
  const phraseUpload = express.text({ type: "text/plain", limit: "160kb" });
  app.post(admin + "/fulfillment/import", requireAdmin, phraseUpload, route(req => {
    if (typeof req.body !== "string") throw new ShopError("Upload a plain-text email and phrase list.");
    return store.change(state => {
      const imported = importEmailPhrases(state, req.body, phraseCodec);
      return { ...imported, autoStocked: autoStockVerifiedWins(state) };
    });
  }));
  app.post("/api/raffle-shop/fulfillment/import-once", (req, res, next) => {
    const expectedHash = process.env.RAFFLE_PHRASE_IMPORT_TOKEN_HASH || "";
    const token = req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!token || !/^[a-f0-9]{64}$/.test(expectedHash) ||
        !timingSafeEqual(createHash("sha256").update(token).digest(), Buffer.from(expectedHash, "hex"))) {
      return res.sendStatus(404);
    }
    next();
  }, phraseUpload, route(req => {
    const expectedBody = process.env.RAFFLE_PHRASE_IMPORT_BODY_HASH;
    if (!expectedBody || typeof req.body !== "string" ||
        createHash("sha256").update(req.body).digest("hex") !== expectedBody) throw new ShopError("Import does not match the authorized file.");
    return store.change(state => {
      if (state.phraseImportReceipt?.digest === expectedBody) return state.phraseImportReceipt.result;
      const result = importEmailPhrases(state, req.body, phraseCodec);
      state.phraseImportReceipt = { digest: expectedBody, result };
      return result;
    });
  }));
  app.put(admin + "/wins/:id/fulfillment", requireAdmin, route(req => store.change(state =>
    saveWinFulfillment(state, state.wins?.find(win => win.id === req.params.id), req.body?.fulfillmentPhrase, phraseCodec))));
  app.post(admin + "/wins/sync", requireAdmin, route(() => {
    void winScanner.sync().catch(error => console.error("Raffle Shop linked scan failed:", error.name));
    return winScanner.status();
  }));
  app.post(admin + "/imap/sync", requireAdmin, route(() => mailbox.sync()));
  if (runTimers) {
    const runSweep = () => void sweep().catch(error => console.error("Raffle Shop sweep failed:", error.name));
    const runSync = () => void mailbox.sync().catch(error => console.error("Raffle Shop IMAP:", error.message));
    setInterval(runSweep, 60000).unref();
    setInterval(() => { void discord.notifyRemovedStock(); void discord.publishStockAlerts(); }, 60000).unref();
    const runWinScan = () => void winScanner.sync().then(result => console.log("Raffle linked scan summary:", JSON.stringify({ mailboxes:result.mailboxes, scanned:result.scanned, wins:result.wins, updated:result.updated, checkedOut:result.checkedOut, diagnostics:result.diagnostics, failures:result.failures }))).catch(error => console.error("Raffle Shop linked scan failed:", error.name));
    setTimeout(runWinScan, 30000).unref();
    setInterval(runWinScan, 300000).unref();
    if (mailbox.status().configured) {
      setTimeout(runSync, 5000).unref();
      setInterval(runSync, 120000).unref();
    }
  }
  async function matchesCheckoutSignup(checkoutId, discordUserId) {
    if (!shopId(checkoutId) || !snowflake(discordUserId)) return false;
    const saved = (await store.read()).discordCheckouts?.[discordCartKey(discordUserId)];
    return saved?.id === checkoutId && saved.expiresAt > Date.now();
  }
  return { onStripeEvent, discord, sweep, matchesCheckoutSignup };
}
