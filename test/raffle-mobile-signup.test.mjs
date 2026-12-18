import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const callback = readFileSync(new URL("../public/discord-oauth-callback.js", import.meta.url), "utf8");
const page = readFileSync(new URL("../public/target-raffle-club-page.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/target-raffle-club.html", import.meta.url), "utf8");
const key = "sng-raffle-discord-return";
const origin = "https://example.com";
const flow = "test-flow";
const payload = { type: "slabsngrabsaco-discord", checkoutFlow: flow, username: "example", ticket: "ticket" };
function runCallback(pending, result = payload) {
  const items = new Map(pending ? [[key, JSON.stringify(pending)]] : []);
  let destination, closed = false, posted;
  const location = { origin, replace(url) { destination = url; } };
  const window = { location, opener: { closed: false, postMessage(value) { posted = value; } }, close() { closed = true; } };
  vm.runInNewContext(callback, { window, location, URL, Date, JSON,
    sessionStorage: { getItem: k => items.get(k), setItem: (k,v) => items.set(k,v) },
    document: { getElementById: id => id === "discord-callback-payload" ? { textContent: JSON.stringify(result) } : {} }
  });
  return { destination, closed, posted, pending: JSON.parse(items.get(key) || "null") };
}
test("same-tab Discord signup returns to original raffle cart without ticket in URL", () => {
  const pending = { flow, mode: "signup", returnTo: "/target-raffle-club.html?checkout=cart-id", expiresAt: Date.now() + 60000 };
  const result = runCallback(pending);
  assert.equal(result.destination, origin + pending.returnTo);
  assert.equal(result.pending.result.ticket, "ticket");
  assert.equal(result.closed, false);
  assert.equal(result.posted, undefined);
});
test("unrelated OAuth flow and external redirect never navigate the tab", () => {
  for (const pending of [
    { flow: "another-flow", returnTo: "/target-raffle-club.html", expiresAt: Date.now() + 60000 },
    { flow, returnTo: "https://evil.example/target-raffle-club.html", expiresAt: Date.now() + 60000 }
  ]) {
    const result = runCallback(pending);
    assert.equal(result.destination, undefined);
    assert.equal(result.closed, true);
    assert.equal(result.posted.ticket, "ticket");
  }
});
test("expired flow returns a retry error, never a ticket", () => {
  const result = runCallback({ flow, mode: "signup", returnTo: "/target-raffle-club.html?checkout=cart-id", expiresAt: Date.now() - 1000 });
  assert.equal(result.pending.result.ticket, undefined);
  assert.match(result.pending.result.error, /expired/);
  assert.equal(result.destination, origin + "/target-raffle-club.html?checkout=cart-id");
});
test("signup begins with Discord and preserves age, password and cart validation", () => {
  assert.match(html, /id="checkout-register" class="shop-form" hidden/);
  assert.match(html, /name="password"[^>]+minlength="12"/);
  assert.match(html, /name="age18Confirmed" type="checkbox" required/);
  assert.match(page, /discordVerificationTicket: discordCheckoutTicket/);
  assert.match(page, /raffleCheckout: checkoutLink/);
  assert.match(page, /sessionStorage.removeItem\(redirectStorageKey\)/);
  assert.match(page, /location.assign\(url\)/);
});
