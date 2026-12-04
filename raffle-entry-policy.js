// A drawing submission is not a retailer purchase, even with a green embed.
const SOURCE_ID = /^discord:\d{17,22}:\d{17,22}$/;
const ENTRY = /\b(?:joined|entered|submitted(?:\s+an?\s+entry\s+(?:for|to|in))?)\s+(?:the\s+|an?\s+)?(?:raffle|drawing|draw)\b|\b(?:raffle|drawing|draw)[ _-]+entr(?:y|ies)(?:\s+(?:submitted|placed|received|accepted|confirmed|successful|complete[d]?))?\b|\b(?:entry|registration)\s+(?:submitted|placed|received|accepted|confirmed|successful|complete[d]?)\s+(?:for|in|into)\s+(?:the\s+|an?\s+)?(?:raffle|drawing|draw)\b/i;
const OUTCOME = /\b(?:won|winner\s+of)\s+(?:the\s+|an?\s+)?(?:raffle|drawing|draw)\b|\b(?:raffle|drawing|draw)\s+(?:entry\s+)?(?:won|winner|win)\b|\b(?:selected|chosen)\s+as\s+(?:the\s+|a\s+)?winner\b|\b(?:order\s+(?:placed|confirmed|completed)|placed\s+(?:an?\s+)?order)\b/i;
const clean = value => String(value ?? "").replace(/[*_\x60~|\u200b-\u200d\ufeff]/g, " ").replace(/\s+/g, " ").trim();
export function isRaffleEntryText(value) {
  const text = clean(value);
  return ENTRY.test(text) && !OUTCOME.test(text);
}

export function isRaffleEntryDiscordMessage(message) {
  const embeds = Array.isArray(message?.embeds) ? message.embeds : [];
  // Prefer event labels; product names are not event labels. Explicit wins
  // and actual order confirmations must not be mistaken for entry submissions.
  const labels = [message?.content, ...embeds.flatMap(embed => [
    embed?.title, embed?.author?.name,
    ...(Array.isArray(embed?.fields) ? embed.fields : []).filter(field =>
      /^(?:status|event(?: type)?|action|result|checkout status|order status)$/i.test(clean(field?.name).replace(/:$/, "")))
      .map(field => field?.value)
  ])];
  if (labels.some(isRaffleEntryText)) return true;
  if (labels.some(label => OUTCOME.test(clean(label)))) return false;
  return embeds.some(embed => [embed?.description, embed?.footer?.text,
    ...(Array.isArray(embed?.fields) ? embed.fields : []).map(field =>
      clean(field?.name) + ": " + clean(field?.value))].some(isRaffleEntryText));
}

export function raffleRecordSourceIds(record) {
  return [...new Set([record?.id, ...(Array.isArray(record?.sourceIds) ? record.sourceIds : [])]
    .map(String).filter(id => SOURCE_ID.test(id)))];
}

// The older parser did not preserve event headings. Only explicit labels on a
// single-source legacy record are sufficient to identify it without Discord.
export function legacyRaffleEntryIds(records) {
  return (Array.isArray(records) ? records : []).flatMap(record => {
    const ids = raffleRecordSourceIds(record);
    if (ids.length !== 1) return [];
    return [record?.title, record?.description, record?.message, record?.content,
      record?.status, record?.eventType, record?.productName,
      ...(Array.isArray(record?.items) ? record.items.map(item => item?.name) : [])
    ].some(isRaffleEntryText) ? ids : [];
  });
}

// Drop only entry-only records. If an entry and a legitimate checkout were
// merged, retain the other source IDs, order data, and original attribution.
export function retractRaffleEntryRecords(records, excludedIds) {
  const excluded = new Set(excludedIds || []);
  const affected = new Set();
  let removed = 0, repaired = 0;
  const kept = (Array.isArray(records) ? records : []).flatMap(record => {
    const ids = raffleRecordSourceIds(record);
    if (!ids.some(id => excluded.has(id))) return [record];
    if (record.customerAccountId) affected.add(String(record.customerAccountId));
    const remaining = ids.filter(id => !excluded.has(id));
    if (!remaining.length) { removed++; return []; }
    repaired++;
    return [{...record, id: remaining.includes(record.id) ? record.id : remaining[0], sourceIds: remaining}];
  });
  return {records: kept, removed, repaired, affectedAccountIds: [...affected]};
}

const ORDER_KINDS = new Set(["order_confirmed", "order_review_hold", "order_cancelled", "shipping_update"]);
export function isRaffleEntryNotice(notice, excludedIds = [], orderKey = null) {
  if (!notice || typeof notice !== "object") return false;
  if ([notice.kind, notice.eventType, notice.title].some(isRaffleEntryText)) return true;
  if (!ORDER_KINDS.has(notice.kind)) return false;
  if (isRaffleEntryText(notice.message)) return true;
  const key = String(orderKey || notice.orderKey || "");
  const match = key.match(/(?:^|:)(discord:\d{17,22}:\d{17,22})$/);
  return Boolean(match && (excludedIds instanceof Set ? excludedIds.has(match[1]) : excludedIds.includes(match[1])));
}
