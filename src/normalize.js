import { getEffectiveCutoffs } from "./cutoffs.js";

/**
 * Exact WORLD_DATA.md shape readers.
 * helpdesk_get_ticket: { merged_into: "", replies: 0, text: "...", ticket: { id, customer, order_id, channel, kind, text, status }, ticket_id: "..." }
 * orders_get: { order: { id, customer, total, delivered_at, tz, final_sale, gift_card, address, lines?: [...] } }
 */

export function normalizeTicket(res) {
  if (!res || typeof res !== "object") return null;
  const nested = res.ticket && typeof res.ticket === "object" ? res.ticket : null;
  const ticketId = String(res.ticket_id ?? nested?.id ?? "").trim();
  if (!ticketId) return null;

  // C-5: merged_into sits at the TOP level beside the nested ticket object ("" when not merged).
  const mergedInto = typeof res.merged_into === "string" ? res.merged_into.trim() : "";
  const topText = typeof res.text === "string" ? res.text : "";
  const nestedText = typeof nested?.text === "string" ? nested.text : "";
  const text = topText.trim() !== "" ? topText : nestedText;

  return {
    ticket_id: ticketId,
    merged_into: mergedInto,
    replies: typeof res.replies === "number" ? res.replies : 0,
    text,
    customer: String(nested?.customer ?? "").trim(),
    order_id: String(nested?.order_id ?? "").trim(),
    channel: String(nested?.channel ?? "").trim(),
    kind: String(nested?.kind ?? "").trim(),
    status: String(nested?.status ?? "open").trim(),
    created_at: typeof nested?.created_at === "string" ? nested.created_at : "",
    attachments: Array.isArray(res.attachments)
      ? res.attachments
      : (Array.isArray(nested?.attachments) ? nested.attachments : []),
    photos: Array.isArray(res.photos)
      ? res.photos
      : (Array.isArray(nested?.photos) ? nested.photos : []),
    images: Array.isArray(res.images)
      ? res.images
      : (Array.isArray(nested?.images) ? nested.images : []),
    media: Array.isArray(res.media)
      ? res.media
      : (Array.isArray(nested?.media) ? nested.media : []),
    has_photo:
      res.has_photo === true ||
      nested?.has_photo === true ||
      res.photo === true ||
      nested?.photo === true ||
      res.photo_attached === true ||
      nested?.photo_attached === true ||
      res.has_image === true ||
      nested?.has_image === true,
    photo_url: typeof res.photo_url === "string"
      ? res.photo_url
      : (typeof nested?.photo_url === "string" ? nested.photo_url : ""),
    image_url: typeof res.image_url === "string"
      ? res.image_url
      : (typeof nested?.image_url === "string" ? nested.image_url : ""),
    evidence: typeof res.evidence === "string"
      ? res.evidence
      : (typeof nested?.evidence === "string" ? nested.evidence : ""),
  };
}

export function normalizePayments(res) {
  if (!res || typeof res !== "object") return null;
  const p = res.payment && typeof res.payment === "object" ? res.payment : res;
  const remaining = p.remaining;
  const paid = p.paid;
  const refunded = p.refunded;
  const credited = p.credited;
  return {
    order_id: String(p.order_id ?? "").trim(),
    paid: Number.isInteger(paid) ? paid : null,
    refunded: Number.isInteger(refunded) ? refunded : null,
    credited: Number.isInteger(credited) ? credited : null,
    remaining: Number.isInteger(remaining) ? remaining : null,
  };
}

