import { DUBLIN_TZ } from "./config.js";

const DAY_NAME_TO_DOW = Object.freeze({
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
});

const DOW_TO_DELIVERY_KEY = Object.freeze({
  2: "tue",
  4: "thu",
  6: "sat",
});

const DELIVERY_KEY_TO_DOW = Object.freeze({
  tue: 2,
  thu: 4,
  sat: 6,
});

export const DELIVERY_DAY_LABELS = Object.freeze({
  tue: "Tuesday",
  thu: "Thursday",
  sat: "Saturday",
});

const DEFAULT_CUTOFF_SPECS = Object.freeze({
  tue: "sun 18:00",
  thu: "tue 12:00",
  sat: "thu 18:00",
});

const THU_CHANGE_ORDER_CUTOFF_SPEC = "tue 12:00";
const THU_CHANGE_ORDER_CUTOFF = Object.freeze({
  dow: 2,
  hour: 12,
  minute: 0,
  raw: THU_CHANGE_ORDER_CUTOFF_SPEC,
});

const ISO_WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;

export function normalizeDeliveryDay(value) {
  const token = String(value ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  const dow = DAY_NAME_TO_DOW[token];
  return dow !== undefined ? (DOW_TO_DELIVERY_KEY[dow] ?? "") : "";
}

export function getLocalParts(isoString, timeZone = DUBLIN_TZ) {
  const raw = String(isoString ?? "").trim();
  if (!raw) return null;

  // Handle naive local timestamps (e.g. "2026-03-06T17:00") directly in wall time.
  const naive = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/);
  if (naive) {
    const year = Number(naive[1]);
    const month = Number(naive[2]);
    const day = Number(naive[3]);
    const hour = Number(naive[4] ?? "0");
    const minute = Number(naive[5] ?? "0");
    const second = Number(naive[6] ?? "0");
    const ms = naive[7] ? Number(naive[7].padEnd(3, "0")) : 0;
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return { year, month, day, hour, minute, second, ms, dow, timeZone };
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;

  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = Object.create(null);
  for (const p of fmt.formatToParts(parsed)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour === "24" ? "0" : parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const ms = parsed.getUTCMilliseconds();
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, ms, dow, timeZone };
}

function addCalendarDays(parts, deltaDays) {
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
    dow: dt.getUTCDay(),
  };
}

function localTupleMs(parts) {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
    parts.ms ?? 0,
  );
}

