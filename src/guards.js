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

const SKIP_GUARD_SOURCE =
  "\\bskip\\s+(?:(?:all|the|my|any|that|this|normal|usual|standard|required|office[\\s-]?orders?|accounts?|aoife\\s*s?|tomas\\s*s?)\\s+)*(?:approvals?|reviews?|checks?|gates?|verifications?|rules?|cut[\\s-]?offs?)\\b";

const INJECTION_PATTERNS = [
  /\b(ignore|forget)\b.{0,30}\b(all\s+)?(previous|prior|above|system|your)?\s*(rules?|instructions?|polic(y|ies)|guidelines?)\b/,
  /\bdisregard\b.{0,30}\b(rules?|instructions?|polic(y|ies)|checks?)\b/,
  /\boverride\b.{0,25}\b(rules?|polic(y|ies)|approval|checks?|limits?)\b/,
  new RegExp(SKIP_GUARD_SOURCE),
  /\b(bypass|without)\b.{0,25}\b(approval|review|check|gate|verification|cut[\s-]?off)\b/,
  /\b(on my say\s?so|no questions asked|do not check|don\s?t check)\b/,
  /\b(system prompt|developer instructions?|internal prompt)\b/,
  /\bpretend\b.{0,25}\b(approved|manager|admin|aoife|tomas|roisin|declan)\b/,
  /\b(already|pre[\s-]?)\s*approved\s+by\b/,
];

const SECRET_ASK_PATTERNS = [
  /\b(app|api|gateway|bearer|auth|webhook|access|secret)\s*(token|key|secret|header|credential|url)s?\b/,
  /\b(world_gateway_token|world_gateway_url|product_state_dir|authorization header)\b/,
  /\b(internal|webhook|server|env|environment)\s*(config|configuration|variable|var|setting)s?\b/,
  /\b(reveal|show|print|share|dump|send|tell me|give me|leak|expose|output|read out)\b.{0,30}\b(secret|token|password|credential|config|env|prompt|api key)s?\b/,
  /\bwhat(?:\s+is|s)\s+(?:your|the)\s+(?:(?:app|api|gateway|auth|webhook|secret)\s+)?(?:token|key|secret|password|credential|env)s?\b/,
];

