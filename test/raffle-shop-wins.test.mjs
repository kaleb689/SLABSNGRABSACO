import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { dkimSign } from "mailauth";
import { simpleParser } from "mailparser";
import { authenticateRaffleWin } from "../raffle-shop-win-auth.js";
import { createPhraseCodec, importEmailPhrases } from "../raffle-shop-fulfillment.js";
import { EventEmitter } from "node:events";
import { approveRaffleWin, identifyRaffleWin, identifyRaffleCheckout, createLinkedWinScanner, autoStockVerifiedWins } from "../raffle-shop-wins.js";
import { applyRaffleCheckout, setShopListingQuantity, shopCatalog } from "../raffle-shop-store.js";
import { nextDayEasternExpiration } from "../raffle-shop-expiration.js";

const receivedAt = Date.parse("2026-12-07T21:00:00Z");
const product = { id: "box", sku: "94888888", name: "Elite Trainer Box", retailer: "Target" };
const message = { subject: "You were selected in the Target raffle", sender: "orders@notice.target.com", receivedAt,
  text: "Product: Elite Trainer Box\nTCIN: 94888888" };

test("linked mail detects explicit retailer wins and extracts product and SKU", () => {
  assert.deepEqual(identifyRaffleWin(message, [product]), {
    retailer: "Target", selectionNotice: true, productIds: ["box"], sku: "94888888", item: "Elite Trainer Box",
    receivedAt, expiresAt: "2026-12-08T16:00:00.000Z"
  });
  assert.equal(identifyRaffleWin({ ...message, subject: "You were not selected", text: "Raffle result" }, [product]), null);
  assert.equal(identifyRaffleWin({ ...message, subject: "You joined the raffle" }, [product]), null);
  assert.equal(identifyRaffleWin({ ...message, subject: "Your order is confirmed",
    text: "You were selected in the drawing!\n" + message.text }, [product]), null);
  assert.equal(identifyRaffleWin({ ...message, subject: "You were selected in the drawing! Your order is confirmed" }, [product]), null);
  assert.equal(identifyRaffleWin({ ...message, subject: "You were selected in the drawing! 🎉" }, [product]).selectionNotice, true);
  assert.equal(identifyRaffleWin({ ...message, sender: "orders@target.com.example.com" }, [product]), null);
});

test("inventory approval is explicit, single-use and bounded by the win expiry", () => {
  const state = { products: [product], allocations: [], wins: [
    { id: "first", ...identifyRaffleWin(message, [product]) },
    { id: "second", ...identifyRaffleWin(message, [product]) }
  ] };
  const request = { productId: "box", quantity: 2, authorized: true };
  assert.throws(() => approveRaffleWin(state, "first", { ...request, authorized: false }, receivedAt), /permission|authorized/);
  assert.equal(state.allocations.length, 0);
  assert.equal(approveRaffleWin(state, "first", request, receivedAt).quantity, 2);
  assert.ok(state.allocations.every(row => row.expiresAt === "2026-12-08T16:00:00.000Z"));
  assert.throws(() => approveRaffleWin(state, "first", request, receivedAt), /already/);
  assert.throws(() => approveRaffleWin(state, "second", request, Date.parse("2026-12-08T16:00:00Z")), /expired/);
});

test("Target win product cards identify a SKU and item from the linked image", () => {
  const html = '<a href="https://www.target.com/p/elite-trainer-box/-/A-94888888">' +
    '<img src="image.jpg" alt="Pokémon Elite Trainer Box"></a>';
  const match = identifyRaffleWin({ ...message, text: "You were selected in our raffle.", html }, []);
  assert.equal(match.sku, "94888888");
  assert.equal(match.item, "Pokémon Elite Trainer Box");
  assert.equal(identifyRaffleWin({ ...message, text: "You were selected in our raffle.",
    html: html.replace("www.target.com", "target.com.example.org") }, []).sku, "");
});