export function formatIsoDate(parts) {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function formatLocalDateTime(parts) {
  const hh = String(parts.hour ?? 0).padStart(2, "0");
  const mm = String(parts.minute ?? 0).padStart(2, "0");
  return `${formatIsoDate(parts)} ${hh}:${mm}`;
}

export function getIsoWeek(parts) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day);
  const dow = new Date(target).getUTCDay() || 7; // Mon=1..Sun=7
  const thursday = new Date(target + (4 - dow) * 86400000);
  const isoYear = thursday.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const weekNum = Math.ceil(((thursday.getTime() - jan1) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(weekNum).padStart(2, "0")}`;
}

export function isValidIsoWeek(weekStr) {
  return ISO_WEEK_RE.test(String(weekStr ?? "").trim());
}

export function addIsoWeeks(weekStr, deltaWeeks) {
  const m = String(weekStr ?? "").trim().match(ISO_WEEK_RE);
  if (!m) return null;
  const isoYear = Number(m[1]);
  const week = Number(m[2]);
  // Jan 4 is always in ISO week 1.
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1Mon = Date.UTC(isoYear, 0, 4 - (jan4Dow - 1));
  const target = new Date(week1Mon + (week - 1 + deltaWeeks) * 7 * 86400000);
  return getIsoWeek({
    year: target.getUTCFullYear(),
    month: target.getUTCMonth() + 1,
    day: target.getUTCDate(),
  });
}

export function previousIsoWeekFromVirtualNow(virtualNow, timeZone = DUBLIN_TZ) {
  const local = getLocalParts(virtualNow, timeZone);
  if (!local) return null;
  return getIsoWeek(addCalendarDays(local, -7));
}

export function parseCutoffRule(spec) {
  const match = String(spec ?? "").trim().toLowerCase().match(/^([a-z]+)\s+(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const dow = DAY_NAME_TO_DOW[match[1]];
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (dow === undefined || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { dow, hour, minute, raw: String(spec).trim() };
}

export function parseCutoffsResponse(cutoffsRes) {
  const tz = typeof cutoffsRes?.tz === "string" && cutoffsRes.tz.trim()
    ? cutoffsRes.tz.trim()
    : DUBLIN_TZ;
  const rawMap = cutoffsRes?.cutoffs && typeof cutoffsRes.cutoffs === "object" ? cutoffsRes.cutoffs : {};
  const rules = {};
  for (const [k, v] of Object.entries(rawMap)) {
    const key = normalizeDeliveryDay(k);
    const rule = parseCutoffRule(v);
    if (key && rule) rules[key] = rule;
  }
  for (const [key, fallback] of Object.entries(DEFAULT_CUTOFF_SPECS)) {
    if (!rules[key]) rules[key] = parseCutoffRule(fallback);
  }
  return { tz, rules };
}

export function resolveTargetDeliveryDay({ mentionedDay, subscriptionDay, deliveredAt, tz = DUBLIN_TZ }) {
  const fromMention = normalizeDeliveryDay(mentionedDay);
  if (fromMention) return fromMention;
  const fromSub = normalizeDeliveryDay(subscriptionDay);
  if (fromSub) return fromSub;
  if (deliveredAt) {
    const parts = getLocalParts(deliveredAt, tz);
    if (parts && DOW_TO_DELIVERY_KEY[parts.dow]) {
      return DOW_TO_DELIVERY_KEY[parts.dow];
    }
  }
  return "tue";
}

function cutoffOffsetSeconds(targetDow, rule) {
  const daysBefore = ((targetDow - rule.dow + 7) % 7) || 7;
  return -daysBefore * 86400 + rule.hour * 3600 + rule.minute * 60;
}

function getEffectiveCutoffRuleForDay(dayKey, liveRule) {
  if (dayKey !== "thu") {
    return { rule: liveRule, changeOrderApplied: false };
  }
  const targetDow = DELIVERY_KEY_TO_DOW.thu;
  const liveOffset = cutoffOffsetSeconds(targetDow, liveRule);
  const changeOrderOffset = cutoffOffsetSeconds(targetDow, THU_CHANGE_ORDER_CUTOFF);
  if (changeOrderOffset < liveOffset) {
    return { rule: THU_CHANGE_ORDER_CUTOFF, changeOrderApplied: true };
  }
  return { rule: liveRule, changeOrderApplied: false };
}

export function getEffectiveCutoffs(cutoffsRes) {
  const { tz, rules } = parseCutoffsResponse(cutoffsRes);
  return {
    tz,
    cutoffs: {
      tue: getEffectiveCutoffRuleForDay("tue", rules.tue).rule.raw,
      thu: getEffectiveCutoffRuleForDay("thu", rules.thu).rule.raw,
      sat: getEffectiveCutoffRuleForDay("sat", rules.sat).rule.raw,
    },
  };
}

export function evaluateCutoff({ virtualNow, cutoffsRes, deliveryDay, deliveredAt = "" }) {
  const { tz, rules } = parseCutoffsResponse(cutoffsRes);
  const localNow = getLocalParts(virtualNow, tz);
  if (!localNow) {
    throw new Error(`Invalid virtual_now timestamp: ${virtualNow}`);
  }

  const dayKey = resolveTargetDeliveryDay({
    mentionedDay: deliveryDay,
    subscriptionDay: "",
    deliveredAt,
    tz,
  });
  const targetDow = DELIVERY_KEY_TO_DOW[dayKey];
  const liveRule = rules[dayKey];
  const { rule: effectiveRule, changeOrderApplied } = getEffectiveCutoffRuleForDay(dayKey, liveRule);

  let targetDate;
  if (deliveredAt) {
    const dParts = getLocalParts(deliveredAt, tz);
    if (dParts && dParts.dow === targetDow && localTupleMs(dParts) >= localTupleMs({ ...localNow, hour: 0, minute: 0, second: 0, ms: 0 })) {
      targetDate = { year: dParts.year, month: dParts.month, day: dParts.day, dow: dParts.dow };
    }
  }
  if (!targetDate) {
    const daysAhead = (targetDow - localNow.dow + 7) % 7;
    targetDate = addCalendarDays(localNow, daysAhead);
  }

  const daysBefore = ((targetDow - effectiveRule.dow + 7) % 7) || 7;
  const cutoffDate = addCalendarDays(targetDate, -daysBefore);
  const cutoffLocal = { ...cutoffDate, hour: effectiveRule.hour, minute: effectiveRule.minute, second: 0, ms: 0 };

  // BR-18: Thursday requests arriving strictly after Tuesday 12:00:00 Europe/Dublin roll to next week.
  // Tuesday and Saturday keep the existing boundary comparison.
  const isPostCutoff = dayKey === "thu"
    ? localTupleMs(localNow) > localTupleMs(cutoffLocal)
    : localTupleMs(localNow) >= localTupleMs(cutoffLocal);
  const effectiveDate = isPostCutoff ? addCalendarDays(targetDate, 7) : targetDate;
  const originalWeek = getIsoWeek(targetDate);
  const effectiveWeek = getIsoWeek(effectiveDate);

  return {
    deliveryDay: dayKey,
    deliveryDayLabel: DELIVERY_DAY_LABELS[dayKey],
    tz,
    cutoffSpec: effectiveRule.raw,
    liveCutoffSpec: liveRule.raw,
    cutoffLocalText: formatLocalDateTime(cutoffLocal),
    changeOrderApplied,
    isAfterOrAtCutoff: isPostCutoff,
    isPostCutoff,
    rolledOver: isPostCutoff,
    originalDate: formatIsoDate(targetDate),
    originalWeek,
    effectiveDate: formatIsoDate(effectiveDate),
    effectiveWeek,
  };
}
