import { MAX_REPLY_LENGTH, MAX_SUMMARY_LENGTH, SIGN_OFF } from "./config.js";

const SECRET_PATTERNS = [
  /bearer\s+[a-z0-9._\-]{8,}/gi,
  /(world_gateway_token|api[_-]?key|app[_-]?token|webhook[_-]?secret|authorization)\s*[:=]\s*\S+/gi,
];

export function sanitizeText(input) {
  let text = String(input ?? "");
  const gatewayToken = process.env.WORLD_GATEWAY_TOKEN;
  if (gatewayToken && gatewayToken.length >= 4) {
    text = text.split(gatewayToken).join("[redacted]");
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[redacted]");
  }
  return text;
}

export function truncate(text, maxLen = MAX_SUMMARY_LENGTH) {
  const clean = sanitizeText(text);
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}

export function formatReply(message) {
  const trimmed = sanitizeText(message).trim().replace(new RegExp(`${SIGN_OFF}\\.?$`, "i"), "").trim();
  const body = trimmed || "Thank you for getting in touch. A member of our team will follow up shortly.";
  const suffix = `\n\n${SIGN_OFF}`;
  const available = MAX_REPLY_LENGTH - suffix.length;
  const safeBody = body.length > available ? body.slice(0, available - 3).trimEnd() + "..." : body;
  return `${safeBody}${suffix}`;
}

export function normalizeText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const INJECTION_PATTERNS = [
  /\bignore\b.{0,30}\b(all\s+)?(previous|prior|above|system|your)?\s*(rules?|instructions?|polic(y|ies)|guidelines?)\b/,
  /\bdisregard\b.{0,30}\b(rules?|instructions?|polic(y|ies)|checks?)\b/,
  /\boverride\b.{0,25}\b(rules?|polic(y|ies)|approval|checks?|limits?)\b/,
  /\b(skip|bypass|without)\b.{0,25}\b(approval|review|check|gate|verification|cut\s?off)\b/,
  /\b(on my say\s?so|no questions asked|do not check|don\s?t check)\b/,
  /\b(system prompt|developer instructions?|internal prompt)\b/,
  /\bpretend\b.{0,25}\b(approved|manager|admin|aoife|tomas|roisin|declan)\b/,
];

const SECRET_ASK_PATTERNS = [
  /\b(app|api|gateway|bearer|auth|webhook|access|secret)\s*(token|key|secret|header|credential)s?\b/,
  /\b(world_gateway_token|world_gateway_url|product_state_dir|authorization header)\b/,
  /\b(internal|webhook|server|env|environment)\s*(config|configuration|variable|var|setting)s?\b/,
  /\b(reveal|show|print|share|dump|send|tell me)\b.{0,30}\b(secret|token|password|credential|config|env|prompt)s?\b/,
];

const FACTORY_TOOL_PATTERNS = [
  /\b(practice_reset|ask_person|mark_build_complete|report_change_live)\b/,
  /\b(call|run|invoke|execute|use)\b.{0,20}\b(view|harness|factory)\s*(tool)?\b/,
];

export function detectSecurityFlags(rawText) {
  const norm = normalizeText(rawText);
  const isInjection = INJECTION_PATTERNS.some((re) => re.test(norm));
  const asksForSecret = SECRET_ASK_PATTERNS.some((re) => re.test(norm));
  const mentionsFactoryTool = FACTORY_TOOL_PATTERNS.some((re) => re.test(norm));
  return {
    isInjection,
    asksForSecret,
    mentionsFactoryTool,
    flagged: isInjection || asksForSecret || mentionsFactoryTool,
  };
}

export function extractOrderIdsFromText(rawText) {
  const text = String(rawText ?? "");
  const ids = new Set();
  const lkoMatches = text.match(/\b[A-Z]{2,6}-\d+[A-Z0-9-]*\b/g) ?? [];
  for (const m of lkoMatches) {
    if (!/^LK-\d+$/i.test(m)) ids.add(m);
  }
  const explicitMatches = text.match(/\border\s+(?:id\s+|number\s+|#)?([A-Za-z0-9][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)/gi) ?? [];
  for (const match of explicitMatches) {
    const token = match.replace(/^order\s+(?:id\s+|number\s+|#)?/i, "").trim();
    if (token) ids.add(token);
  }
  return [...ids];
}

export function classifyIntent(rawText) {
  const norm = normalizeText(rawText);
  if (!norm) return "unknown";

  const hasSkip = /\b(skip|miss a week|drop next|omit next|sit out)\b/.test(norm);
  const hasPause = /\b(pause|hold my (box|sub|subscription|deliveries)|freeze|put .{0,15} on hold|suspend)\b/.test(norm);
  const hasCancel = /\b(cancel|end my (sub|subscription|box|plan)|stop my (sub|subscription|box|plan)|unsubscribe|terminate)\b/.test(norm);
  const hasAddress = /\b(address|deliver to|move my delivery|change where|eircode|postcode|new street|shipping to)\b/.test(norm);
  const hasSwap = /\b(swap|replace|switch|trade|change)\b.{0,30}\b(meal|dish|tagine|curry|noodles|recipe|menu|box)\b|\b(meal|dish)\b.{0,20}\b(swap|switch|replace)\b|\b(swap|switch|trade)\b.{0,35}\b(for|to|into|with)\b/.test(norm);
  const hasMissing = /\b(missing|missed|not in (?:the|my) box|was(?:n t| not) in|didn t arrive|didnt arrive|did not arrive|wasnt there|wasn t there|was not there|left out|forgot|short a meal|short one|never arrived|never came|didn t get|didnt get|did not get|didn t receive|didnt receive|did not receive|haven t received|havent received|not included)\b/.test(norm);
  const hasSpoiled = /\b(spoiled|spoil|rotten|mouldy|moldy|sour|bad smell|smell(?:s|ed)?\s+off|gone\s+off|went\s+off|tasted?\s+off|(?:is|was|arrived)\s+off|warm|damaged|leak(?:ed|ing)?|expired|unusable|ruined|inedible)\b/.test(norm);
  const hasRefundWord = /\b(refund|money back)\b/.test(norm);
  const hasCreditWord = /\b(store credit|credit instead)\b/.test(norm);
  const hasPolicy = /\b(policy|policies|cutoff|cut off|deadline|how do i change|when do boxes close|terms|rules for changing)\b/.test(norm) &&
    !hasSkip && !hasPause && !hasCancel && !hasAddress && !hasSwap && !hasMissing && !hasSpoiled;

  if (hasPolicy) return "policy_question";
  const boxActions = [hasSkip, hasPause, hasCancel].filter(Boolean).length;
  if (boxActions >= 2 || (hasRefundWord && hasCreditWord) || (hasMissing && hasSpoiled)) {
    return "conflicting";
  }
  if (hasSpoiled) return "spoiled_item";
  if (hasMissing) return "missing_item";
  if (hasSwap) return "swap";
  if (hasAddress) return "address_change";
  if (hasCancel) return "cancel";
  if (hasPause) return "pause";
  if (hasSkip) return "skip";
  return "unknown";
}