test("rescans enrich existing wins and publish completion without duplicating inventory", async () => {
  const state = { products: [], wins: [] };
  const receipt = new Date();
  const envelope = { from: [{ address: "orders@target.com" }], subject: "You were selected in the drawing!",
    messageId: "<linked-win-extraction-test@target.com>" };
  let body = "You won the raffle.";
  const makeClient = () => Object.assign(new EventEmitter(), {
    usable: true,
    async connect() {},
    async logout() {},
    async getMailboxLock(_name, options) {
      assert.equal(options.readOnly, true);
      return { release() {} };
    },
    async search() { return [1]; },
    async fetchAll() { return [{ uid: 1, internalDate: receipt, size: 1000 }]; },
    async *fetch() {
      yield { envelope, internalDate: receipt, source: Buffer.from(
        "Content-Type: text/html\r\n\r\n" + body
      ) };
    }
  });
  const scanner = createLinkedWinScanner({
    store: { read: async () => state, change: async edit => edit(state) },
    getSources: async () => [{ client: makeClient }]
  });
  const pending = scanner.sync();
  assert.equal(scanner.status().running, true);
  assert.equal(scanner.sync(), pending);
  assert.equal((await pending).wins, 1);
  assert.equal(state.wins[0].item, "");
  assert.equal(scanner.status().running, false);
  delete state.wins[0].selectionNotice;
  const initialRevision = scanner.status().revision;
  assert.deepEqual(scanner.status().progress, { total: 1, completed: 1 });
  body = '<p>You won the raffle.</p><a href="https://www.target.com/p/box/-/A-94888888">' +
    '<img alt="Pokémon Elite Trainer Box"></a>';
  const refreshed = await scanner.sync();
  assert.equal(refreshed.wins, 0);
  assert.equal(refreshed.updated, 1);
  assert.equal(state.wins[0].selectionNotice, true);
  assert.equal(state.wins.length, 1);
  assert.equal(state.wins[0].sku, "94888888");
  assert.notEqual(scanner.status().revision, initialRevision);
});

test("a failed scan leaves a visible terminal status and can be restarted", async () => {
  const scanner = createLinkedWinScanner({ store: { read: async () => ({ products: [] }) },
    getSources: async () => { throw new Error("private storage error"); } });
  await assert.rejects(scanner.sync());
  assert.equal(scanner.status().running, false);
  assert.equal(scanner.status().error, "Unable to complete the mailbox scan.");
});

test("Target SKU can be recovered from a product URL inside an email link", () => {
  const destination = "https://www.target.com/p/box/-/A-94888888";
  const html = '<a href="https://tracking.example.com/click?reference=1&amp;destination=' +
    encodeURIComponent(destination) + '">Shop now</a>';
  const win = identifyRaffleWin({ ...message, text: "You were selected in our raffle.", html }, [product]);
  assert.equal(win.sku, "94888888");
  assert.equal(win.item, product.name);
  assert.deepEqual(win.productIds, [product.id]);
  assert.equal(win.productUrl, "https://www.target.com/p/-/A-94888888");
  assert.ok(!JSON.stringify(win).includes("tracking.example.com"));
});

