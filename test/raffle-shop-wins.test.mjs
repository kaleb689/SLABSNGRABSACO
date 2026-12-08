import assert from "node:assert/strict";
import test from "node:test";
import { approveRaffleWin, identifyRaffleWin } from "../raffle-shop-wins.js";

const receivedAt = Date.parse("2026-12-07T21:00:00Z");
const product = { id: "box", sku: "94888888", name: "Elite Trainer Box", retailer: "Target" };
const message = { subject: "You were selected in the Target raffle", sender: "orders@notice.target.com", receivedAt,
  text: "Product: Elite Trainer Box\nTCIN: 94888888" };

test("linked mail detects explicit retailer wins and extracts product and SKU", () => {
  assert.deepEqual(identifyRaffleWin(message, [product]), {
    retailer: "Target", productIds: ["box"], sku: "94888888", item: "Elite Trainer Box",
    receivedAt, expiresAt: "2026-12-08T16:00:00.000Z"
  });
  assert.equal(identifyRaffleWin({ ...message, subject: "You were not selected", text: "Raffle result" }, [product]), null);
  assert.equal(identifyRaffleWin({ ...message, subject: "You joined the raffle" }, [product]), null);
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
