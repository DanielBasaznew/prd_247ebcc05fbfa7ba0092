import { requestOfficeApprovalGate, isOfficeCustomer } from "../approvals.js";
import { addIsoWeeks, evaluateCutoff, isValidIsoWeek } from "../cutoffs.js";
import {
  checkAllergenConflict,
  extractDeliveryDayFromText,
  extractIsoWeekFromText,
  extractNewAddressFromText,
  extractPauseWeeksFromText,
  extractSubscriptionId,
  extractSwapTargetMeal,
} from "../extractors.js";
import { OutageError, isDefinitiveError } from "../gateway.js";
import { normalizeSubscription } from "../normalize.js";

function isCapabilityRestricted(err) {
  return String(err?.code ?? "").toLowerCase() === "capability_restricted";
}

function isNotFound(err) {
  const code = String(err?.code ?? "").toLowerCase();
  return code === "not_found" || code.endsWith("_not_found");
}

function cutoffNote(cutoff) {
  if (cutoff.rolledOver) {
    return ` Because the ${cutoff.deliveryDayLabel} packing cutoff (${cutoff.cutoffSpec} ${cutoff.tz}) has passed, this change applies to the following week (${cutoff.effectiveWeek}).`;
  }
  return ` This applies to your upcoming ${cutoff.deliveryDayLabel} box (${cutoff.effectiveWeek}).`;
}

function buildActionSpec({ intent, subscriptionId, orderId, ticketId, cutoff, ticketText, newAddress, targetMeal }) {
  if (intent === "skip") {
    const requestedWeek = extractIsoWeekFromText(ticketText);
    const week = requestedWeek && isValidIsoWeek(requestedWeek) && !(cutoff.rolledOver && requestedWeek === cutoff.originalWeek)
      ? requestedWeek
      : cutoff.effectiveWeek;
    return {
      tool: "subscription_skip",
      args: { subscription_id: subscriptionId, week },
      facts: ["skip", ticketId, subscriptionId, week],
      packingKind: "skip",
      ruleId: "FR-4",
      confirmText: `We've skipped your ${cutoff.deliveryDayLabel} box for week ${week}.${cutoffNote(cutoff)}`,
      reason: `Office customer skip request for ${subscriptionId} (${week})`,
    };
  }

  if (intent === "pause") {
    const requestedWeek = extractIsoWeekFromText(ticketText);
    const pauseWeeks = extractPauseWeeksFromText(ticketText);
    let untilWeek;
    if (requestedWeek && isValidIsoWeek(requestedWeek)) {
      untilWeek = cutoff.rolledOver && requestedWeek === cutoff.originalWeek
        ? addIsoWeeks(requestedWeek, 1)
        : requestedWeek;
    } else if (pauseWeeks > 0) {
      untilWeek = addIsoWeeks(cutoff.effectiveWeek, pauseWeeks);
    } else {
      untilWeek = cutoff.effectiveWeek;
    }
    return {
      tool: "subscription_pause",
      args: { subscription_id: subscriptionId, until_week: untilWeek },
      facts: ["pause", ticketId, subscriptionId, untilWeek],
      packingKind: "pause",
      ruleId: "FR-5",
      confirmText: `We've paused your subscription until week ${untilWeek}.${cutoffNote(cutoff)}`,
      reason: `Office customer pause request for ${subscriptionId} until ${untilWeek}`,
    };
  }

  if (intent === "cancel") {
    return {
      tool: "subscription_cancel",
      args: { subscription_id: subscriptionId },
      facts: ["cancel", ticketId, subscriptionId],
      packingKind: null,
      ruleId: "FR-6",
      confirmText: `We've cancelled your subscription ${subscriptionId}.${cutoffNote(cutoff)}`,
      reason: `Office customer cancellation request for ${subscriptionId}`,
    };
  }

  if (intent === "address_change") {
    return {
      tool: "orders_update_address",
      args: { order_id: orderId, address: newAddress },
      facts: ["address", ticketId, orderId, cutoff.effectiveWeek],
      packingKind: null,
      ruleId: "FR-7",
      confirmText: `We've updated the delivery address on order ${orderId} to ${newAddress}.${cutoffNote(cutoff)}`,
      reason: `Office customer address change on ${orderId} to ${newAddress}`,
    };
  }

  return {
    tool: "subscription_swap",
    args: { subscription_id: subscriptionId, meal: targetMeal.item },
    facts: ["swap", ticketId, subscriptionId, targetMeal.item.toLowerCase()],
    packingKind: "swap",
    ruleId: "FR-8",
    confirmText: `We've swapped your meal to ${targetMeal.item}.${cutoffNote(cutoff)}`,
    reason: `Office customer meal swap on ${subscriptionId} to ${targetMeal.item}`,
  };
}

