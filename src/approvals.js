import { CHANNELS } from "./config.js";
import { OutageError, isDefinitiveError } from "./gateway.js";

export function isOfficeCustomer(customerId) {
  return String(customerId ?? "").trim().toLowerCase().startsWith("office-");
}

/**
 * Returns required approval channels (without '#'):
 * - 'office-orders' for any office- customer refund, store credit, or box/address/subscription change (BR-8)
 * - 'accounts' for missing-item card refunds strictly > 2000 integer cents (BR-9)
 * - 'accounts' for non-missing-item card refunds (including spoiled items) >= 30000 integer cents (BR-10)
 * - both when both hold (BR-11)
 */
export function requiredApprovalChannels({
  customerId,
  amountCents = 0,
  isRefund = false,
  itemCategory = "missing",
}) {
  const channels = [];
  if (isOfficeCustomer(customerId)) {
    channels.push(CHANNELS.officeOrders);
  }
  if (isRefund) {
    const needsAccounts = itemCategory === "missing"
      ? amountCents > 2000
      : amountCents >= 30000;
    if (needsAccounts) {
      channels.push(CHANNELS.accounts);
    }
  }
  return channels;
}

export function approvalRuleIds(channels, itemCategory = "missing") {
  const hasOffice = channels.includes(CHANNELS.officeOrders);
  const hasAccounts = channels.includes(CHANNELS.accounts);
  const accountsRule = itemCategory === "missing" ? "BR-9" : "BR-10";
  if (hasOffice && hasAccounts) return ["BR-8", accountsRule, "BR-11"];
  if (hasOffice) return ["BR-8"];
  if (hasAccounts) return [accountsRule];
  return [];
}

export function parsePendingApprovals(row) {
  try {
    const parsed = JSON.parse(row?.approvals_json ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function parseRequiredChannels(row) {
  try {
    const parsed = JSON.parse(row?.required_channels_json ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseActionMeta(row) {
  try {
    const parsed = JSON.parse(row?.result_json ?? "null");
    if (parsed && typeof parsed === "object" && parsed.meta && typeof parsed.meta === "object") {
      return parsed.meta;
    }
    return {};
  } catch {
    return {};
  }
}

export function findPendingActionByApprovalId(store, approvalId) {
  const rows = store.listPendingActions();
  for (const row of rows) {
    const approvals = parsePendingApprovals(row);
    if (Object.hasOwn(approvals, approvalId)) {
      return row;
    }
  }
  return null;
}

/**
 * Requests one or more required approvals via teamchat_request_approval (channels without '#')
 * and persists the gated action durably in pending_actions without executing it yet.
 */
export async function requestApprovalGates({
  store,
  world,
  ticketId,
  orderId,
  customerId,
  tool,
  args,
  facts,
  reason,
  virtualNow,
  amount = 0,
  channels = [],
  meta = null,
}) {
  const uniqueChannels = [...new Set(channels.filter(Boolean))];
  if (uniqueChannels.length === 0) {
    return { ok: false, error: Object.assign(new Error("No approval channels specified"), { code: "invalid_args" }) };
  }

  const actionId = `action:${ticketId}:${tool}`;
  const approvals = {};
  const approvalIds = [];

  for (const channel of uniqueChannels) {
    const approvalFacts = ["approval", channel, ticketId, tool];
    let approvalRes;
    try {
      approvalRes = await world.teamchatRequestApproval(
        channel,
        ticketId,
        amount,
        reason,
        approvalFacts,
      );
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isDefinitiveError(err)) {
        return { ok: false, error: err, requested: approvalIds };
      }
      throw err;
    }

    const approvalId = String(approvalRes?.approval_id ?? approvalRes?.id ?? `${actionId}:${channel}`);
    approvals[approvalId] = "pending";
    approvalIds.push({ channel, approvalId });
  }

  store.savePendingAction({
    action_id: actionId,
    ticket_id: ticketId,
    order_id: orderId ?? "",
    customer_id: customerId ?? "",
    tool,
    args_json: JSON.stringify(args),
    facts_json: JSON.stringify(facts),
    required_channels_json: JSON.stringify(uniqueChannels),
    approvals_json: JSON.stringify(approvals),
    status: "pending",
    result_json: meta ? JSON.stringify({ meta }) : null,
    created_at: virtualNow,
    updated_at: virtualNow,
  });

  return {
    ok: true,
    actionId,
    channels: uniqueChannels,
    approvals,
    approvalIds,
    approvalId: approvalIds[0]?.approvalId ?? "",
    channel: uniqueChannels[0] ?? "",
  };
}

/**
 * Gates a non-monetary office-customer action via teamchat_request_approval ('office-orders', amount=0).
 */
export async function requestOfficeApprovalGate(opts) {
  return requestApprovalGates({
    ...opts,
    amount: opts.amount ?? 0,
    channels: [CHANNELS.officeOrders],
  });
}
