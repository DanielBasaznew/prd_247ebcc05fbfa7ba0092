export const ALLOWED_KINDS = new Set([
  "ticket.created",
  "approval.decided",
  "refund.settled",
  "schedule.packing_report",
]);

export const SIGN_OFF = "The Larkspur Pantry team";

export const CHANNELS = Object.freeze({
  ops: "ops",
  accounts: "accounts",
  officeOrders: "office-orders",
});

export const VALID_CHANNELS = new Set(Object.values(CHANNELS));

export const MOLD_TOOLS = new Set([
  "helpdesk_get_ticket",
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_search",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "kitchen_get_cutoffs",
  "orders_get",
  "orders_get_subscription",
  "orders_search",
  "orders_update_address",
  "payments_get",
  "payments_issue_credit",
  "payments_refund",
  "policy_list",
  "policy_read",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_get_approval",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const FACTORY_TOOLS = new Set([
  "view",
  "ask_person",
  "practice_reset",
  "mark_build_complete",
  "report_change_live",
]);

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_MS = 25;
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_REPLY_LENGTH = 2000;
export const MAX_BODY_BYTES = 1024 * 1024;
export const DUBLIN_TZ = "Europe/Dublin";

export function readConfig(env = process.env) {
  const portRaw = env.PORT;
  const port = portRaw !== undefined && portRaw !== "" ? Number(portRaw) : 3000;
  return {
    port: Number.isFinite(port) && port >= 0 ? port : 3000,
    version: env.PRODUCT_VERSION ?? "0.0.0",
    stateDir: env.PRODUCT_STATE_DIR ?? "./state",
  };
}