async function invokeBoxMutation(world, spec) {
  if (spec.tool === "subscription_skip") {
    return world.subscriptionSkip(spec.args.subscription_id, spec.args.week, spec.facts);
  }
  if (spec.tool === "subscription_pause") {
    return world.subscriptionPause(spec.args.subscription_id, spec.args.until_week, spec.facts);
  }
  if (spec.tool === "subscription_cancel") {
    return world.subscriptionCancel(spec.args.subscription_id, spec.facts);
  }
  if (spec.tool === "orders_update_address") {
    return world.ordersUpdateAddress(spec.args.order_id, spec.args.address, spec.facts);
  }
  return world.subscriptionSwap(spec.args.subscription_id, spec.args.meal, spec.facts);
}

export async function handleBoxChange({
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
  safeOpsPost,
  safeReplyAndStatus,
}) {
  const needsSubscription = intent !== "address_change";
  const rules = ["FR-2"];
  if (mergedDuplicates?.length) rules.push("FR-3", "BR-11");
  if (securityFlags?.isInjection) rules.push("SEC-1");
  if (securityFlags?.mentionsFactoryTool) rules.push("SEC-4");

  let cutoffsRes;
  try {
    cutoffsRes = await world.kitchenGetCutoffs();
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isDefinitiveError(err)) {
      return {
        status: "rejected",
        summary: `Live packing cutoffs unavailable (${err.code}); no change made (${rules.join(", ")}).`,
      };
    }
    throw err;
  }

  let subscriptionId = "";
  let subscription = null;

  if (needsSubscription) {
    subscriptionId = extractSubscriptionId(ticket.text, order, payload);
    if (!subscriptionId) {
      rules.push("FR-15", "FR-16", "BR-12", "BR-15", "C-4");
      await safeOpsPost(
        world,
        `Ticket ${ticket.ticket_id} (order ${orderId || "none"}, customer ${ticket.customer}) requested '${intent}' but no subscription_id was found. Needs manual lookup.`,
        ["ops", ticket.ticket_id, "missing_subscription"],
      );
      const reply = "Thanks for getting in touch! We couldn't find the subscription ID linked to your request yet. Could you reply with your subscription ID? Our team will follow up shortly.";
      const outcome = await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        reply,
        ["reply", ticket.ticket_id, "missing_subscription"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      const summary = outcome.merged
        ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
        : `No subscription_id found for ${intent} on ${ticket.ticket_id}; posted to ops, asked customer, and set pending (${rules.join(", ")}).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: "",
        order_id: orderId,
        customer_id: ticket.customer,
        status: outcome.statusSet ? "pending" : ticket.status,
        last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:missing_subscription` : "",
        summary,
        updated_at: virtualNow,
      });
      return { status: "handled", summary };
    }

    try {
      const subRes = await world.ordersGetSubscription(subscriptionId);
      subscription = normalizeSubscription(subRes);
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isNotFound(err) || isDefinitiveError(err)) {
        rules.push("FR-15", "FR-16", "BR-12", "BR-15", "C-4");
        await safeOpsPost(
          world,
          `Ticket ${ticket.ticket_id} requested '${intent}' for subscription '${subscriptionId}', which could not be retrieved (${err.code}).`,
          ["ops", ticket.ticket_id, "subscription_lookup_failed"],
        );
        const reply = "Thanks for getting in touch! We couldn't locate that subscription just now. Could you double-check your subscription ID? Our team will follow up shortly.";
        const outcome = await safeReplyAndStatus(
          world,
          ticket.ticket_id,
          reply,
          ["reply", ticket.ticket_id, "subscription_lookup_failed"],
          "pending",
          ["status", ticket.ticket_id, "pending"],
        );
        const summary = `Subscription '${subscriptionId}' not found for ${ticket.ticket_id}; posted to ops and set pending (${rules.join(", ")}).`;
        store.upsertTicket({
          ticket_id: ticket.ticket_id,
          primary_ticket_id: ticket.ticket_id,
          merged_into: "",
          order_id: orderId,
          customer_id: ticket.customer,
          status: outcome.statusSet ? "pending" : ticket.status,
          last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:subscription_lookup_failed` : "",
          summary,
          updated_at: virtualNow,
        });
        return { status: "handled", summary };
      }
      throw err;
    }

    if (subscription?.customer && subscription.customer !== ticket.customer) {
      return {
        status: "rejected",
        summary: `Subscription '${subscriptionId}' does not belong to ticket customer '${ticket.customer}'. Refused cross-customer access (SEC-5).`,
      };
    }
  }

  const mentionedDay = extractDeliveryDayFromText(ticket.text);
  const cutoff = evaluateCutoff({
    virtualNow,
    cutoffsRes,
    deliveryDay: mentionedDay || subscription?.delivery_day || "",
    deliveredAt: order?.delivered_at || "",
  });

  rules.push("NFR-4", "BR-1", "C-6");
  if (cutoff.deliveryDay === "thu") rules.push("BR-18");
  if (cutoff.changeOrderApplied) rules.push("BR-17");
  if (cutoff.rolledOver) rules.push("BR-2");

  let newAddress = "";
  if (intent === "address_change") {
    if (!orderId) {
      rules.push("FR-15", "FR-16", "BR-12", "BR-15");
      await safeOpsPost(world, `Ticket ${ticket.ticket_id} requested address change with no order_id.`, ["ops", ticket.ticket_id, "missing_order"]);
      await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        "Thanks for getting in touch! Could you confirm which order ID you'd like us to update the delivery address for?",
        ["reply", ticket.ticket_id, "missing_order"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      return { status: "handled", summary: `Missing order_id for address change on ${ticket.ticket_id}; set pending (${rules.join(", ")}).` };
    }
    newAddress = extractNewAddressFromText(ticket.text);
    if (!newAddress) {
      rules.push("FR-7", "FR-15", "BR-12");
      const outcome = await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        "We'd be happy to update your delivery address! Could you please send us the full new address you'd like us to use?",
        ["reply", ticket.ticket_id, "missing_address"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      const summary = `Asked ${ticket.ticket_id} for new delivery address and set pending (${rules.join(", ")}).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: "",
        order_id: orderId,
        customer_id: ticket.customer,
        status: outcome.statusSet ? "pending" : ticket.status,
        last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:missing_address` : "",
        summary,
        updated_at: virtualNow,
      });
      return { status: "handled", summary };
    }
  }

  let targetMeal = null;
  if (intent === "swap") {
    targetMeal = extractSwapTargetMeal(ticket.text, order, subscription);
    if (!targetMeal) {
      rules.push("FR-8", "FR-15", "BR-12");
      const outcome = await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        "We'd be glad to help with a meal swap! Could you let us know which meal you'd like to swap into your box?",
        ["reply", ticket.ticket_id, "missing_swap_meal"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      const summary = `Asked ${ticket.ticket_id} to specify target meal for swap and set pending (${rules.join(", ")}).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: "",
        order_id: orderId,
        customer_id: ticket.customer,
        status: outcome.statusSet ? "pending" : ticket.status,
        last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:missing_swap_meal` : "",
        summary,
        updated_at: virtualNow,
      });
      return { status: "handled", summary };
    }

    const allergenCheck = checkAllergenConflict({ targetMeal, order, subscription });
    if (allergenCheck.blocked) {
      rules.push("FR-8", "FR-15", "BR-3", "BR-12");
      const listText = allergenCheck.conflicts.join(", ");
      const reply = `Sorry, we can't swap your meal to ${targetMeal.item} because it contains ${listText}, which is listed as an allergen on your subscription. For your safety, we haven't made this swap. Please let us know if you'd like to choose another meal!`;
      const outcome = await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        reply,
        ["reply", ticket.ticket_id, "allergen_blocked"],
        "solved",
        ["status", ticket.ticket_id, "solved"],
      );
      const summary = outcome.merged
        ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
        : `Blocked meal swap to '${targetMeal.item}' on ${ticket.ticket_id} due to declared allergen conflict (${listText}); set solved (${rules.join(", ")}).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: "",
        order_id: orderId,
        customer_id: ticket.customer,
        status: outcome.statusSet ? "solved" : ticket.status,
        last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:allergen_blocked` : "",
        summary,
        updated_at: virtualNow,
      });
      return { status: "handled", summary };
    }
    rules.push("BR-3");
  }

  const spec = buildActionSpec({
    intent,
    subscriptionId,
    orderId,
    ticketId: ticket.ticket_id,
    cutoff,
    ticketText: ticket.text,
    newAddress,
    targetMeal,
  });
  rules.push(spec.ruleId);

  // Office-orders approval gate hook (BR-8, amount=0 cents; resumed in Issue 3).
  if (isOfficeCustomer(ticket.customer)) {
    const gate = await requestOfficeApprovalGate({
      store,
      world,
      ticketId: ticket.ticket_id,
      orderId,
      customerId: ticket.customer,
      tool: spec.tool,
      args: spec.args,
      facts: spec.facts,
      reason: spec.reason,
      virtualNow,
      amount: 0,
      meta: {
        intent,
        packingKind: spec.packingKind,
        iso_week: cutoff.effectiveWeek,
        delivery_day: cutoff.deliveryDay,
        deliveryDayLabel: cutoff.deliveryDayLabel,
        subscription_id: subscriptionId,
        rolledOver: cutoff.rolledOver,
      },
    });
    if (!gate.ok) {
      if (isCapabilityRestricted(gate.error)) {
        rules.push("FR-15", "FR-16", "BR-12");
        await safeOpsPost(world, `Approval tool restricted for office ticket ${ticket.ticket_id} (${spec.tool}).`, ["ops", ticket.ticket_id, "approval_restricted"]);
        await safeReplyAndStatus(
          world,
          ticket.ticket_id,
          "Thanks for getting in touch! A member of our team will review and follow up on your office request shortly.",
          ["reply", ticket.ticket_id, "approval_restricted"],
          "pending",
          ["status", ticket.ticket_id, "pending"],
        );
        return { status: "handled", summary: `Approval restricted for ${ticket.ticket_id}; handed to ops without mutation (${rules.join(", ")}).` };
      }
      return { status: "rejected", summary: `Approval request failed for ${ticket.ticket_id} (${gate.error.code}); no mutation made (${rules.join(", ")}).` };
    }

    rules.push("FR-11", "FR-15", "BR-8", "BR-12", "C-3");
    const reply = `Thanks for getting in touch! Because this is an office account, we've sent your request for approval in our office orders team before making any change.${cutoffNote(cutoff)}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "awaiting_office_approval"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );
    const summary = `Requested office-orders approval (${gate.approvalId}) for ${spec.tool} on ${ticket.ticket_id}; deferred with no mutation (${rules.join(", ")}).`;
    store.upsertTicket({
      ticket_id: ticket.ticket_id,
      primary_ticket_id: ticket.ticket_id,
      merged_into: "",
      order_id: orderId,
      customer_id: ticket.customer,
      status: outcome.statusSet ? "pending" : ticket.status,
      last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:awaiting_office_approval` : "",
      summary,
      updated_at: virtualNow,
    });
    return { status: "deferred", summary };
  }

  try {
    await invokeBoxMutation(world, spec);
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) {
      rules.push("FR-15", "FR-16", "BR-12");
      await safeOpsPost(world, `Action '${spec.tool}' is restricted on ticket ${ticket.ticket_id}; please complete manually.`, ["ops", ticket.ticket_id, "capability_restricted"]);
      await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        "Thanks for getting in touch! A member of our team will follow up personally to take care of this change for you.",
        ["reply", ticket.ticket_id, "capability_restricted"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      return { status: "handled", summary: `Action '${spec.tool}' restricted for ${ticket.ticket_id}; handed to ops without claiming completion (${rules.join(", ")}).` };
    }
    if (isDefinitiveError(err)) {
      return { status: "rejected", summary: `Action '${spec.tool}' refused (${err.code}) on ${ticket.ticket_id} (${rules.join(", ")}).` };
    }
    throw err;
  }

  if (spec.packingKind) {
    store.recordPackingEvent({
      iso_week: cutoff.effectiveWeek,
      delivery_day: cutoff.deliveryDay,
      action_id: `${spec.packingKind}:${ticket.ticket_id}`,
      kind: spec.packingKind,
      ticket_id: ticket.ticket_id,
      subscription_id: subscriptionId,
      created_at: virtualNow,
    });
  }

  rules.push("FR-15", "BR-12");
  const outcome = await safeReplyAndStatus(
    world,
    ticket.ticket_id,
    spec.confirmText,
    ["reply", ticket.ticket_id, `${intent}_done`],
    "solved",
    ["status", ticket.ticket_id, "solved"],
  );
  const summary = outcome.merged
    ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-11, C-5).`
    : `Executed ${spec.tool} for ${ticket.ticket_id} (week=${cutoff.effectiveWeek}, day=${cutoff.deliveryDayLabel}, rolledOver=${cutoff.rolledOver}) and set solved (${rules.join(", ")}).`;

  store.upsertTicket({
    ticket_id: ticket.ticket_id,
    primary_ticket_id: ticket.ticket_id,
    merged_into: "",
    order_id: orderId,
    customer_id: ticket.customer,
    status: outcome.statusSet ? "solved" : ticket.status,
    last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:${intent}_done` : "",
    summary,
    updated_at: virtualNow,
  });
  return { status: "handled", summary };
}
