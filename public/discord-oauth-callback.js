// Runs on the same-origin return page, where the site's script policy allows external files.
try {
  const payload = JSON.parse(document.getElementById("discord-callback-payload")?.textContent || "{}");
  // Same-tab raffle verification: hand the result back via session storage.
  // Only resume a matching, live flow and allow only the raffle shop path.
  let returnTo;
  try {
    const key = "sng-raffle-discord-return";
    const pending = JSON.parse(sessionStorage.getItem(key) || "null");
    if (pending?.flow && (pending.flow === payload.checkoutFlow || (!payload.checkoutFlow && payload.error)) &&
        typeof pending.returnTo === "string") {
      const url = new URL(pending.returnTo, location.origin);
      if (url.origin === location.origin && url.pathname === "/target-raffle-club.html") {
        const result = pending.expiresAt > Date.now() && pending.flow === payload.checkoutFlow ? payload :
          { type: "slabsngrabsaco-discord", checkoutFlow: pending.flow, error: "Discord verification expired. Please try again." };
        sessionStorage.setItem(key, JSON.stringify({ ...pending, expiresAt: Date.now() + 60000, result }));
        returnTo = url.href;
      }
    }
  } catch {}
  if (returnTo) {
    location.replace(returnTo);
  } else {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(payload.checkoutFlow ? "raffle-discord-" + payload.checkoutFlow : "slabsngrabsaco-discord-connection");
      channel.postMessage(payload);
      channel.close();
    }
    window.close();
    const message = document.getElementById("discord-callback-message");
    if (message) message.textContent = "Discord verification finished. You can close this tab and return to SLABSNGRABSACO.";
  }
} catch {
  const message = document.getElementById("discord-callback-message");
  if (message) message.textContent = "Please close this tab and return to SLABSNGRABSACO.";
}
