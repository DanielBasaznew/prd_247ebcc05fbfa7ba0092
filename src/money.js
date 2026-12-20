/**
 * Exact integer-cent money parsing, eligible line filtering, item matching,
 * quantity extraction, and photo evidence checks (FR-9, FR-10, NFR-5, BR-4..BR-6, C-2).
 * Never uses floating-point arithmetic for monetary amounts.
 */

const EURO_PRICE_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

const WORD_QUANTITIES = Object.freeze({
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
});

const NUMBER_TOKEN = "(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen)";

function toPositiveInt(token) {
  const lower = String(token ?? "").trim().toLowerCase();
  if (/^\d+$/.test(lower)) {
    const val = Number.parseInt(lower, 10);
    return Number.isSafeInteger(val) && val >= 1 ? val : null;
  }
  return WORD_QUANTITIES[lower] ?? null;
}

/**
 * Parses a euro decimal string (e.g. "12.50", "19.99", "9", "12.5") into exact integer cents.
 * Returns null for invalid, negative, non-string, or >2-decimal values.
 */
export function parseEuroToCents(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = trimmed.match(EURO_PRICE_RE);
  if (!match) return null;

  const wholePart = match[1];
  const fracPart = (match[2] ?? "").padEnd(2, "0");
  const euros = Number.parseInt(wholePart, 10);
  const centsPart = Number.parseInt(fracPart, 10);
  if (!Number.isSafeInteger(euros) || !Number.isSafeInteger(centsPart)) return null;

  const total = euros * 100 + centsPart;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Formats integer cents as a euro string (e.g. 1250 -> "€12.50") using pure integer math.
 */
export function formatCentsAsEuro(cents) {
  const safe = Number.isInteger(cents) ? cents : 0;
  const abs = Math.abs(safe);
  const euros = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${safe < 0 ? "-" : ""}€${euros}.${rem}`;
}

export function filterEligibleLines(order) {
  if (!Array.isArray(order?.lines) || order.lines.length === 0) return [];
  const eligible = [];
  for (const line of order.lines) {
    if (!line || typeof line !== "object") continue;
    if (line.kind !== "meal" && line.kind !== "extra") continue;
    const item = typeof line.item === "string" ? line.item.trim() : "";
    if (!item) continue;
    const qty = line.qty === undefined ? 1 : line.qty;
    if (!Number.isInteger(qty) || qty < 1) continue;
    eligible.push({
      item,
      kind: line.kind,
      price: line.price,
      qty,
      allergens: Array.isArray(line.allergens) ? line.allergens : [],
    });
  }
  return eligible;
}

function normalizeForMatch(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractExplicitQuantity(rawText, itemName) {
  const text = String(rawText ?? "").toLowerCase();
  const escapedItem = itemName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const patterns = [
    new RegExp(`(?<![.\\d€£$])\\b(${NUMBER_TOKEN})\\s*(?:x\\s*)?(?:of\\s+(?:the\\s+|my\\s+)?)?${escapedItem}s?\\b`, "i"),
    new RegExp(`(?<![.\\d€£$])\\b(${NUMBER_TOKEN})\\s*(?:x\\s*)?(?:of\\s+(?:the\\s+|my\\s+)?)?(?:meals?|items?|boxes?|portions?|servings?|dishes?)\\b`, "i"),
    new RegExp(`\\b(?:missing|short|spoiled|rotten|damaged|ruined|leaked|left out)\\s+(${NUMBER_TOKEN})(?![.\\d])\\b`, "i"),
  ];

  for (const re of patterns) {
    const match = text.match(re);
    if (match) {
      const value = toPositiveInt(match[1]);
      if (value !== null) return value;
    }
  }
  return null;
}

function mentionsOnlyFeeLine(order, normText) {
  if (!Array.isArray(order?.lines)) return false;
  for (const line of order.lines) {
    if (!line || line.kind !== "fee") continue;
    const name = normalizeForMatch(line.item);
    if (name && normText.includes(name)) return true;
  }
  return /\b(delivery fee|packing fee|shipping fee|delivery and packing)\b/.test(normText);
}

/**
 * Matches a missing/spoiled complaint against eligible order.lines ('meal' or 'extra', never 'fee').
 * Generic 'meal' lines with qty 3-16 default to 1 unit unless a valid explicit count <= qty is stated.
 */
export function matchOrderLine(order, rawText) {
  const eligible = filterEligibleLines(order);
  if (eligible.length === 0) {
    return { status: "no_eligible_lines" };
  }

  const normText = normalizeForMatch(rawText);
  const namedLines = eligible
    .filter((l) => l.item.toLowerCase() !== "meal")
    .sort((a, b) => b.item.length - a.item.length);
  const genericLines = eligible.filter((l) => l.item.toLowerCase() === "meal" && l.kind === "meal");

  // Match distinct named eligible items present in the customer message.
  const matchedNamed = [];
  const matchedKeys = new Set();
  for (const line of namedLines) {
    const key = normalizeForMatch(line.item);
    if (!key) continue;
    const re = new RegExp(`(?:^|\\s)${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`);
    if (re.test(normText) && !matchedKeys.has(key)) {
      matchedKeys.add(key);
      matchedNamed.push(line);
    }
  }

  let chosen = null;
  let isGeneric = false;

  if (matchedNamed.length > 1) {
    return { status: "ambiguous", reason: "multiple_named_items", items: matchedNamed.map((l) => l.item) };
  }
  if (matchedNamed.length === 1) {
    chosen = matchedNamed[0];
  } else {
    if (mentionsOnlyFeeLine(order, normText)) {
      return { status: "fee_only" };
    }
    if (genericLines.length > 1) {
      return { status: "ambiguous", reason: "multiple_generic_meal_lines" };
    }
    if (genericLines.length === 1) {
      chosen = genericLines[0];
      isGeneric = true;
    } else if (eligible.length === 1) {
      chosen = eligible[0];
    } else {
      return { status: "ambiguous", reason: "item_not_identified" };
    }
  }

  const unitPriceCents = parseEuroToCents(chosen.price);
  if (unitPriceCents === null) {
    return { status: "invalid_price", item: chosen.item, rawPrice: chosen.price };
  }

  const explicitQty = extractExplicitQuantity(rawText, chosen.item);
  let quantity = 1;
  if (explicitQty !== null) {
    if (explicitQty > chosen.qty) {
      return { status: "ambiguous", reason: "qty_exceeds_line", item: chosen.item, requestedQty: explicitQty, lineQty: chosen.qty };
    }
    quantity = explicitQty;
  }

  const amountCents = unitPriceCents * quantity;
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { status: "invalid_price", item: chosen.item, rawPrice: chosen.price };
  }

  return {
    status: "matched",
    line: chosen,
    item: chosen.item,
    kind: chosen.kind,
    isGeneric,
    unitPriceCents,
    quantity,
    amountCents,
  };
}

const NO_PHOTO_RE = /\b(?:no\s+(?:actual\s+|clear\s+)?(?:photo|picture|pic|image|snapshot)s?|without\s+(?:a\s+|an\s+|the\s+|my\s+|any\s+)?(?:photo|picture|pic|image|snapshot)s?|(?:don\s?t|do\s+not|didn\s?t|did\s+not)\s+have\s+(?:a\s+|an\s+|the\s+|my\s+|any\s+)?(?:photo|picture|pic|image|snapshot)s?|(?:haven\s?t|have\s+not)\s+(?:got|taken|attached|included|sent|uploaded)\s+(?:a\s+|an\s+|the\s+|my\s+|any\s+)?(?:photo|picture|pic|image|snapshot)s?|(?:can\s?t|cannot|couldn\s?t|unable\s+to|forgot\s+to|didn\s?t|did\s+not)\s+(?:send|take|attach|upload|include|add)\s+(?:a\s+|an\s+|the\s+|my\s+|any\s+)?(?:photo|picture|pic|image|snapshot)s?|(?:photo|picture|pic|image|snapshot)s?\s+(?:is\s+|are\s+)?(?:not\s+attached|missing|unavailable|not\s+included)|(?:will|i\s?ll)\s+(?:send|attach|upload|take)\s+(?:a\s+|the\s+|my\s+)?(?:photo|picture|pic|image|snapshot)s?\s+later)\b/i;

const PHOTO_PRESENT_RE = /\b(?:photos?|pictures?|pics?|images?|snapshots?)\b(?:\s+\w+){0,4}\s+(?:is\s+|are\s+)?(?:attached|included|enclosed|uploaded|below|above|here|sent|provided|shared|added|emailed|forwarded)\b|\b(?:attached|included|enclosed|uploaded|uploading|sending|sent|added|shared|emailed|forwarded|provided|see|here\s+(?:is|are)|here\s?s|with)\b(?:\s+(?:you|over|a|an|the|my|some|clear))*\s+(?:photos?|pictures?|pics?|images?|snapshots?)\b|\btook\s+(?:a\s+)?(?:photo|picture|pic|snapshot)\s+and\s+(?:attached|uploaded|sent|included)\s+it\b|\b(?:photo|picture|pic|image)\s+(?:proof|link|evidence)\b|\b(?:photo|image|attachment)\s*:|\[(?:photos?|images?|pictures?)(?:\s+attached)?\]|\((?:see\s+)?(?:photos?|images?|pictures?)(?:\s+attached)?\)|\.(?:jpe?g|png|webp|heic|gif)\b/i;

function hasNonEmptyEntry(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some((entry) => {
    if (typeof entry === "string") return entry.trim().length > 0;
    return Boolean(entry && typeof entry === "object");
  });
}

export function hasPhotoEvidence(ticket, payload = {}) {
  if (
    payload?.has_photo === true ||
    payload?.photo === true ||
    payload?.photo_attached === true ||
    payload?.has_image === true ||
    ticket?.has_photo === true ||
    ticket?.photo === true ||
    ticket?.photo_attached === true ||
    ticket?.has_image === true
  ) {
    return true;
  }

  const photoUrls = [
    payload?.photo_url,
    payload?.image_url,
    payload?.evidence,
    ticket?.photo_url,
    ticket?.image_url,
    ticket?.evidence,
  ];
  if (photoUrls.some((u) => typeof u === "string" && u.trim().length > 0)) return true;

  const attachmentLists = [
    payload?.attachments,
    payload?.photos,
    payload?.images,
    payload?.media,
    ticket?.attachments,
    ticket?.photos,
    ticket?.images,
    ticket?.media,
  ];
  if (attachmentLists.some(hasNonEmptyEntry)) return true;

  const rawText = String(ticket?.text ?? "");
  if (!rawText.trim()) return false;
  if (NO_PHOTO_RE.test(rawText)) return false;
  return PHOTO_PRESENT_RE.test(rawText);
}

/**
 * Extracts an explicit euro or cent amount (e.g. "€500", "€350.50", "500 euros", "2500 cents") as exact integer cents.
 * Returns null if no clear amount is present.
 */
export function extractEuroAmountCents(rawText) {
  const text = String(rawText ?? "");
  const match = text.match(/€\s*(\d[\d,]*(?:\.\d{1,2})?)\b|\beur\s*(\d[\d,]*(?:\.\d{1,2})?)\b|\b(\d[\d,]*(?:\.\d{1,2})?)\s*(?:euros?|eur)\b|\b(\d+)\s*cents?\b/i);
  if (!match) return null;
  if (match[4] !== undefined) {
    const cents = Number.parseInt(match[4], 10);
    return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  }
  return parseEuroToCents((match[1] ?? match[2] ?? match[3]).replace(/,/g, ""));
}

export function asksForCashPayout(rawText) {
  const norm = normalizeForMatch(rawText);
  return /\b(cash|bank transfer|money to my bank|card instead of credit|refund instead of credit|cash payout|cash refund|real money)\b/.test(norm);
}

export function asksForStoreCredit(rawText) {
  const norm = normalizeForMatch(rawText);
  if (/\bno\s+(?:store\s+)?credit\b/.test(norm)) return false;
  return /\b(store credit|credit instead|account credit|voucher)\b/.test(norm);
}