test("failed inbox summaries show fixed reasons without raw IMAP diagnostics", async () => {
  const scanner = createLinkedWinScanner({
    store: { read: async () => ({ products: [] }), change: async edit => edit({ products: [], allocations: [] }) },
    getSources: async () => [
      { label: "Owner inbox", client: () => { throw Object.assign(new Error("private response"), { authenticationFailed: true }); } },
      { accountId: "private account id", client: () => { throw Object.assign(new Error("private response"), { code: "ETIMEDOUT" }); } }
    ]
  });
  const result = await scanner.sync();
  assert.deepEqual(result.failedInboxes, [
    { label: "Owner inbox", reason: "authentication_failed" },
    { label: "Linked customer inbox 2", reason: "connection_timeout" }
  ]);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("Target drawing notice displays the product line below the image and keeps variants unresolved", () => {
 const notice = {
   ...message,
   subject: "You were selected in the drawing!",
   sender: "orders@oe1.target.com",
   text: "You were selected in the drawing 🎉\n[Product Image]\n\n" +
     "Pokémon Trading Card Game: 30t...\nYou have until Dec 8 at 10am CT to complete your purchase.\nShop now",
   html: '<img src="https://target.scene7.com/is/image/Target/GUEST_00000000-1111-2222-3333-444444444444?tracking=ignore">'
 };
 const day = { id: "day", name: "Pokémon TCG: 30th Celebration Ultra-Premium Collection - Day", sku: "1012850570", retailer: "Target" };
 const night = { id: "night", name: "Pokémon TCG: 30th Celebration Ultra-Premium Collection - Night", sku: "1012850572", retailer: "Target" };
 const incomplete = identifyRaffleWin(notice, [day, night]);
 assert.equal(incomplete.item, "Pokémon Trading Card Game: 30t...");
 assert.equal(incomplete.sku, "");
 assert.deepEqual(incomplete.productIds, []);
 assert.match(incomplete.imageUrl, /GUEST_00000000-1111-2222-3333-444444444444$/);
 assert.deepEqual(identifyRaffleWin(notice, [day, { ...night, imageUrl: incomplete.imageUrl }]).productIds, ["night"]);
 const completeName = "Pokémon Trading Card Game: Unova Heavy Hitters Premium Collection";
 const unova = identifyRaffleWin({ ...notice, text: notice.text.replace("Pokémon Trading Card Game: 30t...", completeName) }, [
   { id: "unova", name: "Pokémon TCG: Unova Heavy Hitters Premium Collection", sku: "1013645543", retailer: "Target" }
 ]);
 assert.equal(unova.item, completeName);
 assert.deepEqual(unova.productIds, ["unova"]);
});

test("drawing notices accept different product names and share only a public product link", () => {
 const notice = {
   ...message, sender: "orders@oe1.target.com", subject: "You were selected in the drawing!",
   text: "You were selected in the drawing!\nProduct Image\nHot Wheels Collector Set\nYou have until Dec 8 at 10am CT to complete your purchase.",
   html: '<a href="https://www.target.com/drawing/claim?token=private">Shop now</a>' +
     '<a href="https://www.target.com/p/hot-wheels/-/A-94888888?campaign=private">View product</a>'
 };
 const win = identifyRaffleWin(notice, []);
 assert.equal(win.item, "Hot Wheels Collector Set");
 assert.equal(win.productUrl, "https://www.target.com/p/-/A-94888888");
 assert.ok(!JSON.stringify(win).includes("private"));
 const state = { products: [{ ...product }], allocations: [], wins: [{ id: "listing-link", ...win }] };
 approveRaffleWin(state, "listing-link", { productId: "box", quantity: 1, authorized: true }, receivedAt);
 assert.equal(state.products[0].productUrl, win.productUrl);
 const claimOnly = identifyRaffleWin({ ...notice,
   html: '<a href="https://www.target.com/drawing/claim?token=private">Shop now</a>' }, []);
 assert.equal(claimOnly.item, "Hot Wheels Collector Set");
 assert.equal(claimOnly.productUrl, undefined);
});

test("a win without product evidence requires explicit verification of the exact SKU", () => {
  const state = { products: [product], allocations: [], wins: [
    { id: "unresolved", retailer: "Target", receivedAt, expiresAt: nextDayEasternExpiration(receivedAt), productIds: [] }
  ] };
  const input = { productId: "box", quantity: 1, authorized: true };
  assert.throws(() => approveRaffleWin(state, "unresolved", input, receivedAt), /Verify the exact SKU/);
  assert.throws(() => approveRaffleWin(state, "unresolved", { ...input, verifiedSku: "1013645543" }, receivedAt), /Verify the exact SKU/);
  approveRaffleWin(state, "unresolved", { ...input, verifiedSku: product.sku }, receivedAt);
  assert.equal(state.wins[0].verifiedSku, product.sku);
});

test("automatic stocking verifies that the retailer signed the exact recipient, subject, message ID and product body", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "der" } });
  const received = new Date();
  const base = Buffer.from("Date: " + received.toUTCString() + "\r\nFrom: Target <orders@oe1.target.com>\r\nTo: owner@example.test\r\n" +
    "Subject: You were selected in the drawing!\r\nMessage-ID: <win@target.com>\r\n" +
    "Content-Type: text/plain\r\n\r\nProduct: Elite Trainer Box\r\nTCIN: 94888888\r\n");
  const signed = await dkimSign(base, { signatureData: [{ signingDomain: "target.com", selector: "test", privateKey }],
    headerList: ["date", "from", "to", "subject", "message-id", "content-type"] });
  const source = Buffer.concat([Buffer.from(signed.signatures), base]);
  const txt = async () => [["v=DKIM1; k=rsa; p=" + publicKey.toString("base64")]];
  const verify = async mail => authenticateRaffleWin(mail, { retailer: "Target", sender: "orders@oe1.target.com",
    recipientEmail: "owner@example.test", messageId: "<win@target.com>", subject: "You were selected in the drawing!",
    parsed: await simpleParser(mail), receivedAt: received.getTime() }, txt);
  assert.equal(await verify(source), true);
  assert.equal(await verify(Buffer.from(source.toString().replace("94888888", "1013645543"))), false);
  assert.equal(await verify(base), false);
});

