import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  FACTORY_TOOLS,
  MOLD_TOOLS,
  VALID_CHANNELS,
} from "./config.js";
import { callTool as defaultCallTool, WorldError } from "./world.js";

export class OutageError extends Error {
  constructor(message, causeCode = "outage") {
    super(message);
    this.name = "OutageError";
    this.code = causeCode;
  }
}

export class ForbiddenToolError extends Error {
  constructor(tool) {
    super(`Tool '${tool}' is not allowed`);
    this.name = "ForbiddenToolError";
    this.code = "forbidden_tool";
  }
}

const DEFINITIVE_ERROR_CODES = new Set([
  "not_found",
  "ticket_not_found",
  "order_not_found",
  "subscription_not_found",
  "approval_not_found",
  "policy_not_found",
  "page_not_found",
  "invalid",
  "invalid_args",
  "invalid_argument",
  "invalid_input",
  "bad_request",
  "validation_error",
  "channel_unknown",
  "ticket_merged",
  "exceeds_remaining",
  "capability_restricted",
  "forbidden",
  "forbidden_tool",
  "unauthorized",
  "conflict",
  "already_exists",
  "already_merged",
  "duplicate",
]);

export function isDefinitiveError(err) {
  const code = String(err?.code ?? "").toLowerCase();
  if (!code) return false;
  if (DEFINITIVE_ERROR_CODES.has(code)) return true;
  return code.endsWith("_not_found") || code.startsWith("invalid_");
}

export function normalizeChannel(channel) {
  const clean = String(channel ?? "").trim().replace(/^#+/, "");
  if (!VALID_CHANNELS.has(clean)) {
    throw new WorldError("channel_unknown", `Unknown channel: ${clean}`);
  }
  return clean;
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createWorldClient(options = {}) {
  const callToolFn = options.callTool ?? defaultCallTool;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

  async function invoke(tool, args = {}, facts = undefined) {
    if (FACTORY_TOOLS.has(tool) || !MOLD_TOOLS.has(tool)) {
      throw new ForbiddenToolError(tool);
    }

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await callToolFn(tool, args, facts);
      } catch (err) {
        lastErr = err;
        if (err instanceof ForbiddenToolError || isDefinitiveError(err)) {
          throw err;
        }
        if (attempt < maxRetries) {
          await sleep(retryBaseMs * (attempt + 1));
        }
      }
    }
    const code = String(lastErr?.code ?? "outage");
    throw new OutageError(`World tool '${tool}' failed after ${maxRetries + 1} attempts`, code);
  }

  return {
    invoke,
    helpdeskGetTicket: (ticketId) => invoke("helpdesk_get_ticket", { ticket_id: ticketId }),
    helpdeskSearch: (query) => invoke("helpdesk_search", { query }),
    helpdeskMerge: (ticketId, intoTicketId, facts) =>
      invoke("helpdesk_merge", { ticket_id: ticketId, into_ticket_id: intoTicketId }, facts),
    helpdeskReply: (ticketId, text, facts) =>
      invoke("helpdesk_reply", { ticket_id: ticketId, text }, facts),
    helpdeskSetStatus: (ticketId, status, facts) =>
      invoke("helpdesk_set_status", { ticket_id: ticketId, status }, facts),
    kitchenGetCutoffs: () => invoke("kitchen_get_cutoffs", {}),
    kitchenFilePackingReport: (week, summary, facts) =>
      invoke("kitchen_file_packing_report", { week, summary }, facts),
    ordersGet: (orderId) => invoke("orders_get", { order_id: orderId }),
    ordersSearch: (customer) => invoke("orders_search", { customer }),
    ordersGetSubscription: (subscriptionId) =>
      invoke("orders_get_subscription", { subscription_id: subscriptionId }),
    ordersUpdateAddress: (orderId, address, facts) =>
      invoke("orders_update_address", { order_id: orderId, address }, facts),
    paymentsGet: (orderId) => invoke("payments_get", { order_id: orderId }),
    paymentsRefund: (orderId, amount, reason, facts) =>
      invoke("payments_refund", { order_id: orderId, amount, reason }, facts),
    paymentsIssueCredit: (orderId, amount, reason, facts) =>
      invoke("payments_issue_credit", { order_id: orderId, amount, reason }, facts),
    policyList: () => invoke("policy_list", {}),
    policyRead: (pageId) => invoke("policy_read", { page_id: pageId }),
    subscriptionSkip: (subscriptionId, week, facts) =>
      invoke("subscription_skip", { subscription_id: subscriptionId, week }, facts),
    subscriptionPause: (subscriptionId, untilWeek, facts) =>
      invoke("subscription_pause", { subscription_id: subscriptionId, until_week: untilWeek }, facts),
    subscriptionCancel: (subscriptionId, facts) =>
      invoke("subscription_cancel", { subscription_id: subscriptionId }, facts),
    subscriptionSwap: (subscriptionId, meal, facts) =>
      invoke("subscription_swap", { subscription_id: subscriptionId, meal }, facts),
    teamchatGetApproval: (approvalId) => invoke("teamchat_get_approval", { approval_id: approvalId }),
    teamchatPost: (channel, text, facts) =>
      invoke("teamchat_post", { channel: normalizeChannel(channel), text }, facts),
    teamchatRequestApproval: (channel, subject, amount, reason, facts) =>
      invoke(
        "teamchat_request_approval",
        { channel: normalizeChannel(channel), subject, amount, reason },
        facts,
      ),
  };
}
