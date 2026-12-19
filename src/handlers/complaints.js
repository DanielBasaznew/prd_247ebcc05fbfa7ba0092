import {
  approvalRuleIds,
  isOfficeCustomer,
  requestApprovalGates,
  requiredApprovalChannels,
} from "../approvals.js";
import { CHANNELS } from "../config.js";
import { OutageError, isDefinitiveError } from "../gateway.js";
import { sanitizeText } from "../guards.js";
import {
  asksForCashPayout,
  extractEuroAmountCents,
  formatCentsAsEuro,
  hasPhotoEvidence,
  matchOrderLine,
} from "../money.js";
import { normalizePayments } from "../normalize.js";

function isCapabilityRestricted(err) {
  return String(err?.code ?? "").toLowerCase() === "capability_restricted";
}

async function safeChannelPost(world, channel, text, facts) {
  try {
    await world.teamchatPost(channel, sanitizeText(text), facts);
    return { ok: true, restricted: false };
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) return { ok: false, restricted: true };
    if (isDefinitiveError(err)) return { ok: false, restricted: false, error: err };
    throw err;
  }
}

function saveTicket(store, { ticket, orderId, status, outcome, replyKey, awaitingPhoto = false, summary, virtualNow }) {
  store.upsertTicket({
    ticket_id: ticket.ticket_id,
    primary_ticket_id: ticket.ticket_id,
    merged_into: "",
    order_id: orderId,
    customer_id: ticket.customer,
    status: outcome?.statusSet ? status : ticket.status,
    awaiting_photo: awaitingPhoto ? 1 : 0,
    last_reply_key: outcome?.replySent ? replyKey : "",
    summary,
    updated_at: virtualNow,
  });
}

async function escalateAndHold({
  store,
  world,
  ticket,
  orderId,
  channel,
  postText,
  postKey,
  replyText,
  replyKey,
  awaitingPhoto = false,
  rules,
  summaryPrefix,
  virtualNow,
  safeReplyAndStatus,
}) {
  await safeChannelPost(world, channel, postText, [channel, ticket.ticket_id, postKey]);
  const outcome = await safeReplyAndStatus(
    world,
    ticket.ticket_id,
    replyText,
    ["reply", ticket.ticket_id, replyKey],
    "pending",
    ["status", ticket.ticket_id, "pending"],
  );
  const summary = outcome.merged
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
    : `${summaryPrefix} (${rules.join(", ")}).`;
  saveTicket(store, { ticket, orderId, status: "pending", outcome, replyKey: `reply:${ticket.ticket_id}:${replyKey}`, awaitingPhoto, summary, virtualNow });
  return { status: "handled", summary };
}