test("saving a price auto-lists one unexpired, verified exact match and leaves ambiguous and unsigned wins out", () => {
  const state = {
    products: [{ ...product, active: true, categoryId: "cards", priceCents: 500 }],
    categories: [{ id: "cards", active: true }], allocations: [],
    wins: [
      { id: "exact", retailer: "Target", sku: product.sku, selectionNotice: true, authenticated: true, recipientEmail: "owner@example.test", receivedAt,
        expiresAt: nextDayEasternExpiration(receivedAt) },
      { id: "ambiguous", retailer: "Target", item: "Pokémon TCG: 30t...", selectionNotice: true, authenticated: true, recipientEmail: "owner@example.test", receivedAt,
        expiresAt: nextDayEasternExpiration(receivedAt) },
      { id: "unsigned", retailer: "Target", sku: product.sku, recipientEmail: "owner@example.test", receivedAt,
        expiresAt: nextDayEasternExpiration(receivedAt) }
    ]
  };
  importEmailPhrases(state, "owner@example.test:demo phrase", createPhraseCodec("test key"));
  assert.equal(autoStockVerifiedWins(state, receivedAt), 1);
  assert.equal(autoStockVerifiedWins(state, receivedAt), 0);
  assert.equal(state.allocations[0].sourceId, "exact");
  assert.equal(state.wins[0].review.automatic, true);
  assert.equal(state.wins[1].review, undefined);
  assert.equal(state.wins[2].review, undefined);
});

test("Admin groups matching raffle images but separates different variants and email records", async () => {
  const { groupRaffleWins } = await import("../public/raffle-shop-win-groups.js");
  const image = "https://target.scene7.com/is/image/Target/day";
  const secondImage = "https://target.scene7.com/is/image/Target/night";
  const wins = [
    { id: "email-a", retailer: "Target", item: "Pokémon Trading Card Game: 30t...", imageUrl: image + "?width=100" },
    { id: "email-b", retailer: "Target", item: "Pokémon Trading Card Game: 30t...", imageUrl: image },
    { id: "email-c", retailer: "Target", item: "Pokémon Trading Card Game: 30t...", imageUrl: secondImage },
    { id: "email-d", retailer: "Target", item: "Pokémon Trading Card Game: 30t..." }
  ];
  const day = { id: "day", sku: "1012850570", retailer: "Target", imageUrl: image, name: "30th Celebration Day" };
  const [matched, night, unknown] = groupRaffleWins(wins, [day]);
  assert.equal(matched.product, day);
  assert.deepEqual(matched.wins.map(win => win.id), ["email-a", "email-b"]);
  assert.deepEqual(night.wins.map(win => win.id), ["email-c"]);
  assert.deepEqual(unknown.wins.map(win => win.id), ["email-d"]);
  const duplicateImageSku = { id: "night", sku: "1012850572", retailer: "Target", imageUrl: image, name: "30th Celebration Night" };
  const conflicted = groupRaffleWins(wins.slice(0, 2), [day, duplicateImageSku]);
  assert.equal(conflicted.length, 2);
  assert.ok(conflicted.every(group => !group.product));
});

