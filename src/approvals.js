import { CHANNELS } from "./config.js";
import { OutageError, isDefinitiveError } from "./gateway.js";

export function isOfficeCustomer(customerId) {
  return String(customerId ?? "").trim().toLowerCase().startsWith("office-");
}

export function requiredApprovalChannels({ customerId, amountCents = 0, isRefund = false }) {
  const channels = [];
  if (isOfficeCustomer(customerId)) {
    channels.push(CHANNELS.officeOrders);
  }
  if (isRefund && amountCents >= 30000) {
    channels.push(CHANNELS.accounts);
  }
  return channels;
}

/**
 * Gates a non-monetary office-customer action via teamchat_request_approval ('office-orders', amount=0).
 * Issue 3 extends this module with full accounts approval and approval.decided resume execution.
 */
export async function requestOfficeApprovalGate({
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
}) {
  const actionId = `action:${ticketId}:${tool}`;
  const approvalFacts = ["approval", CHANNELS.officeOrders, ticketId, tool];

  let approvalRes;
  try {
    approvalRes = await world.teamchatRequestApproval(
      CHANNELS.officeOrders,
      ticketId,
      amount,
      reason,
      approvalFacts,
    );
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isDefinitiveError(err)) {
      return { ok: false, error: err };
    }
    throw err;
  }

  const approvalId = String(approvalRes?.approval_id ?? approvalRes?.id ?? `${actionId}:office-orders`);
  store.savePendingAction({
    action_id: actionId,
    ticket_id: ticketId,
    order_id: orderId ?? "",
    customer_id: customerId ?? "",
    tool,
    args_json: JSON.stringify(args),
    facts_json: JSON.stringify(facts),
    required_channels_json: JSON.stringify([CHANNELS.officeOrders]),
    approvals_json: JSON.stringify({ [approvalId]: "pending" }),
    status: "pending",
    result_json: null,
    created_at: virtualNow,
    updated_at: virtualNow,
  });

  return { ok: true, actionId, approvalId, channel: CHANNELS.officeOrders };
}