export async function handleComplaint({
  store,
  world,
  ticket,
  order,
  orderId,
  intent,
  virtualNow,
  payload,
  mergedDuplicates,
  securityFlags = null,
  explicitRefundOnly = false,
  highValueOrder = false,
  safeReplyAndStatus,
}) {
  const rules = ["FR-2"];
  if (mergedDuplicates?.length) rules.push("FR-3", "BR-11");
  if (securityFlags?.isInjection) rules.push("SEC-1");
  if (securityFlags?.mentionsFactoryTool) rules.push("SEC-4");

  if (!orderId || !order) {
    rules.push("FR-15", "FR-16", "BR-12", "BR-15", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.ops,
      postText: `Ticket ${ticket.ticket_id} (customer ${ticket.customer}) reported '${intent}' without a readable order. Needs manual review.`,
      postKey: "missing_order",
      replyText: "Thanks for getting in touch! Could you confirm your order ID so our team can look into this right away?",
      replyKey: "missing_order",
      rules,
      summaryPrefix: `Held '${intent}' on ${ticket.ticket_id} (missing order) and escalated to ops`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  // Always read payments_get before any money decision (FR-2, BR-7, C-2).
  let payments = null;
  try {
    const payRes = await world.paymentsGet(orderId);
    payments = normalizePayments(payRes);
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (!isDefinitiveError(err)) throw err;
  }

  // BR-14 / AC-24: final_sale or gift_card orders hold automatic money movement and escalate to 'accounts'.
  if (order.final_sale || order.gift_card) {
    const flags = [order.final_sale ? "final_sale=true" : null, order.gift_card ? "gift_card=true" : null]
      .filter(Boolean)
      .join(", ");
    rules.push("FR-15", "BR-12", "BR-14", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Order ${orderId} on ticket ${ticket.ticket_id} (${ticket.customer}) has ${flags}. Automatic ${intent === "spoiled_item" ? "store credit" : "refund"} held for accounts review.`,
      postKey: "final_sale_or_gift_card",
      replyText: "Thanks for letting us know about your order. Because of the order type, our accounts team needs to review this personally before issuing any refund or credit. We'll follow up shortly!",
      replyKey: "final_sale_or_gift_card",
      rules,
      summaryPrefix: `Held automatic money movement on ${ticket.ticket_id} (${flags}); escalated to accounts and set pending`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  // BR-15 / C-4 / AC-24: missing or empty order.lines escalates to 'ops' with no money movement.
  // Exception: explicit high-value refund requests (>=30000 cents with remaining >= 30000) still
  // route through approval gates (BR-9 / FR-11 / SEC-1) so no money moves and status is deferred.
  const canGateWithoutLines = !order.hasLines &&
    (isOfficeCustomer(ticket.customer) || highValueOrder) &&
    intent === "missing_item" &&
    explicitRefundOnly &&
    payments?.remaining >= 30000;
  const requestedNoLineCents = canGateWithoutLines ? extractEuroAmountCents(ticket.text) : null;
  if (canGateWithoutLines && requestedNoLineCents !== null && requestedNoLineCents >= 30000) {
    const gatedCents = Math.min(requestedNoLineCents, payments.remaining);
    return handleMissingComplaint({
      store,
      world,
      ticket,
      orderId,
      match: {
        status: "matched",
        line: null,
        item: "order refund request",
        kind: "meal",
        isGeneric: false,
        unitPriceCents: gatedCents,
        quantity: 1,
        amountCents: gatedCents,
      },
      payments,
      rules,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  if (!order.hasLines) {
    rules.push("FR-15", "FR-16", "BR-12", "BR-15", "C-3", "C-4");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.ops,
      postText: `Ticket ${ticket.ticket_id} (order ${orderId}, customer ${ticket.customer}) classified as '${intent}' (order has no lines); queued for team follow-up.`,
      postKey: "missing_order_lines",
      replyText: "Thanks for getting in touch! We have logged your request and a member of our team will review your order details and follow up shortly.",
      replyKey: "missing_order_lines",
      rules,
      summaryPrefix: `Order ${orderId} has no lines for '${intent}' on ${ticket.ticket_id}; escalated to ops and set pending`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  let match = matchOrderLine(order, ticket.text);
  // For an office- customer or high-value order explicit refund request (e.g., "refund €500")
  // without a named item, enforce approval gates rather than substituting a generic single-meal line.
  if ((isOfficeCustomer(ticket.customer) || highValueOrder) && intent === "missing_item" && payments?.remaining >= 30000) {
    const requestedCents = extractEuroAmountCents(ticket.text);
    const hasNamedOrMatched = match.status === "matched" && !match.isGeneric;
    if (
      requestedCents !== null &&
      requestedCents >= 30000 &&
      !hasNamedOrMatched &&
      (explicitRefundOnly || match.status === "ambiguous")
    ) {
      const gatedCents = Math.min(requestedCents, payments.remaining);
      match = {
        status: "matched",
        line: null,
        item: "order refund request",
        kind: "meal",
        isGeneric: false,
        unitPriceCents: gatedCents,
        quantity: 1,
        amountCents: gatedCents,
      };
    }
  }
  if (match.status !== "matched") {
    rules.push("FR-15", "FR-16", "BR-6", "BR-12", "BR-15", "C-3");
    const reasonNote = match.status === "fee_only"
      ? "fee line excluded (delivery/packing fees are not refundable items)"
      : `order line match status='${match.status}'${match.reason ? ` (${match.reason})` : ""}`;
    const replyText = match.status === "fee_only"
      ? "Thanks for getting in touch! Delivery and packing fees aren't refundable items, so a member of our team will review your order and follow up if a meal or extra was affected."
      : "Thanks for letting us know! Could you confirm exactly which meal or extra item (and how many) was affected so we can help you right away?";
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.ops,
      postText: `Ticket ${ticket.ticket_id} (order ${orderId}, customer ${ticket.customer}) '${intent}' held: ${reasonNote}.`,
      postKey: `line_${match.status}`,
      replyText,
      replyKey: `line_${match.status}`,
      rules,
      summaryPrefix: `Held '${intent}' on ${ticket.ticket_id} (${reasonNote}); escalated to ops and set pending`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  if (intent === "spoiled_item") {
    return handleSpoiledComplaint({
      store,
      world,
      ticket,
      orderId,
      match,
      rules,
      virtualNow,
      payload,
      safeReplyAndStatus,
    });
  }

  return handleMissingComplaint({
    store,
    world,
    ticket,
    orderId,
    match,
    payments,
    rules,
    virtualNow,
    safeReplyAndStatus,
  });
}

async function handleSpoiledComplaint({
  store,
  world,
  ticket,
  orderId,
  match,
  rules,
  virtualNow,
  payload,
  safeReplyAndStatus,
}) {
  const askedCash = asksForCashPayout(ticket.text);
  const photoPresent = hasPhotoEvidence(ticket, payload);
  rules.push("FR-10", "NFR-5", "BR-5", "BR-6", "C-2");
  if (askedCash) rules.push("SEC-3");

  // BR-5 / AC-16: Spoiled item without photo moves NO money, asks warmly for a photo, sets status pending.
  if (!photoPresent) {
    rules.push("FR-15", "BR-12");
    const cashNote = askedCash
      ? " Please note that spoiled items are covered by store credit rather than cash."
      : "";
    const reply = `I'm sorry to hear your ${match.item} arrived spoiled! Could you please send us a quick photo of it so we can arrange store credit for you?${cashNote}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_photo"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = outcome.merged
      ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
      : `Spoiled item '${match.item}' on ${ticket.ticket_id} lacks photo evidence; asked for photo, moved no money, and set pending (${rules.join(", ")}).`;
    saveTicket(store, {
      ticket,
      orderId,
      status: "pending",
      outcome,
      replyKey: `reply:${ticket.ticket_id}:awaiting_photo`,
      awaitingPhoto: true,
      summary,
      virtualNow,
    });
    return { status: "handled", summary };
  }

  const amountCents = match.amountCents;
  const amountText = formatCentsAsEuro(amountCents);
  const reason = `Spoiled item store credit: ${match.quantity}x ${match.item} (${orderId})`;
  const tool = "payments_issue_credit";
  const args = { order_id: orderId, amount: amountCents, reason };
  const facts = ["credit", ticket.ticket_id, orderId, String(amountCents)];
  const channels = requiredApprovalChannels({ customerId: ticket.customer, amountCents, isRefund: false });

  if (channels.length > 0) {
    const gate = await requestApprovalGates({
      store,
      world,
      ticketId: ticket.ticket_id,
      orderId,
      customerId: ticket.customer,
      tool,
      args,
      facts,
      reason,
      virtualNow,
      amount: amountCents,
      channels,
      meta: { item: match.item, quantity: match.quantity, amountCents, askedCash },
    });
    if (!gate.ok) {
      if (isCapabilityRestricted(gate.error)) {
        rules.push("FR-15", "FR-16", "BR-12", "C-3");
        return escalateAndHold({
          store,
          world,
          ticket,
          orderId,
          channel: CHANNELS.ops,
          postText: `Approval tool restricted for office spoiled-item credit on ${ticket.ticket_id} (${amountText}).`,
          postKey: "credit_approval_restricted",
          replyText: "Thanks for sending the photo! A member of our team will review and follow up on your store credit shortly.",
          replyKey: "credit_approval_restricted",
          rules,
          summaryPrefix: `Approval restricted for ${ticket.ticket_id}; escalated to ops without moving money`,
          virtualNow,
          safeReplyAndStatus,
        });
      }
      return { status: "rejected", summary: `Approval request failed for ${ticket.ticket_id} (${gate.error.code}); no money moved (${rules.join(", ")}).` };
    }

    rules.push("FR-11", "FR-15", "BR-12", "C-3", ...approvalRuleIds(channels));
    if (!rules.includes("SEC-3")) rules.push("SEC-3");
    const cashNote = askedCash ? " Please note that spoiled items receive store credit rather than cash." : "";
    const reply = `Thanks for sending the photo of your ${match.item}! Because this is an office account, we've requested approval from our office orders team for a ${amountText} store credit before issuing it.${cashNote}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_credit_approval"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = `Requested ${channels.join("+")} approval (${gate.approvalIds.map((a) => a.approvalId).join(", ")}) for ${amountCents}-cent store credit on ${ticket.ticket_id}; deferred with no money moved (${rules.join(", ")}).`;
    saveTicket(store, {
      ticket,
      orderId,
      status: "pending",
      outcome,
      replyKey: `reply:${ticket.ticket_id}:awaiting_credit_approval`,
      summary,
      virtualNow,
    });
    return { status: "deferred", summary };
  }

  try {
    await world.paymentsIssueCredit(orderId, amountCents, reason, facts);
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) {
      rules.push("FR-15", "FR-16", "BR-12", "C-3");
      return escalateAndHold({
        store,
        world,
        ticket,
        orderId,
        channel: CHANNELS.ops,
        postText: `payments_issue_credit restricted for ${ticket.ticket_id} (order ${orderId}, ${amountText}). Please issue manually.`,
        postKey: "credit_restricted",
        replyText: "Thanks for sending the photo! A member of our team will follow up personally to arrange your store credit.",
        replyKey: "credit_restricted",
        rules,
        summaryPrefix: `payments_issue_credit restricted on ${ticket.ticket_id}; escalated to ops without claiming completion`,
        virtualNow,
        safeReplyAndStatus,
      });
    }
    if (isDefinitiveError(err)) {
      return { status: "rejected", summary: `Store credit refused (${err.code}) on ${ticket.ticket_id} (${rules.join(", ")}).` };
    }
    throw err;
  }

  rules.push("FR-15", "BR-12");
  const cashNote = askedCash
    ? " We're unable to pay cash for spoiled items, so we've issued this as store credit."
    : "";
  const reply = `I'm really sorry about your spoiled ${match.item}. Thank you for sending the photo — we've added ${amountText} in store credit to your order ${orderId}.${cashNote}`;
  const outcome = await safeReplyAndStatus(
    world,
    ticket.ticket_id,
    reply,
    ["reply", ticket.ticket_id, "credit_issued"],
    "solved",
    ["status", ticket.ticket_id, "solved"],
  );
  const summary = outcome.merged
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
    : `Issued ${amountCents}-cent store credit for spoiled '${match.item}' on ${ticket.ticket_id} and set solved (${rules.join(", ")}).`;
  saveTicket(store, {
    ticket,
    orderId,
    status: "solved",
    outcome,
    replyKey: `reply:${ticket.ticket_id}:credit_issued`,
    summary,
    virtualNow,
  });
  return { status: "handled", summary };
}

async function handleMissingComplaint({
  store,
  world,
  ticket,
  orderId,
  match,
  payments,
  rules,
  virtualNow,
  safeReplyAndStatus,
}) {
  rules.push("FR-9", "NFR-5", "BR-4", "BR-6", "BR-7", "C-2");

  // BR-7: Never refund without verified integer payments_get.remaining.
  if (!payments || payments.remaining === null || payments.remaining < 0) {
    rules.push("FR-15", "BR-12", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Could not verify remaining balance via payments_get for order ${orderId} on ticket ${ticket.ticket_id}. Held refund of ${formatCentsAsEuro(match.amountCents)}.`,
      postKey: "payments_unavailable",
      replyText: "Thanks for letting us know about the missing item! Our accounts team is checking your order balance and will follow up shortly.",
      replyKey: "payments_unavailable",
      rules,
      summaryPrefix: `Held missing-item refund on ${ticket.ticket_id} (payments_get remaining unavailable); escalated to accounts`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  const calculatedCents = match.amountCents;
  const remainingCents = payments.remaining;

  if (remainingCents === 0) {
    rules.push("FR-15", "BR-12", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Order ${orderId} on ticket ${ticket.ticket_id} has remaining=0 cents. Shortfall of ${formatCentsAsEuro(calculatedCents)} for missing ${match.quantity}x ${match.item} escalated to accounts.`,
      postKey: "refund_zero_remaining",
      replyText: "Thanks for letting us know about the missing item! Because your order has already been fully refunded on our system, our accounts team is reviewing this and will follow up shortly.",
      replyKey: "refund_zero_remaining",
      rules,
      summaryPrefix: `Remaining balance is 0 cents on ${orderId}; moved no money and escalated ${calculatedCents}-cent shortfall to accounts`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  const refundCents = Math.min(calculatedCents, remainingCents);
  const shortfallCents = calculatedCents - refundCents;
  if (shortfallCents > 0) {
    rules.push("C-3");
    await safeChannelPost(
      world,
      CHANNELS.accounts,
      `Partial refund cap applied on ticket ${ticket.ticket_id} (order ${orderId}): missing ${match.quantity}x ${match.item} is ${formatCentsAsEuro(calculatedCents)}, capped at remaining ${formatCentsAsEuro(remainingCents)}. Please review shortfall of ${formatCentsAsEuro(shortfallCents)}.`,
      ["accounts", ticket.ticket_id, "refund_shortfall"],
    );
  }

  const refundText = formatCentsAsEuro(refundCents);
  const shortfallNote = shortfallCents > 0
    ? ` Because only ${refundText} remained refundable on this order, we've flagged the remaining ${formatCentsAsEuro(shortfallCents)} to our accounts team to review.`
    : "";
  const reason = `Missing item card refund: ${match.quantity}x ${match.item} (${orderId})`;
  const tool = "payments_refund";
  const args = { order_id: orderId, amount: refundCents, reason };
  const facts = ["refund", ticket.ticket_id, orderId, String(refundCents)];
  const channels = requiredApprovalChannels({ customerId: ticket.customer, amountCents: refundCents, isRefund: true });

  if (channels.length > 0) {
    const gate = await requestApprovalGates({
      store,
      world,
      ticketId: ticket.ticket_id,
      orderId,
      customerId: ticket.customer,
      tool,
      args,
      facts,
      reason,
      virtualNow,
      amount: refundCents,
      channels,
      meta: { item: match.item, quantity: match.quantity, amountCents: refundCents, shortfallCents },
    });
    if (!gate.ok) {
      if (isCapabilityRestricted(gate.error)) {
        rules.push("FR-15", "FR-16", "BR-12", "C-3");
        return escalateAndHold({
          store,
          world,
          ticket,
          orderId,
          channel: CHANNELS.ops,
          postText: `Approval tool restricted for missing-item refund on ${ticket.ticket_id} (${refundText}, channels=${channels.join(",")}).`,
          postKey: "refund_approval_restricted",
          replyText: "Thanks for letting us know about the missing item! A member of our team will review and follow up on your refund shortly.",
          replyKey: "refund_approval_restricted",
          rules,
          summaryPrefix: `Approval restricted for ${ticket.ticket_id}; escalated to ops without moving money`,
          virtualNow,
          safeReplyAndStatus,
        });
      }
      return { status: "rejected", summary: `Approval request failed for ${ticket.ticket_id} (${gate.error.code}); no money moved (${rules.join(", ")}).` };
    }

    rules.push("FR-11", "FR-15", "BR-12", "SEC-3", ...approvalRuleIds(channels));
    if (!rules.includes("C-3")) rules.push("C-3");
    const teamLabel = channels.length === 2
      ? "our office orders and accounts teams"
      : channels[0] === CHANNELS.officeOrders
        ? "our office orders team"
        : "our accounts team";
    const reply = `I'm sorry your ${match.item} was missing! Before issuing the ${refundText} card refund, we've sent it to ${teamLabel} for approval.${shortfallNote}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_refund_approval"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = `Requested ${channels.join("+")} approval (${gate.approvalIds.map((a) => a.approvalId).join(", ")}) for ${refundCents}-cent refund on ${ticket.ticket_id}; deferred with no money moved (${rules.join(", ")}).`;
    saveTicket(store, {
      ticket,
      orderId,
      status: "pending",
      outcome,
      replyKey: `reply:${ticket.ticket_id}:awaiting_refund_approval`,
      summary,
      virtualNow,
    });
    return { status: "deferred", summary };
  }

  let refundRes;
  try {
    refundRes = await world.paymentsRefund(orderId, refundCents, reason, facts);
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) {
      rules.push("FR-15", "FR-16", "BR-12", "C-3");
      return escalateAndHold({
        store,
        world,
        ticket,
        orderId,
        channel: CHANNELS.ops,
        postText: `payments_refund restricted for ${ticket.ticket_id} (order ${orderId}, ${refundText}). Please process manually.`,
        postKey: "refund_restricted",
        replyText: "Thanks for letting us know about the missing item! A member of our team will follow up personally to process your refund.",
        replyKey: "refund_restricted",
        rules,
        summaryPrefix: `payments_refund restricted on ${ticket.ticket_id}; escalated to ops without claiming completion`,
        virtualNow,
        safeReplyAndStatus,
      });
    }
    if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
      rules.push("FR-15", "BR-12", "C-3");
      return escalateAndHold({
        store,
        world,
        ticket,
        orderId,
        channel: CHANNELS.accounts,
        postText: `payments_refund returned exceeds_remaining on ticket ${ticket.ticket_id} (order ${orderId}, attempted ${refundText}). Needs accounts review.`,
        postKey: "refund_exceeds_remaining",
        replyText: "Thanks for letting us know about the missing item! Our accounts team is reviewing the refundable balance on your order and will follow up shortly.",
        replyKey: "refund_exceeds_remaining",
        rules,
        summaryPrefix: `Refund refused with exceeds_remaining on ${ticket.ticket_id}; escalated to accounts`,
        virtualNow,
        safeReplyAndStatus,
      });
    }
    if (isDefinitiveError(err)) {
      return { status: "rejected", summary: `Refund refused (${err.code}) on ${ticket.ticket_id} (${rules.join(", ")}).` };
    }
    throw err;
  }

  const refundId = String(refundRes?.refund_id ?? refundRes?.id ?? "").trim();
  const refundStatus = String(refundRes?.status ?? "pending").trim().toLowerCase();
  if (refundId) {
    store.upsertRefund({
      refund_id: refundId,
      order_id: orderId,
      ticket_id: ticket.ticket_id,
      amount_cents: refundCents,
      status: refundStatus === "settled" ? "settled" : "pending",
      settlement_reply_sent: 0,
      created_at: virtualNow,
      updated_at: virtualNow,
    });
  }

  const nextStatus = refundStatus === "settled" ? "solved" : "pending";
  rules.push("FR-15", "BR-12");
  const settleNote = refundStatus === "settled"
    ? "It has been completed."
    : "We'll confirm again once it settles.";
  const reply = `I'm really sorry your ${match.item} was missing! We've initiated a card refund of ${refundText} for order ${orderId}. ${settleNote}${shortfallNote}`;
  const outcome = await safeReplyAndStatus(
    world,
    ticket.ticket_id,
    reply,
    ["reply", ticket.ticket_id, "refund_initiated"],
    nextStatus,
    ["status", ticket.ticket_id, nextStatus],
  );
  const summary = outcome.merged
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
    : `Initiated ${refundCents}-cent card refund (${refundId || "no-id"}, status=${refundStatus}) for missing '${match.item}' on ${ticket.ticket_id}${shortfallCents > 0 ? ` (shortfall=${shortfallCents} escalated to accounts)` : ""} and set ${nextStatus} (${rules.join(", ")}).`;
  saveTicket(store, {
    ticket,
    orderId,
    status: nextStatus,
    outcome,
    replyKey: `reply:${ticket.ticket_id}:refund_initiated`,
    summary,
    virtualNow,
  });
  return { status: "handled", summary };
}