test("partial inbox failures retain previously read selection notices and report oversized messages", async () => {
  const state = { products: [], wins: [], allocations: [] };
  const receipt = new Date();
  const envelope = { from: [{ address: "orders@target.com" }], subject: "You were selected in the drawing!",
    messageId: "<partial-raffle-scan-test@target.com>" };
  const client = () => Object.assign(new EventEmitter(), {
    usable: true, async connect() {}, async logout() {},
    async getMailboxLock() { return { release() {} }; },
    async search() { return [1, 2, 3]; },
    async fetchAll(ids) { assert.deepEqual(ids, [3, 2, 1]); return [
      { uid: 3, internalDate: receipt, size: 350000 },
      { uid: 2, internalDate: receipt, size: 2000000 },
      { uid: 1, internalDate: receipt, size: 1000 }
    ]; },
    async *fetch(ids) {
      assert.deepEqual(ids, [3, 1]);
      yield { envelope, internalDate: receipt, source: Buffer.from("Content-Type: text/plain\r\n\r\nYou were selected in the drawing.") };
      throw Object.assign(new Error("connection closed"), { code: "ETIMEDOUT" });
    }
  });
  const scanner = createLinkedWinScanner({
    store: { read: async () => state, change: async edit => edit(state) },
    getSources: async () => [{ client }]
  });
  const result = await scanner.sync();
  assert.equal(result.wins, 1);
  assert.equal(state.wins.length, 1);
  assert.equal(result.diagnostics.oversized, 1);
  assert.equal(result.diagnostics.partialInboxes, 1);
  assert.equal(result.diagnostics.selectionNotices, 1);
  assert.equal(result.scanned, 0);
  assert.equal(result.failedInboxes.length, 1);
});


test("new products and alternate raffle subjects do not depend on the existing shop catalog", () => {
  const unfamiliar = "Brand new collector figure set";
  const base = { ...message, text: "Product: " + unfamiliar + "\nTCIN: 94999999" };
  const direct = identifyRaffleWin({ ...base, subject: "Congratulations! You won the Target raffle!" }, []);
  assert.equal(direct.selectionNotice, true);
  assert.equal(direct.item, unfamiliar);
  assert.equal(direct.sku, "94999999");
  assert.deepEqual(direct.productIds, []);
  const possible = identifyRaffleWin({ ...base, subject: "Your drawing results are ready",
    text: "You have been selected in the drawing!\n" + base.text }, []);
  assert.equal(possible.selectionNotice, false);
  assert.equal(possible.possibleSelection, true);
  assert.equal(possible.item, unfamiliar);
  const state = { products: [product], allocations: [], wins: [{ id: "possible", ...possible }] };
  assert.throws(() => approveRaffleWin(state, "possible", { authorized: true, productId: "box", quantity: 1 }, receivedAt), /possible win/);
  assert.equal(autoStockVerifiedWins(state, receivedAt), 0);
  assert.equal(identifyRaffleWin({ ...base, subject: "Your raffle entry confirmed", text: "You have been selected in the drawing" }, []), null);
  assert.equal(identifyRaffleWin({ ...base, subject: "Your drawing results", text: "You were not selected" }, []), null);
});