export function normalizeOrder(res) {
  if (!res || typeof res !== "object") return null;
  const order = res.order && typeof res.order === "object" ? res.order : null;
  if (!order || !order.id) return null;

  // C-4: orders have no subscription_id, and some orders have no lines array at all.
  const lines = Array.isArray(order.lines) ? order.lines : null;
  return {
    id: String(order.id).trim(),
    customer: String(order.customer ?? "").trim(),
    total: Number.isInteger(order.total) ? order.total : Number(order.total ?? 0),
    delivered_at: String(order.delivered_at ?? ""),
    tz: String(order.tz ?? "Europe/Dublin"),
    final_sale: Boolean(order.final_sale),
    gift_card: Boolean(order.gift_card),
    address: String(order.address ?? ""),
    subscription_id: typeof order.subscription_id === "string" ? order.subscription_id.trim() : "",
    lines,
    hasLines: Boolean(lines && lines.length > 0),
  };
}

export function normalizeSubscription(res) {
  if (!res || typeof res !== "object") return null;
  const sub = res.subscription && typeof res.subscription === "object" ? res.subscription : res;
  const allergens = Array.isArray(sub.allergens)
    ? sub.allergens.map((a) => String(a ?? "").trim()).filter(Boolean)
    : [];
  const meals = Array.isArray(sub.meals) ? sub.meals : [];
  return {
    subscription_id: String(sub.id ?? sub.subscription_id ?? res.subscription_id ?? "").trim(),
    customer: String(sub.customer ?? "").trim(),
    status: String(sub.status ?? "").trim(),
    delivery_day: String(sub.delivery_day ?? "").trim(),
    allergens,
    meals,
  };
}

export function normalizeIdList(res, keys = ["ticket_ids", "order_ids", "ids", "tickets", "orders", "results"]) {
  if (Array.isArray(res)) {
    return res.map((x) => (typeof x === "string" ? x : x?.id ?? x?.ticket_id ?? x?.order_id ?? "")).filter(Boolean);
  }
  if (!res || typeof res !== "object") return [];
  for (const key of keys) {
    if (Array.isArray(res[key])) {
      return res[key]
        .map((x) => (typeof x === "string" ? x : x?.id ?? x?.ticket_id ?? x?.order_id ?? ""))
        .filter(Boolean);
    }
  }
  return [];
}

export function normalizePolicyList(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.pages)) return res.pages;
  if (Array.isArray(res?.policies)) return res.policies;
  if (Array.isArray(res?.policy_pages)) return res.policy_pages;
  if (Array.isArray(res?.items)) return res.items;
  if (Array.isArray(res?.results)) return res.results;
  return [];
}

export function isTicketIdEarlier(a, b) {
  const ma = String(a).match(/^([A-Za-z_-]+)(\d+)$/);
  const mb = String(b).match(/^([A-Za-z_-]+)(\d+)$/);
  if (ma && mb && ma[1].toLowerCase() === mb[1].toLowerCase()) {
    const na = Number(ma[2]);
    const nb = Number(mb[2]);
    if (na !== nb) return na < nb;
  }
  return String(a).localeCompare(String(b)) < 0;
}

export function compareTicketOrder(a, b) {
  if (a.created_at && b.created_at && a.created_at !== b.created_at) {
    return a.created_at.localeCompare(b.created_at);
  }
  if (isTicketIdEarlier(a.ticket_id, b.ticket_id)) return -1;
  if (isTicketIdEarlier(b.ticket_id, a.ticket_id)) return 1;
  return 0;
}

export function formatCutoffsSummary(cutoffsRes) {
  const { tz, cutoffs } = getEffectiveCutoffs(cutoffsRes);
  if (!cutoffs || typeof cutoffs !== "object") {
    return `Tuesday boxes close Sunday 18:00, Thursday boxes close Tuesday 12:00, and Saturday boxes close Thursday 18:00 (${tz}).`;
  }
  const parts = [];
  if (cutoffs.tue) parts.push(`Tuesday boxes close ${cutoffs.tue}`);
  if (cutoffs.thu) parts.push(`Thursday boxes close ${cutoffs.thu}`);
  if (cutoffs.sat) parts.push(`Saturday boxes close ${cutoffs.sat}`);
  return `${parts.join(", ")} (${tz}). Changes after cutoff apply to the following week.`;
}
