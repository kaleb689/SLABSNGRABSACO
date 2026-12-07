export const byId = id => document.getElementById(id);
export const money = cents => "$" + (cents / 100).toFixed(2);
export const easternDate = value => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short"
}).format(new Date(value)) + " ET";
export const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};
export const action = (label, handler) => {
  const button = node("button", label, "secondary");
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
};
export const link = (label, href) => {
  const anchor = node("a", label, "button secondary");
  anchor.href = href;
  return anchor;
};
export async function request(url, method = "GET", data) {
  const response = await fetch(url, { method, cache: "no-store",
    ...(method !== "GET" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data ?? {}) } : {}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || "The request could not be completed."), { status: response.status });
  return result;
}