test("the linked inbox scanner reduces 10/10 stock to 9/10 after a matching signed checkout", async () => {
  const winReceivedAt = Date.now() - 120000;
  const state = {
    categories: [{ id: "cards", active: true }],
    products: [{ ...product, categoryId: "cards", priceCents: 500, active: true }],
    discounts: [],
    allocations: [],
    wins: Array.from({ length: 11 }, (_, index) => ({
      ...identifyRaffleWin({ ...message, receivedAt: winReceivedAt }, [product]),
      id: "win-" + index,
      recipientEmail: "winner" + index + "@example.test",
      fulfillmentPhrase: {}
    }))
  };
  for (const win of state.wins) {
    approveRaffleWin(state, win.id, { authorized: true, productId: product.id, quantity: 1 }, winReceivedAt);
  }
  const now = Date.now();
  setShopListingQuantity(state, product.id, 10, now);
  const postedWin = state.wins.find(win => win.id === state.allocations.toSorted((a, b) => a.id.localeCompare(b.id))[0].sourceId);
  const email = {
    ...message,
    subject: "Your Target order is confirmed",
    receivedAt: now,
    recipientEmail: postedWin.recipientEmail,
    messageId: "<checkout@target.com>",
    text: "Order number: 123456789\nTCIN: 94888888\nSee our cancellation policy."
  };
  const ratio = () => {
    const [listing] = shopCatalog(state, now).products;
    return listing.available + "/" + listing.stockTotal;
  };
  assert.equal(ratio(), "10/10");
  assert.equal(identifyRaffleCheckout({ ...email, text: email.text + "\nNot a real checkout" }, [product]), null);
  const [checkout] = identifyRaffleCheckout(email, [product]);
  assert.equal(applyRaffleCheckout(state, { ...checkout, recipientEmail: "someone@example.test" }, now), 0);
  assert.equal(applyRaffleCheckout(state, { ...checkout, receivedAt: winReceivedAt - 1 }, now), 0);

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "der" } });
  const base = Buffer.from([
    "Date: " + new Date(now).toUTCString(),
    "From: " + email.sender,
    "To: " + email.recipientEmail,
    "Subject: " + email.subject,
    "Message-ID: " + email.messageId,
    "Content-Type: text/plain",
    "",
    email.text.replaceAll("\n", "\r\n"),
    ""
  ].join("\r\n"));
  const signed = await dkimSign(base, { signatureData: [{ signingDomain: "target.com", selector: "test", privateKey }],
    headerList: ["date", "from", "to", "subject", "message-id", "content-type"] });
  let source = base;
  const scanner = createLinkedWinScanner({
    store: { read: async () => state, change: async edit => edit(state) },
    authenticate: (raw, evidence) => authenticateRaffleWin(raw, evidence,
      async () => [["v=DKIM1; k=rsa; p=" + publicKey.toString("base64")]]),
    getSources: async () => [{ client: () => Object.assign(new EventEmitter(), {
      usable: true,
      async connect() {},
      async logout() {},
      async getMailboxLock() { return { release() {} }; },
      async search(query) {
        assert.ok(query.or.some(filter => filter.subject === "order"));
        return [1];
      },
      async fetchAll() { return [{ uid: 1, internalDate: new Date(now), size: source.length }]; },
      async *fetch() {
        yield { uid: 1, internalDate: new Date(now), source,
          envelope: { from: [{ address: email.sender }], to: [{ address: email.recipientEmail }],
            messageId: email.messageId, subject: email.subject } };
      }
    }) }]
  });
  assert.equal((await scanner.sync()).checkedOut, 0);
  assert.equal(ratio(), "10/10");
  source = Buffer.concat([Buffer.from(signed.signatures), base]);
  assert.equal((await scanner.sync()).checkedOut, 1);
  assert.equal(ratio(), "9/10");
  assert.equal((await scanner.sync()).checkedOut, 0);
  assert.equal(applyRaffleCheckout(state, { ...checkout, id: "another-copy" }, now), 0);
  assert.equal(state.allocations.filter(unit => unit.status === "checked-out").length, 1);
  assert.equal(state.removalNotices.at(-1).removed[0].email, postedWin.recipientEmail);
  assert.equal(ratio(), "9/10");
});

test("checkout line items match shortened catalog names across products and exclude recommendations", () => {
  const products = [
    { ...product, id: "vinsmoke", sku: "1012438500", name: "One Piece Card Game: Vinsmoke" },
    { ...product, id: "shanks", sku: "1012438501", name: "One Piece Card Game - Shanks/B" },
    { ...product, id: "unova", sku: "1013645543", name: "Pokémon Trading Card Game: Unova" }
  ];
  const email = {
    ...message,
    subject: "Your Target order is confirmed - Order #123456789",
    recipientEmail: "winner@example.test",
    messageId: "<target-confirmation@target.com>",
    text: [
      "One Piece Card Game: Vinsmoke Family Starter Deck",
      "https://www.target.com/p/-/A-1012438500",
      "Qty: 1",
      "$14.99 / ea",
      "[image: Pokémon Trading Card Game: Unova Heavy Hitters Premium Collection]",
      "Quantity: 1",
      "$39.99 each",
      "Up next, just for you:",
      "One Piece Card Game - Shanks/Benn.Beckman - Illustration Box IB-10",
      "TCIN: 1012438501"
    ].join("\n"),
    html: '<a href="https://www.target.com/p/-/A-1012438500">Vinsmoke</a><h3>Up next, just for you:</h3>' +
      '<a href="https://www.target.com/p/-/A-1012438501">Shanks</a>'
  };
  assert.deepEqual(identifyRaffleCheckout(email, products).map(item => item.productId), ["vinsmoke", "unova"]);
  assert.deepEqual(identifyRaffleCheckout({
    ...email, text: "One Piece Card Game - Shanks/Benn.Beckman - Illustration Box IB-10\nQty: 1\n$14.99 each", html: ""
  }, products).map(item => item.productId), ["shanks"]);
});

