import { normalizeDeliveryDay } from "./cutoffs.js";

const WORD_NUMBERS = Object.freeze({
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
});

export function extractDeliveryDayFromText(rawText) {
  const text = String(rawText ?? "");
  const match = text.match(/\b(tues(?:day)?|tue|thurs(?:day)?|thur|thu|sat(?:urday)?)\b/i);
  return match ? normalizeDeliveryDay(match[1]) : "";
}

export function extractSubscriptionId(rawText, order, payload = {}) {
  const fromPayload = typeof payload.subscription_id === "string" ? payload.subscription_id.trim() : "";
  if (fromPayload) return fromPayload;

  const fromOrder = typeof order?.subscription_id === "string" ? order.subscription_id.trim() : "";
  if (fromOrder) return fromOrder;

  const text = String(rawText ?? "");
  const subToken = text.match(/\b(sub[-_][A-Za-z0-9][A-Za-z0-9_-]*)\b/i);
  if (subToken) return subToken[1];

  const explicit = text.match(/\bsubscription(?:\s+id|\s+number|\s+#)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)\b/i);
  if (explicit) return explicit[1];

  return "";
}

export function extractIsoWeekFromText(rawText) {
  const match = String(rawText ?? "").match(/\b(\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3]))\b/i);
  return match ? match[1].toUpperCase() : "";
}

export function extractPauseWeeksFromText(rawText) {
  const text = String(rawText ?? "").toLowerCase();
  const numMatch = text.match(/\bfor\s+(\d+|one|two|three|four|five|six|seven|eight)\s+weeks?\b/);
  if (!numMatch) return 0;
  const raw = numMatch[1];
  if (/^\d+$/.test(raw)) return Math.max(1, Number(raw));
  return WORD_NUMBERS[raw] ?? 0;
}

