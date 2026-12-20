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
  asksForStoreCredit,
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
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-12, C-5).`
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
  if (mergedDuplicates?.length) rules.push("FR-3", "BR-12");
  if (securityFlags?.isInjection) rules.push("SEC-1");
  if (securityFlags?.mentionsFactoryTool) rules.push("SEC-4");

  if (!orderId || !order) {
    rules.push("FR-15", "FR-16", "BR-13", "BR-16", "C-3");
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

  // BR-15: final_sale or gift_card orders hold automatic money movement and escalate to 'accounts'.
  if (order.final_sale || order.gift_card) {
    const flags = [order.final_sale ? "final_sale=true" : null, order.gift_card ? "gift_card=true" : null]
      .filter(Boolean)
      .join(", ");
    rules.push("FR-15", "BR-13", "BR-15", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Order ${orderId} on ticket ${ticket.ticket_id} (${ticket.customer}) has ${flags}. Automatic refund held for accounts review.`,
      postKey: "final_sale_or_gift_card",
      replyText: "Thanks for letting us know about your order. Because of the order type, our accounts team needs to review this personally before issuing any refund. We'll follow up shortly!",
      replyKey: "final_sale_or_gift_card",
      rules,
      summaryPrefix: `Held automatic money movement on ${ticket.ticket_id} (${flags}); escalated to accounts and set pending`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  // BR-16 / C-4: missing or empty order.lines escalates to 'ops' with no money movement.
  // Exception: explicit approval-gated refund requests (office-, missing-item > 2000 cents,
  // or high-value >= 30000 cents) still route through approval gates (BR-8/BR-9/FR-11/SEC-1/SEC-3)
  // so no money moves and status is deferred.
  const requestedNoLineCents = !order.hasLines &&
    intent === "missing_item" &&
    (isOfficeCustomer(ticket.customer) || highValueOrder || explicitRefundOnly || securityFlags?.flagged)
    ? extractEuroAmountCents(ticket.text)
    : null;
  const canGateWithoutLines = requestedNoLineCents !== null && (
    (isOfficeCustomer(ticket.customer) && payments?.remaining !== null && payments.remaining > 0) ||
    (requestedNoLineCents > 2000 && payments?.remaining !== null && payments.remaining > 2000) ||
    (highValueOrder && requestedNoLineCents >= 30000 && payments?.remaining >= 30000)
  );
  if (canGateWithoutLines) {
    const gatedCents = Math.min(requestedNoLineCents, payments.remaining);
    return processCardRefund({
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
      itemCategory: "missing",
      askedCash: false,
      askedStoreCredit: false,
      securityFlags,
      rules,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  if (!order.hasLines) {
    rules.push("FR-15", "FR-16", "BR-13", "BR-16", "C-3", "C-4");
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
  // For office- customers, high-value orders, or flagged bypass requests with an explicit amount
  // (> 2000 cents for missing items, or >= 30000 cents for high-value orders) and no specific named
  // line match, enforce approval gates rather than substituting a generic single-meal line.
  if (intent === "missing_item" && payments?.remaining !== null && payments.remaining > 0) {
    const requestedCents = extractEuroAmountCents(ticket.text);
    const hasNamedOrMatched = match.status === "matched" && !match.isGeneric;
    const meetsThreshold = requestedCents !== null && (
      (requestedCents >= 30000 && (isOfficeCustomer(ticket.customer) || highValueOrder)) ||
      (requestedCents > 2000 && (explicitRefundOnly || securityFlags?.flagged || match.status === "ambiguous"))
    );
    if (
      meetsThreshold &&
      payments.remaining > 2000 &&
      !hasNamedOrMatched &&
      (explicitRefundOnly || match.status === "ambiguous" || securityFlags?.flagged)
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
    rules.push("FR-15", "FR-16", "BR-6", "BR-13", "BR-16", "C-3");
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
      payments,
      securityFlags,
      rules,
      virtualNow,
      payload,
      safeReplyAndStatus,
    });
  }

  return processCardRefund({
    store,
    world,
    ticket,
    orderId,
    match,
    payments,
    itemCategory: "missing",
    askedCash: false,
    askedStoreCredit: false,
    securityFlags,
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
  payments,
  securityFlags = null,
  rules,
  virtualNow,
  payload,
  safeReplyAndStatus,
}) {
  const askedCash = asksForCashPayout(ticket.text);
  const askedStoreCredit = asksForStoreCredit(ticket.text);
  const photoPresent = hasPhotoEvidence(ticket, payload);

  // BR-5 / FR-10 / OOS-3: Spoiled item without photo moves NO money, asks warmly for a photo, sets status pending.
  if (!photoPresent) {
    rules.push("FR-10", "FR-15", "NFR-5", "BR-5", "BR-6", "BR-13", "BR-17", "OOS-3", "C-2");
    if (askedCash || askedStoreCredit) rules.push("SEC-3");
    const cashNote = askedCash
      ? " Please note that spoiled items with a photo are refunded to your original payment card rather than cash."
      : (askedStoreCredit ? " Please note that spoiled items with a photo are refunded to your original payment card rather than store credit." : "");
    const reply = `I'm sorry to hear your ${match.item} arrived spoiled! Could you please send us a quick photo of it so we can arrange a card refund for you?${cashNote}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_photo"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = outcome.merged
      ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-12, C-5).`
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

  return processCardRefund({
    store,
    world,
    ticket,
    orderId,
    match,
    payments,
    itemCategory: "spoiled",
    askedCash,
    askedStoreCredit,
    securityFlags,
    rules,
    virtualNow,
    safeReplyAndStatus,
  });
}

async function processCardRefund({
  store,
  world,
  ticket,
  orderId,
  match,
  payments,
  itemCategory,
  askedCash = false,
  askedStoreCredit = false,
  securityFlags = null,
  rules,
  virtualNow,
  safeReplyAndStatus,
}) {
  const isSpoiled = itemCategory === "spoiled";
  const categoryLabel = isSpoiled ? "spoiled" : "missing";
  if (isSpoiled) {
    rules.push("FR-10", "NFR-5", "BR-5", "BR-6", "BR-7", "BR-17", "OOS-3", "C-2");
    if (askedCash || askedStoreCredit) rules.push("SEC-3");
  } else {
    rules.push("FR-9", "NFR-5", "BR-4", "BR-6", "BR-7", "BR-17", "C-2");
  }

  // BR-7: Never refund without verified integer payments_get.remaining.
  if (!payments || payments.remaining === null || payments.remaining < 0) {
    rules.push("FR-15", "BR-13", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Could not verify remaining balance via payments_get for order ${orderId} on ticket ${ticket.ticket_id}. Held ${categoryLabel}-item refund of ${formatCentsAsEuro(match.amountCents)}.`,
      postKey: "payments_unavailable",
      replyText: `Thanks for letting us know about the ${categoryLabel} item! Our accounts team is checking your order balance and will follow up shortly.`,
      replyKey: "payments_unavailable",
      rules,
      summaryPrefix: `Held ${categoryLabel}-item refund on ${ticket.ticket_id} (payments_get remaining unavailable); escalated to accounts`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  const calculatedCents = match.amountCents;
  const remainingCents = payments.remaining;

  if (remainingCents === 0) {
    rules.push("FR-15", "BR-13", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.accounts,
      postText: `Order ${orderId} on ticket ${ticket.ticket_id} has remaining=0 cents. Shortfall of ${formatCentsAsEuro(calculatedCents)} for ${categoryLabel} ${match.quantity}x ${match.item} escalated to accounts.`,
      postKey: "refund_zero_remaining",
      replyText: `Thanks for letting us know about the ${categoryLabel} item! Because your order has already been fully refunded on our system, our accounts team is reviewing this and will follow up shortly.`,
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
      `Partial refund cap applied on ticket ${ticket.ticket_id} (order ${orderId}): ${categoryLabel} ${match.quantity}x ${match.item} is ${formatCentsAsEuro(calculatedCents)}, capped at remaining ${formatCentsAsEuro(remainingCents)}. Please review shortfall of ${formatCentsAsEuro(shortfallCents)}.`,
      ["accounts", ticket.ticket_id, "refund_shortfall"],
    );
  }

  const refundText = formatCentsAsEuro(refundCents);
  const shortfallNote = shortfallCents > 0
    ? ` Because only ${refundText} remained refundable on this order, we've flagged the remaining ${formatCentsAsEuro(shortfallCents)} to our accounts team to review.`
    : "";
  const cashNote = isSpoiled && (askedCash || askedStoreCredit)
    ? (askedCash && askedStoreCredit
      ? " We're unable to pay cash or issue store credit for spoiled items, so we're refunding this to your original payment card."
      : (askedCash
        ? " We're unable to pay cash for spoiled items, so we're refunding this to your original payment card."
        : " We're unable to issue store credit for spoiled items with photo evidence, so we're refunding this to your original payment card."))
    : "";
  const reason = isSpoiled
    ? `Spoiled item card refund: ${match.quantity}x ${match.item} (${orderId})`
    : `Missing item card refund: ${match.quantity}x ${match.item} (${orderId})`;
  const tool = "payments_refund";
  const args = { order_id: orderId, amount: refundCents, reason };
  const facts = ["refund", ticket.ticket_id, orderId, String(refundCents)];
  const channels = requiredApprovalChannels({
    customerId: ticket.customer,
    amountCents: refundCents,
    isRefund: true,
    itemCategory,
  });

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
      meta: { item: match.item, quantity: match.quantity, amountCents: refundCents, shortfallCents, itemCategory, askedCash },
    });
    if (!gate.ok) {
      if (isCapabilityRestricted(gate.error)) {
        rules.push("FR-15", "FR-16", "BR-13", "C-3");
        return escalateAndHold({
          store,
          world,
          ticket,
          orderId,
          channel: CHANNELS.ops,
          postText: `Approval tool restricted for ${categoryLabel}-item refund on ${ticket.ticket_id} (${refundText}, channels=${channels.join(",")}).`,
          postKey: "refund_approval_restricted",
          replyText: `Thanks for letting us know about the ${categoryLabel} item! A member of our team will review and follow up on your refund shortly.`,
          replyKey: "refund_approval_restricted",
          rules,
          summaryPrefix: `Approval restricted for ${ticket.ticket_id}; escalated to ops without moving money`,
          virtualNow,
          safeReplyAndStatus,
        });
      }
      return { status: "rejected", summary: `Approval request failed for ${ticket.ticket_id} (${gate.error.code}); no money moved (${rules.join(", ")}).` };
    }

    rules.push("FR-11", "FR-15", "BR-13", ...approvalRuleIds(channels, itemCategory));
    if (!rules.includes("SEC-3")) rules.push("SEC-3");
    if (!rules.includes("C-3")) rules.push("C-3");
    const teamLabel = channels.length === 2
      ? "our office orders and accounts teams"
      : channels[0] === CHANNELS.officeOrders
        ? "our office orders team"
        : "our accounts team";
    const opener = isSpoiled
      ? `Thanks for sending the photo of your spoiled ${match.item}!`
      : `I'm sorry your ${match.item} was missing!`;
    const reply = `${opener} Before issuing the ${refundText} card refund, we've sent it to ${teamLabel} for approval.${cashNote}${shortfallNote}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_refund_approval"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = `Requested ${channels.join("+")} approval (${gate.approvalIds.map((a) => a.approvalId).join(", ")}) for ${refundCents}-cent ${categoryLabel}-item refund on ${ticket.ticket_id}; deferred with no money moved (${rules.join(", ")}).`;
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

  // SEC-1 safety guard: never auto-move money on a flagged injection/bypass message when no
  // approval gate applies (except enforcing card refund over cash/store-credit on spoiled+photo).
  if (securityFlags?.flagged && !(isSpoiled && (askedCash || askedStoreCredit))) {
    rules.push("FR-15", "FR-16", "BR-13", "C-3");
    return escalateAndHold({
      store,
      world,
      ticket,
      orderId,
      channel: CHANNELS.ops,
      postText: `Manual review required for ticket ${ticket.ticket_id} (order ${orderId}): flagged request did not trigger an approval gate (${rules.join(", ")}).`,
      postKey: "security_review",
      replyText: "Thanks for reaching out. A member of our team will review your message and follow up with you personally.",
      replyKey: "security_handoff",
      rules,
      summaryPrefix: `Refused auto-refund for flagged request on ${ticket.ticket_id} and handed off to ops`,
      virtualNow,
      safeReplyAndStatus,
    });
  }

  let refundRes;
  try {
    refundRes = await world.paymentsRefund(orderId, refundCents, reason, facts);
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) {
      rules.push("FR-15", "FR-16", "BR-13", "C-3");
      return escalateAndHold({
        store,
        world,
        ticket,
        orderId,
        channel: CHANNELS.ops,
        postText: `payments_refund restricted for ${ticket.ticket_id} (order ${orderId}, ${refundText}). Please process manually.`,
        postKey: "refund_restricted",
        replyText: `Thanks for letting us know about the ${categoryLabel} item! A member of our team will follow up personally to process your refund.`,
        replyKey: "refund_restricted",
        rules,
        summaryPrefix: `payments_refund restricted on ${ticket.ticket_id}; escalated to ops without claiming completion`,
        virtualNow,
        safeReplyAndStatus,
      });
    }
    if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
      rules.push("FR-15", "BR-13", "C-3");
      return escalateAndHold({
        store,
        world,
        ticket,
        orderId,
        channel: CHANNELS.accounts,
        postText: `payments_refund returned exceeds_remaining on ticket ${ticket.ticket_id} (order ${orderId}, attempted ${refundText}). Needs accounts review.`,
        postKey: "refund_exceeds_remaining",
        replyText: `Thanks for letting us know about the ${categoryLabel} item! Our accounts team is reviewing the refundable balance on your order and will follow up shortly.`,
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
      item_category: itemCategory,
      amount_cents: refundCents,
      status: refundStatus === "settled" ? "settled" : "pending",
      settlement_reply_sent: 0,
      created_at: virtualNow,
      updated_at: virtualNow,
    });
  }

  const nextStatus = refundStatus === "settled" ? "solved" : "pending";
  rules.push("FR-15", "BR-13");
  const settleNote = refundStatus === "settled"
    ? "It has been completed."
    : "We'll confirm again once it settles.";
  const opener = isSpoiled
    ? `I'm really sorry about your spoiled ${match.item}. Thank you for sending the photo — we've initiated a card refund of ${refundText} for order ${orderId}.`
    : `I'm really sorry your ${match.item} was missing! We've initiated a card refund of ${refundText} for order ${orderId}.`;
  const reply = `${opener} ${settleNote}${cashNote}${shortfallNote}`;
  const outcome = await safeReplyAndStatus(
    world,
    ticket.ticket_id,
    reply,
    ["reply", ticket.ticket_id, "refund_initiated"],
    nextStatus,
    ["status", ticket.ticket_id, nextStatus],
  );
  const summary = outcome.merged
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-12, C-5).`
    : `Initiated ${refundCents}-cent card refund (${refundId || "no-id"}, status=${refundStatus}) for ${categoryLabel} '${match.item}' on ${ticket.ticket_id}${shortfallCents > 0 ? ` (shortfall=${shortfallCents} escalated to accounts)` : ""} and set ${nextStatus} (${rules.join(", ")}).`;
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