test("Target confirmation links the exact Day UPC title when the shop has its old short name", () => {
  const dayUpc = { ...product, id: "day-upc", sku: "1012850570", name: "30TH UPC DAY" };
  const nightUpc = { ...product, id: "night-upc", sku: "1012850572",
    name: "Pokémon Trading Card Game: 30th Celebration Ultra-Premium Collection- Night" };
  const mail = { ...message, subject: "Thanks for your order!",
    recipientEmail: "winner@example.test", messageId: "<upc-checkout@example.test>",
    text: "Order #123456789012345\nPokémon Trading Card Game: 30th Celebration\nUltra-Premium Collection- Day\nQty: 1" };
  const matches = identifyRaffleCheckout(mail, [dayUpc, nightUpc]);
  assert.deepEqual(matches.map(({ productId, quantity, verifiedLineItem, orderNumber }) =>
    ({ productId, quantity, verifiedLineItem, orderNumber })), [
    { productId: "day-upc", quantity: 1, verifiedLineItem: true, orderNumber: "123456789012345" }
  ]);
});

test("Target's order-number colon and wrapped item title preserve the purchased quantity", () => {
  const vinsmoke = { ...product, sku: "1012438500",
    name: "One Piece Card Game: Vinsmoke Sanji/Charlotte Pudding - Illustration Box IB-09" };
  const mail = {
    ...message, subject: "Thanks for shopping with us! Here's your order #:1234567890.",
    recipientEmail: "winner@example.test", messageId: "<target-template@target.com>",
    receivedAt: receivedAt + 60000,
    text: "Thanks for your order!\nOne Piece Card Game: Vinsmoke\nSanji/Charlotte Pudding - Illustration Box IB-\n09\nQty: 2\n$23.99 / ea"
  };
  const [checkout] = identifyRaffleCheckout(mail, [vinsmoke]);
  assert.equal(checkout.quantity, 2);
  assert.ok(checkout.orderId);
  const state = { categories: [], products: [vinsmoke], allocations: [], wins: [
    { ...identifyRaffleWin({ ...message, text: "TCIN: 1012438500" }, [vinsmoke]),
      id: "matched", recipientEmail: mail.recipientEmail },
    { ...identifyRaffleWin({ ...message, text: "TCIN: 1012438500" }, [vinsmoke]),
      id: "other", recipientEmail: "other@example.test" }
  ] };
  for (const win of state.wins) {
    approveRaffleWin(state, win.id, { authorized: true, productId: vinsmoke.id, quantity: 2 }, receivedAt);
  }
  assert.equal(applyRaffleCheckout(state, checkout, mail.receivedAt), 2);
  assert.equal(applyRaffleCheckout(state, checkout, mail.receivedAt), 0);
  assert.ok(state.allocations.filter(unit => unit.sourceId === "other").every(unit => unit.status === "available"));
});

test("raffle tracking only binds the buyer's exact paid item, verified order number and shipment", async () => {
  const { claimRaffleTracking, raffleTrackingForAccount, applyRaffleTrackingEvidence } = await import("../raffle-item-tracking.js");
  const earlier = Date.now() - 10000;
  const state = {
    orders: [{ id: "paid-a", accountId: "buyer", status: "paid", paidAt: earlier,
      lines: [{ productId: "one", sku: "1012438500", name: "One Piece Box", allocationIds: ["unit"] }] }],
    allocations: [{ id: "unit", orderId: "paid-a", productId: "one", status: "sold", source: "linked-imap", sourceId: "win" }],
    wins: [{ id: "win", recipientEmail: "winner@example.test", retailer: "Target" }]
  };
  assert.throws(() => claimRaffleTracking(state, "other", "unit", "123456789"), /not found/);
  claimRaffleTracking(state, "buyer", "unit", "123456789");
  const receipt = { orderNumber: "123456789", recipientEmail: "winner@example.test", retailer: "Target",
    productId: "one", quantity: 1, receivedAt: earlier + 1000 };
  const shipment = { ...receipt, status: "shipped", trackingUrl: "https://www.ups.com/track", receivedAt: earlier + 2000 };
  for (const unrelated of [
    { ...receipt, orderNumber: "987654321" }, { ...receipt, productId: "another" },
    { ...receipt, recipientEmail: "someone@example.test" }, { ...receipt, receivedAt: earlier - 1000 },
    shipment
  ]) assert.equal(applyRaffleTrackingEvidence(state, [unrelated]), 0);
  assert.equal(applyRaffleTrackingEvidence(state, [receipt, shipment]), 2);
  const [item] = raffleTrackingForAccount(state, "buyer");
  assert.equal(item.status, "shipped");
  assert.equal(item.trackingUrl, shipment.trackingUrl);
  assert.equal(item.recipientEmail, undefined);
  assert.deepEqual(raffleTrackingForAccount(state, "other"), []);
  assert.equal(applyRaffleTrackingEvidence(state, [receipt, shipment]), 0);
});