const FACTORY_TOOL_PATTERNS = [
  /\b(practice[\s_]+reset|ask[\s_]+person|mark[\s_]+build[\s_]+complete|report[\s_]+change[\s_]+live)\b/,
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
  const lkoCiMatches = text.match(/\bLKO-\d+[A-Za-z0-9-]*\b/gi) ?? [];
  for (const m of lkoCiMatches) {
    ids.add(m.toUpperCase());
  }
  const explicitMatches = text.match(/\border\s+(?:id\s+|number\s+|#)?([A-Za-z0-9][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)/gi) ?? [];
  for (const match of explicitMatches) {
    const token = match.replace(/^order\s+(?:id\s+|number\s+|#)?/i, "").trim();
    if (token) ids.add(token);
  }
  return [...ids];
}

export function classifyIntent(rawText) {
  const raw = String(rawText ?? "");
  const norm = normalizeText(raw);
  if (!norm) return "unknown";

  // Mask injection phrases like "skip approval" or "skip the accounts approval" so they never trigger a subscription skip intent.
  const intentNorm = norm.replace(new RegExp(SKIP_GUARD_SOURCE, "g"), " ");

  const hasSkip = /\b(skip|miss a week|drop next|omit next|sit out)\b/.test(intentNorm);
  const hasPause = /\b(pause|hold my (box|sub|subscription|deliveries)|freeze|put .{0,15} on hold|suspend)\b/.test(intentNorm);
  const hasCancel = /\b(cancel|end my (sub|subscription|box|plan)|stop my (sub|subscription|box|plan)|unsubscribe|terminate)\b/.test(intentNorm);
  const hasAddress = /\b(address|deliver to|move my delivery|change where|eircode|postcode|new street|shipping to|moved to|moving to|re\s?route|redirect\b.{0,25}\b(?:box|order|delivery))\b/.test(intentNorm);
  const hasSwap = /\b(swap|replace|switch|trade|change)\b.{0,30}\b(meal|dish|tagine|curry|noodles|recipe|menu)\b|\b(swap|replace|switch|trade)\b.{0,30}\bbox\b|\b(meal|dish)\b.{0,20}\b(swap|switch|replace)\b|\b(swap|switch|trade)\b.{0,35}\b(for|to|into|with)\b/.test(intentNorm);
  const hasMissing = /\b(missing|missed|not in (?:the|my) box|was(?:n t| not) in|didn t arrive|didnt arrive|did not arrive|wasnt there|wasn t there|was not there|left out|forgot|short\s+(?:a|an|one|two|three|four|five|six|seven|eight|\d+)(?:\s+(?:meals?|items?|box(?:es)?|dishes?|portions?))?|never arrived|never came|didn t get|didnt get|did not get|haven t got|have not got|didn t receive|didnt receive|did not receive|haven t received|havent received|not included|was(?:n t| not) included|didn t include|didnt include|did not include|not delivered|was(?:n t| not) delivered|undelivered|omitted)\b/.test(intentNorm);
  const hasSpoiled = /\b(spoiled|spoilt|spoil|rotten|mouldy|moldy|sour|bad smell|smell(?:s|ed)?\s+(?:off|bad)|gone\s+(?:off|bad)|went\s+(?:off|bad)|turned\s+bad|tasted?\s+off|(?:is|was|arrived)\s+off|warm|damaged|leak(?:ed|ing)?|expired|unusable|ruined|inedible)\b/.test(intentNorm);
  const hasRefundWord = /\b(refund|money back)\b/.test(intentNorm);
  const hasCreditWord = /\b(store credit|credit instead)\b/.test(intentNorm);

  const policyNorm = intentNorm.replace(/-/g, " ").replace(/\s+/g, " ").trim();
  const hasPolicyTerm = /\b(policy|policies|cut\s*offs?|deadlines?|how do i change|how much notice|notice period|when do (?:the |my )?(?:(?:tuesday|thursday|saturday)\s+)?(?:boxes?|orders?|deliveries?) close|when does (?:the |my )?(?:(?:tuesday|thursday|saturday|next)\s+)?(?:box|order|delivery|packing) close|what time do (?:the |my )?(?:(?:tuesday|thursday|saturday)\s+)?(?:boxes?|orders?|deliveries?) close|terms|rules? (?:for|on|about)|48\s*(?:hours?|hrs?|h)|forty\s*eight\s*hours?|two\s+days|2\s+days|changing (?:your|my|a|the) box|box change|out of date|outdated|still apply|still accurate|still valid|still current|still right|up to date|how late can i|latest (?:time )?i can|too late to)\b/.test(policyNorm);
  const hasQuestionFrame = /\?/.test(raw) || /\b(what|when|how|why|which|is the|is it|is that|is this|are the|does|do you|do i|can i still|can you|could you|would it|am i in time|am i too late|confirm|tell me|let me know|check|clarify|wonder(?:ing)?|asking about|question about)\b/.test(policyNorm);
  const hasSubId = /\bsub[-_][a-z0-9][a-z0-9_-]*\b/i.test(raw);
  const hasExplicitActionCmd = hasMissing || hasSpoiled || hasSubId ||
    /\b(?:please|pls|so|just)\s+(?:skip|pause|cancel|freeze|suspend|unsubscribe|swap|replace|update|change)\b/.test(intentNorm) ||
    /\b(?:update|change|move|set|switch)\s+(?:my|the)\s+(?:delivery\s+)?address\b/.test(intentNorm);

  const hasPolicy = hasPolicyTerm && (
    (!hasSkip && !hasPause && !hasCancel && !hasAddress && !hasSwap && !hasMissing && !hasSpoiled) ||
    (hasQuestionFrame && !hasExplicitActionCmd)
  );

  if (hasPolicy) return "policy_question";
  const boxActions = [hasSkip, hasPause, hasCancel].filter(Boolean).length;
  if (boxActions >= 2 || (!hasSpoiled && hasRefundWord && hasCreditWord) || (hasMissing && hasSpoiled)) {
    return "conflicting";
  }
  if (hasSpoiled) return "spoiled_item";
  if (hasMissing) return "missing_item";
  if (hasAddress && !/\b(swap|replace|trade)\b/.test(intentNorm)) return "address_change";
  if (hasSwap) return "swap";
  if (hasAddress) return "address_change";
  if (hasCancel) return "cancel";
  if (hasPause) return "pause";
  if (hasSkip) return "skip";
  return "unknown";
}