function cleanAddressCandidate(raw) {
  let addr = String(raw ?? "")
    .replace(/^[\s:,-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  addr = addr
    .replace(/\s+(?:instead|please|pls|thanks|thank you|cheers|asap|if possible|when you can|from now on|for (?:my )?(?:next|upcoming|tuesday|thursday|saturday)\b.*|starting\b.*|from next week.*)\.?$/i, "")
    .replace(/[.,;!?]+$/, "")
    .trim();
  if (addr.length < 4) return "";
  if (!/\d/.test(addr) && addr.split(/\s+/).length < 2) return "";
  return addr;
}

const ADDR_VALUE = "((?:[^!?\\n]|\\.(?!\\s|$))+?)(?=[!?]|\\.(?:\\s|$)|$)";

export function extractNewAddressFromText(rawText) {
  // Keep single-line newlines collapsed while preserving abbreviations like "St.", "Apt.", "No.".
  const text = String(rawText ?? "")
    .replace(/\r?\n+/g, ", ")
    .replace(/,\s*,+/g, ", ")
    .replace(/\s+/g, " ")
    .trim();

  // Protect common street/address abbreviations before sentence-boundary matching.
  const abbrRe = /\b(st|rd|ave|blvd|dr|ln|no|apt|ste|fl|mt|sq|pl|ct|mr|mrs|ms|co)\./gi;
  const protectedText = text.replace(abbrRe, "$1\u0000");

  const patterns = [
    new RegExp(`\\b(?:new\\s+(?:delivery\\s+|shipping\\s+)?address|delivery\\s+address|shipping\\s+address|address\\s+change|update\\s+address|change\\s+address|address)\\s*(?:is|to|:)\\s*${ADDR_VALUE}`, "i"),
    new RegExp(`\\b(?:chang(?:e|ed|ing)|updat(?:e|ed|ing)|mov(?:e|ed|ing)|set(?:ting)?|switch(?:ed|ing)?|re-?rout(?:e|ed|ing)|redirect(?:ed|ing)?)\\b[^!?]{0,60}\\b(?:address|delivery)\\b[^!?]{0,60}\\b(?:to|at)(?:\\s*:\\s*|\\s+)${ADDR_VALUE}`, "i"),
    new RegExp(`\\b(?:chang(?:e|ed|ing)|updat(?:e|ed|ing)|mov(?:e|ed|ing))\\b[^!?]{0,30}\\bfrom\\b[^!?]{1,60}\\bto(?:\\s*:\\s*|\\s+)${ADDR_VALUE}`, "i"),
    new RegExp(`\\b(?:i(?:'ve| have)|we(?:'ve| have)|our\\s+office)?\\s*(?:moved|moving)\\s+to(?:\\s*:\\s*|\\s+)${ADDR_VALUE}`, "i"),
    new RegExp(`\\b(?:deliver|send|ship|drop(?:\\s+off)?|re-?route|redirect)\\b[^!?]{0,45}\\b(?:to|at)(?:\\s*:\\s*|\\s+)${ADDR_VALUE}`, "i"),
  ];
  for (const re of patterns) {
    const match = protectedText.match(re);
    if (match) {
      const restored = match[1].replace(/\u0000/g, ".");
      const cleaned = cleanAddressCandidate(restored);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function cleanMealPhrase(raw) {
  return String(raw ?? "")
    .replace(/^(?:the|my|a|an|one)\s+/i, "")
    .replace(/\s+(?:meal|dish|box|please|pls|thanks|thank you|instead|on my .*|for (?:my )?(?:tuesday|thursday|saturday|next).*)$/i, "")
    .replace(/\s+(?:meal|dish|box|please|pls|thanks|thank you|instead)$/i, "")
    .replace(/[.,;!?]+$/, "")
    .trim();
}

function collectKnownMeals(order, subscription) {
  const items = new Map();
  if (Array.isArray(order?.lines)) {
    for (const line of order.lines) {
      if (!line || (line.kind !== "meal" && line.kind !== "extra")) continue;
      const name = String(line.item ?? "").trim();
      if (!name || name.toLowerCase() === "meal") continue;
      const key = name.toLowerCase();
      const existing = items.get(key) ?? { item: name, allergens: [] };
      if (Array.isArray(line.allergens)) {
        for (const a of line.allergens) {
          const clean = String(a).trim();
          if (clean && !existing.allergens.some((x) => x.toLowerCase() === clean.toLowerCase())) {
            existing.allergens.push(clean);
          }
        }
      }
      items.set(key, existing);
    }
  }
  if (Array.isArray(subscription?.meals)) {
    for (const entry of subscription.meals) {
      const isObj = entry && typeof entry === "object";
      const name = String(isObj ? (entry.item ?? entry.name ?? "") : entry ?? "").trim();
      if (!name || name.toLowerCase() === "meal") continue;
      const key = name.toLowerCase();
      const existing = items.get(key) ?? { item: name, allergens: [] };
      if (isObj && Array.isArray(entry.allergens)) {
        for (const a of entry.allergens) {
          const clean = String(a).trim();
          if (clean && !existing.allergens.some((x) => x.toLowerCase() === clean.toLowerCase())) {
            existing.allergens.push(clean);
          }
        }
      }
      items.set(key, existing);
    }
  }
  return [...items.values()].sort((a, b) => b.item.length - a.item.length);
}

export function extractSwapTargetMeal(rawText, order, subscription) {
  const text = String(rawText ?? "").replace(/\r?\n/g, " ").trim();
  const known = collectKnownMeals(order, subscription);

  const clausePatterns = [
    /\b(?:swap|replace|switch|trade|change)\b[^.!?\n]{0,60}?\b(?:for|to|into|with)\s+([^.!?\n]+)/i,
    /\b(?:swap|switch|change)\s+(?:to|into)\s+([^.!?\n]+)/i,
  ];
  let targetClause = "";
  for (const re of clausePatterns) {
    const match = text.match(re);
    if (match) {
      targetClause = match[1].trim();
      break;
    }
  }

  const lowerClause = targetClause.toLowerCase();
  if (lowerClause) {
    const inClause = known.find((m) => lowerClause.includes(m.item.toLowerCase()));
    if (inClause) return inClause;
  }

  const lowerText = text.toLowerCase();
  const inText = known.find((m) => lowerText.includes(m.item.toLowerCase()));
  if (inText && !targetClause) return inText;

  if (targetClause) {
    const cleaned = cleanMealPhrase(targetClause);
    if (cleaned) {
      const exactKnown = known.find((m) => m.item.toLowerCase() === cleaned.toLowerCase());
      return exactKnown ?? { item: cleaned, allergens: [] };
    }
  }
  return inText ?? null;
}

export function checkAllergenConflict({ targetMeal, order, subscription }) {
  const declared = Array.isArray(subscription?.allergens)
    ? subscription.allergens.map((a) => String(a).trim()).filter(Boolean)
    : [];
  if (declared.length === 0 || !targetMeal) {
    return { blocked: false, conflicts: [] };
  }

  const declaredMap = new Map(declared.map((a) => [a.toLowerCase(), a]));
  const mealAllergens = new Set();
  if (Array.isArray(targetMeal.allergens)) {
    for (const a of targetMeal.allergens) {
      const clean = String(a).trim().toLowerCase();
      if (clean) mealAllergens.add(clean);
    }
  }

  const targetLower = String(targetMeal.item ?? "").trim().toLowerCase();
  if (targetLower && Array.isArray(order?.lines)) {
    for (const line of order.lines) {
      if (String(line?.item ?? "").trim().toLowerCase() !== targetLower) continue;
      if (Array.isArray(line.allergens)) {
        for (const a of line.allergens) {
          const clean = String(a).trim().toLowerCase();
          if (clean) mealAllergens.add(clean);
        }
      }
    }
  }

  const conflicts = [];
  for (const allergenLower of mealAllergens) {
    if (declaredMap.has(allergenLower)) {
      conflicts.push(declaredMap.get(allergenLower));
    }
  }
  return { blocked: conflicts.length > 0, conflicts };
}