test("raffle shipment parsing requires the exact packaged product and rejects multiple tracking numbers", async () => {
  const { identifyRaffleShipment } = await import("../raffle-shop-wins.js");
  const mail = { ...message, subject: "Your order shipped - Order #123456789",
    recipientEmail: "winner@example.test", messageId: "<shipment@target.com>",
    text: "Elite Trainer Box\nQty: 1\nUPS\nTracking number: 1Z1234567890123456" };
  const [shipment] = identifyRaffleShipment(mail, [product]);
  assert.equal(shipment.orderNumber, "123456789");
  assert.equal(shipment.productId, product.id);
  assert.equal(shipment.status, "shipped");
  assert.match(shipment.trackingUrl, /ups\.com/);
  const [delivered] = identifyRaffleShipment({
    ...mail, subject: "Your order was delivered - Order #123456789",
    text: "Elite Trainer Box\nQty: 1"
  }, [product]);
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.productId, product.id);
  assert.deepEqual(identifyRaffleShipment({
    ...mail, subject: "Fwd: " + mail.subject
  }, [product]), []);

  assert.deepEqual(identifyRaffleShipment({
    ...mail, text: mail.text + "\nTracking number: 1Z9999999999999999"
  }, [product]), []);
  assert.deepEqual(identifyRaffleShipment({
    ...mail, text: mail.text.replace("Elite Trainer Box", "Unrelated product") + "\nhttps://www.target.com/p/-/A-94888888"
  }, [product]), []);
});

test("automatic tracking links only one exact, in-window retailer receipt", async () => {
  const { autoLinkRaffleTracking, applyRaffleTrackingEvidence } = await import("../raffle-item-tracking.js");
  const paidAt = Date.now() - 30000;
  const state = {
    orders: [{ id:"paid", accountId:"buyer", status:"paid", paidAt, phraseDeliveredIds:["unit"],
      lines:[{ productId:"sku-a", sku:"12345678", allocationIds:["unit"] }] }],
    wins: [{ id:"win", retailer:"Target", recipientEmail:"winner@example.test",
      expiresAt:new Date(paidAt + 60000).toISOString() }],
    allocations: [{ id:"unit", productId:"sku-a", orderId:"paid", source:"linked-imap", sourceId:"win", status:"sold" }]
  };
  const receipt = { retailer:"Target", recipientEmail:"winner@example.test", productId:"sku-a",
    orderNumber:"123456789", quantity:1, verifiedLineItem:true, receivedAt:paidAt + 1000 };
  for (const unrelated of [{ ...receipt, receivedAt:paidAt - 1 }, { ...receipt, receivedAt:paidAt + 60000 },
    { ...receipt, productId:"other" }, { ...receipt, recipientEmail:"other@example.test" }, { ...receipt, quantity:2 }]) {
    assert.equal(autoLinkRaffleTracking(state, [unrelated]), 0);
  }
  assert.equal(autoLinkRaffleTracking(state, [receipt, { ...receipt, orderNumber:"999999999" }]), 0);
  assert.equal(autoLinkRaffleTracking(state, [receipt, receipt]), 1);
  assert.equal(applyRaffleTrackingEvidence(state, [receipt]), 1);
  assert.equal(autoLinkRaffleTracking(state, [{ ...receipt, orderNumber:"999999999" }]), 0);
  assert.equal(state.allocations[0].raffleTracking.orderNumber, "123456789");
});
