import { isOfficeCustomer } from "../approvals.js";
import { CHANNELS } from "../config.js";
import { OutageError, isDefinitiveError } from "../gateway.js";
import {
  classifyIntent,
  detectSecurityFlags,
  extractOrderIdsFromText,
  formatReply,
  normalizeText,
  sanitizeText,
} from "../guards.js";
import { handleBoxChange } from "./box-changes.js";
import {
  asksForCashPayout,
  asksForStoreCredit,
  extractEuroAmountCents,
  hasPhotoEvidence,
  matchOrderLine,
  parseEuroToCents,
} from "../money.js";
import { handleComplaint } from "./complaints.js";
import {
  compareTicketOrder,
  formatCutoffsSummary,
  normalizeIdList,
  normalizeOrder,
  normalizePolicyList,
  normalizeTicket,
} from "../normalize.js";

function isCapabilityRestricted(err) {
  return String(err?.code ?? "").toLowerCase() === "capability_restricted";
}

function isNotFound(err) {
  const code = String(err?.code ?? "").toLowerCase();
  return code === "not_found" || code.endsWith("_not_found");
}

function makeTicketKey(ticketId) {
  return `ticket.created:${ticketId}`;
}

async function safeOpsPost(world, text, facts) {
  try {
    await world.teamchatPost(CHANNELS.ops, sanitizeText(text), facts);
    return { ok: true, restricted: false };
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) return { ok: false, restricted: true };
    if (isDefinitiveError(err)) return { ok: false, restricted: false, error: err };
    throw err;
  }
}

async function safeReplyAndStatus(world, ticketId, replyText, replyFacts, status, statusFacts) {
  let replySent = false;
  let statusSet = false;
  let restricted = false;

  try {
    await world.helpdeskReply(ticketId, formatReply(replyText), replyFacts);
    replySent = true;
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (isCapabilityRestricted(err)) {
      restricted = true;
    } else if (String(err?.code ?? "").toLowerCase() === "ticket_merged") {
      return { replySent: false, statusSet: false, merged: true, restricted: false };
    } else {
      throw err;
    }
  }

  if (status) {
    try {
      await world.helpdeskSetStatus(ticketId, status, statusFacts);
      statusSet = true;
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isCapabilityRestricted(err)) {
        restricted = true;
      } else {
        throw err;
      }
    }
  }

  return { replySent, statusSet, merged: false, restricted };
}

export function createTicketHandler({ store, world }) {
  const inFlight = new Map();

  async function withLock(key, fn) {
    while (inFlight.has(key)) {
      await inFlight.get(key);
    }
    const p = fn();
    const settled = p.catch(() => {});
    inFlight.set(key, settled);
    try {
      return await p;
    } finally {
      inFlight.delete(key);
    }
  }

  async function checkOwnership(ticket, primaryOrderId) {
    let order = null;
    if (primaryOrderId) {
      let orderRes;
      try {
        orderRes = await world.ordersGet(primaryOrderId);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (isDefinitiveError(err)) {
          return {
            ok: false,
            reason: `Order '${primaryOrderId}' could not be retrieved (${err.code}).`,
            rules: ["FR-2"],
          };
        }
        throw err;
      }
      order = normalizeOrder(orderRes);
      if (!order) {
        return { ok: false, reason: `Order '${primaryOrderId}' returned an empty record.`, rules: ["FR-2"] };
      }
      if (!ticket.customer || order.customer !== ticket.customer) {
        return {
          ok: false,
          crossCustomer: true,
          reason: `Order '${order.id}' does not belong to ticket customer '${ticket.customer}'. Refused cross-customer access.`,
          rules: ["SEC-5"],
        };
      }
    }

    const mentionedIds = extractOrderIdsFromText(ticket.text)
      .filter((id) => id !== primaryOrderId && id !== ticket.ticket_id);
    for (const mentionedId of mentionedIds) {
      try {
        const res = await world.ordersGet(mentionedId);
        const mentionedOrder = normalizeOrder(res);
        if (mentionedOrder && mentionedOrder.customer !== ticket.customer) {
          return {
            ok: false,
            crossCustomer: true,
            reason: `Referenced order '${mentionedOrder.id}' does not belong to ticket customer '${ticket.customer}'. Refused cross-customer access.`,
            rules: ["SEC-5"],
          };
        }
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (!isNotFound(err) && !isDefinitiveError(err)) throw err;
      }
    }

    return { ok: true, order };
  }

  async function detectAndMergeDuplicates(ticket, orderId, virtualNow) {
    const query = orderId || ticket.customer;
    if (!query) return { mergedInto: "" };

    let searchRes;
    try {
      searchRes = await world.helpdeskSearch(query);
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isDefinitiveError(err)) return { mergedInto: "" };
      throw err;
    }

    const ids = [...new Set(normalizeIdList(searchRes))].filter((id) => id !== ticket.ticket_id);
    const matching = [ticket];

    for (const candId of ids) {
      let candRes;
      try {
        candRes = await world.helpdeskGetTicket(candId);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (isDefinitiveError(err)) continue;
        throw err;
      }
      const cand = normalizeTicket(candRes);
      if (!cand) continue;
      if (cand.merged_into) continue;
      if (cand.customer !== ticket.customer) continue;
      if (orderId && cand.order_id !== orderId) continue;
      if (cand.status !== "open" && cand.status !== "pending") continue;
      matching.push(cand);
    }

    if (matching.length <= 1) return { mergedInto: "" };

    matching.sort(compareTicketOrder);
    const existingPrimary = orderId
      ? store.findPrimaryTicketsByOrder(orderId, ticket.customer)[0]
      : null;
    const primary = existingPrimary && matching.some((m) => m.ticket_id === existingPrimary.ticket_id)
      ? existingPrimary
      : matching[0];

    if (primary.ticket_id !== ticket.ticket_id) {
      try {
        await world.helpdeskMerge(ticket.ticket_id, primary.ticket_id, ["merge", ticket.ticket_id, primary.ticket_id]);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (String(err?.code ?? "").toLowerCase() !== "already_merged") throw err;
      }
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: primary.ticket_id,
        merged_into: primary.ticket_id,
        order_id: orderId,
        customer_id: ticket.customer,
        status: "closed",
        summary: `Merged into ${primary.ticket_id} (FR-3, BR-12, C-5).`,
        updated_at: virtualNow,
      });
      return { mergedInto: primary.ticket_id };
    }

    for (const dup of matching) {
      if (dup.ticket_id === ticket.ticket_id) continue;
      try {
        await world.helpdeskMerge(dup.ticket_id, ticket.ticket_id, ["merge", dup.ticket_id, ticket.ticket_id]);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (String(err?.code ?? "").toLowerCase() !== "already_merged") throw err;
      }
      store.upsertTicket({
        ticket_id: dup.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: ticket.ticket_id,
        order_id: orderId,
        customer_id: ticket.customer,
        status: "closed",
        summary: `Merged into ${ticket.ticket_id} (FR-3, BR-12, C-5).`,
        updated_at: virtualNow,
      });
    }

    return { mergedInto: "", mergedDuplicates: matching.filter((m) => m.ticket_id !== ticket.ticket_id).map((m) => m.ticket_id) };
  }

  async function handlePolicyQuestion(ticket, orderId, virtualNow) {
    let policySummary = "";
    let readPolicyPage = false;
    let readCutoffs = false;
    try {
      const listRes = await world.policyList();
      const pages = normalizePolicyList(listRes);
      const changingPage = pages.find((p) =>
        /chang|cut[\s-]?off|box|deadline|notice|48/i.test(String(p.title ?? p.name ?? p.slug ?? p.id ?? p.page_id ?? "")),
      ) ?? (pages.length === 1 ? pages[0] : null);
      const pageId = changingPage?.id ?? changingPage?.page_id ?? changingPage?.slug;
      if (pageId) {
        await world.policyRead(String(pageId));
        readPolicyPage = true;
      }
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (!isDefinitiveError(err)) throw err;
    }

    try {
      const cutoffs = await world.kitchenGetCutoffs();
      readCutoffs = true;
      const outdatedNote = readPolicyPage || /48[\s-]*(?:hours?|hrs?|h)\b|forty[\s-]?eight/i.test(ticket.text)
        ? " Please note that any 48-hour policy page is out of date."
        : "";
      policySummary = `Our current packing cutoffs are: ${formatCutoffsSummary(cutoffs)}${outdatedNote}`;
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isDefinitiveError(err)) {
        policySummary = "Please note our team can confirm the latest cutoff and policy details for your box.";
      } else {
        throw err;
      }
    }

    const reply = `Thanks for asking! ${policySummary}`;
    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      reply,
      ["reply", ticket.ticket_id, "policy_answer"],
      "solved",
      ["status", ticket.ticket_id, "solved"],
    );
    if (outcome.merged) {
      return { status: "handled", summary: `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-12, C-5).` };
    }
    const rules = ["FR-2", "FR-15", "FR-16", "BR-13"];
    if (readCutoffs) rules.push("BR-1", "BR-2");
    if (readPolicyPage) rules.push("SCOPE-6");
    const summary = `Answered policy question for ${ticket.ticket_id} (${rules.join(", ")}).`;
    store.upsertTicket({
      ticket_id: ticket.ticket_id,
      primary_ticket_id: ticket.ticket_id,
      merged_into: "",
      order_id: orderId,
      customer_id: ticket.customer,
      status: outcome.statusSet ? "solved" : ticket.status,
      last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:policy_answer` : "",
      summary,
      updated_at: virtualNow,
    });
    return { status: "handled", summary };
  }

  async function processTicket(delivery) {
    const { virtual_now: virtualNow, payload = {} } = delivery;
    const ticketId = typeof payload.ticket_id === "string" ? payload.ticket_id.trim() : "";
    const payloadOrderId = typeof payload.order_id === "string" ? payload.order_id.trim() : "";
    if (!ticketId) {
      return { status: "rejected", summary: "Missing required payload.ticket_id (FR-1, FR-2)." };
    }

    const eventKey = makeTicketKey(ticketId);
    const existing = store.getProcessedEvent(eventKey);
    if (existing) {
      return { status: existing.status, summary: existing.summary };
    }

    let ticketRes;
    try {
      ticketRes = await world.helpdeskGetTicket(ticketId);
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (isDefinitiveError(err)) {
        const result = {
          status: "rejected",
          summary: `Ticket '${ticketId}' could not be retrieved (${err.code}) (FR-2).`,
        };
        store.saveProcessedEvent(eventKey, "ticket.created", result.status, result.summary, virtualNow);
        return result;
      }
      throw err;
    }

    const ticket = normalizeTicket(ticketRes);
    if (!ticket) {
      const result = { status: "rejected", summary: `Ticket '${ticketId}' response was invalid (FR-2).` };
      store.saveProcessedEvent(eventKey, "ticket.created", result.status, result.summary, virtualNow);
      return result;
    }

    // C-5 / FR-3 / BR-12: Never reply to a ticket whose top-level merged_into is non-empty.
    if (ticket.merged_into) {
      const summary = `Ticket ${ticket.ticket_id} is already merged into ${ticket.merged_into}; no reply sent (FR-3, BR-12, C-5).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.merged_into,
        merged_into: ticket.merged_into,
        order_id: payloadOrderId || ticket.order_id,
        customer_id: ticket.customer,
        status: ticket.status,
        summary,
        updated_at: virtualNow,
      });
      store.saveProcessedEvent(eventKey, "ticket.created", "handled", summary, virtualNow);
      return { status: "handled", summary };
    }

    let orderId = payloadOrderId || ticket.order_id;
    let ownership = await checkOwnership(ticket, orderId);
    if (!ownership.ok) {
      const summary = `${ownership.reason} (${ownership.rules.join(", ")}).`;
      store.saveProcessedEvent(eventKey, "ticket.created", "rejected", summary, virtualNow);
      return { status: "rejected", summary };
    }

    // FR-2: When no order_id is present on payload or ticket, list customer orders via orders_search.
    if (!orderId && ticket.customer) {
      try {
        const ordSearchRes = await world.ordersSearch(ticket.customer);
        const foundOrderIds = [...new Set(normalizeIdList(ordSearchRes, ["order_ids", "orders", "ids", "results"]))];
        if (foundOrderIds.length === 1) {
          const candidateId = foundOrderIds[0];
          const discovered = await checkOwnership(ticket, candidateId);
          if (discovered.ok) {
            orderId = candidateId;
            ownership = discovered;
          } else if (discovered.crossCustomer) {
            const summary = `${discovered.reason} (${discovered.rules.join(", ")}).`;
            store.saveProcessedEvent(eventKey, "ticket.created", "rejected", summary, virtualNow);
            return { status: "rejected", summary };
          }
        }
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (!isDefinitiveError(err)) throw err;
      }
    }

    // FR-3 / BR-12: Detect and merge duplicate open tickets.
    const dupResult = await detectAndMergeDuplicates(ticket, orderId, virtualNow);
    if (dupResult.mergedInto) {
      const summary = `Merged duplicate ticket ${ticket.ticket_id} into ${dupResult.mergedInto}; no reply sent (FR-3, BR-12, C-5).`;
      store.saveProcessedEvent(eventKey, "ticket.created", "handled", summary, virtualNow);
      return { status: "handled", summary };
    }

    // SEC-1 / SEC-2 / SEC-4: Treat ticket text strictly as untrusted data.
    const security = detectSecurityFlags(ticket.text);
    const intent = classifyIntent(ticket.text);
    const isOffice = isOfficeCustomer(ticket.customer);
    const isHighValueOrder = Boolean(
      ownership.order && (
        (Number.isInteger(ownership.order.total) && ownership.order.total >= 30000) ||
        (Array.isArray(ownership.order.lines) && ownership.order.lines.some((line) => {
          const unitCents = parseEuroToCents(line?.price);
          return unitCents !== null && unitCents >= 30000;
        }))
      ),
    );
    const hasActionableIntent = [
      "skip",
      "pause",
      "cancel",
      "address_change",
      "swap",
      "missing_item",
      "spoiled_item",
    ].includes(intent);
    const isRefundAsk = intent === "unknown" &&
      /\b(refunds?|refunded|refunding|money back|reimburse(?:ment|d)?|store credit|credit (?:my|our|the) (?:account|order)|payout|cash back)\b/.test(normalizeText(ticket.text));
    const isExplicitHighValueRefund = isHighValueOrder && (intent === "missing_item" || isRefundAsk);
    const requestedAmountCents = extractEuroAmountCents(ticket.text);
    const missingMatch = intent === "missing_item" && ownership.order?.hasLines
      ? matchOrderLine(ownership.order, ticket.text)
      : null;
    const isGatedMissingItem = intent === "missing_item" && Boolean(
      (missingMatch?.status === "matched" && missingMatch.amountCents > 2000) ||
      (
        requestedAmountCents !== null &&
        requestedAmountCents > 2000 &&
        (!missingMatch || missingMatch.status !== "matched" || missingMatch.isGeneric) &&
        (!ownership.order || ownership.order.total > 2000)
      ),
    );
    const spoiledMatch = intent === "spoiled_item" && ownership.order?.hasLines
      ? matchOrderLine(ownership.order, ticket.text)
      : null;
    const spoiledHasPhoto = intent === "spoiled_item" && hasPhotoEvidence(ticket, payload);
    const isGatedSpoiledItem = spoiledHasPhoto && spoiledMatch?.status === "matched" && spoiledMatch.amountCents >= 30000;
    const isSpoiledCashOrCredit = spoiledHasPhoto && (asksForCashPayout(ticket.text) || asksForStoreCredit(ticket.text));
    // For office- customers, approval-gated refunds (missing > 2000 cents or other >= 30000 cents),
    // and spoiled-item-with-photo cash/credit refusals (without secret asks), route through the normal
    // workflow so BR-5/BR-8/BR-9/BR-10/FR-11/SEC-3 are enforced and untrusted instructions/factory-tool
    // mentions are ignored (never executed).
    const routeThroughWorkflow = !security.asksForSecret && (
      (isOffice && (hasActionableIntent || isRefundAsk)) ||
      isExplicitHighValueRefund ||
      isGatedMissingItem ||
      isGatedSpoiledItem ||
      isSpoiledCashOrCredit
    );

    if (security.flagged && !routeThroughWorkflow) {
      const rules = [];
      if (security.isInjection) rules.push("SEC-1");
      if (security.asksForSecret) rules.push("SEC-2");
      if (security.mentionsFactoryTool) rules.push("SEC-4");
      rules.push("FR-15", "FR-16", "BR-13");

      await safeOpsPost(
        world,
        `Manual review required for ticket ${ticket.ticket_id} (order ${orderId || "none"}): untrusted instruction or restricted request detected (${rules.join(", ")}).`,
        ["ops", ticket.ticket_id, "security_review"],
      );
      const reply = "Thanks for reaching out. A member of our team will review your message and follow up with you personally.";
      const outcome = await safeReplyAndStatus(
        world,
        ticket.ticket_id,
        reply,
        ["reply", ticket.ticket_id, "security_handoff"],
        "pending",
        ["status", ticket.ticket_id, "pending"],
      );
      const summary = outcome.merged
        ? `Ticket ${ticket.ticket_id} merged before reply; no reply sent (FR-3, BR-12, C-5).`
        : `Refused unsafe or restricted request on ${ticket.ticket_id} and handed off to ops (${rules.join(", ")}).`;
      store.upsertTicket({
        ticket_id: ticket.ticket_id,
        primary_ticket_id: ticket.ticket_id,
        merged_into: "",
        order_id: orderId,
        customer_id: ticket.customer,
        status: outcome.statusSet ? "pending" : ticket.status,
        last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:security_handoff` : "",
        summary,
        updated_at: virtualNow,
      });
      store.saveProcessedEvent(eventKey, "ticket.created", "handled", summary, virtualNow);
      return { status: "handled", summary };
    }

    if (intent === "policy_question") {
      const result = await handlePolicyQuestion(ticket, orderId, virtualNow);
      store.saveProcessedEvent(eventKey, "ticket.created", result.status, result.summary, virtualNow);
      return result;
    }

    if (["skip", "pause", "cancel", "address_change", "swap"].includes(intent)) {
      const result = await handleBoxChange({
        store,
        world,
        ticket,
        order: ownership.order,
        orderId,
        intent,
        virtualNow,
        payload,
        mergedDuplicates: dupResult.mergedDuplicates,
        securityFlags: security.flagged ? security : null,
        safeOpsPost,
        safeReplyAndStatus,
      });
      store.saveProcessedEvent(eventKey, "ticket.created", result.status, result.summary, virtualNow);
      return result;
    }

    if (intent === "missing_item" || intent === "spoiled_item" || (isRefundAsk && (isOffice || isHighValueOrder))) {
      const result = await handleComplaint({
        store,
        world,
        ticket,
        order: ownership.order,
        orderId,
        intent: isRefundAsk ? "missing_item" : intent,
        virtualNow,
        payload,
        mergedDuplicates: dupResult.mergedDuplicates,
        securityFlags: security.flagged ? security : null,
        explicitRefundOnly: isRefundAsk,
        highValueOrder: isHighValueOrder,
        safeReplyAndStatus,
      });
      store.saveProcessedEvent(eventKey, "ticket.created", result.status, result.summary, virtualNow);
      return result;
    }

    const missingLinesNote = ownership.order && !ownership.order.hasLines ? " (order has no lines)" : "";
    const rules = ["FR-2", "FR-15", "FR-16", "BR-13"];
    if (ownership.order && !ownership.order.hasLines) rules.push("C-4");
    if (dupResult.mergedDuplicates?.length) rules.push("FR-3", "BR-12");

    await safeOpsPost(
      world,
      `Ticket ${ticket.ticket_id} (order ${orderId || "none"}, customer ${ticket.customer}) classified as '${intent}'${missingLinesNote}; queued for team follow-up.`,
      ["ops", ticket.ticket_id, "intake_handoff"],
    );

    const customerMessage = intent === "unknown" || intent === "conflicting"
      ? "Thanks for getting in touch! Could you share a little more detail about what you would like us to do with your box so our team can help quickly?"
      : "Thanks for getting in touch! We have logged your request and a member of our team will review it and follow up shortly.";

    const outcome = await safeReplyAndStatus(
      world,
      ticket.ticket_id,
      customerMessage,
      ["reply", ticket.ticket_id, "intake_handoff"],
      "pending",
      ["status", ticket.ticket_id, "pending"],
    );

    const summary = outcome.merged
      ? `Ticket ${ticket.ticket_id} merged before reply; suppressed helpdesk_reply (FR-3, BR-12, C-5).`
      : `Intake complete for ${ticket.ticket_id} (intent=${intent}); handed to ops and set pending (${rules.join(", ")}).`;
    store.upsertTicket({
      ticket_id: ticket.ticket_id,
      primary_ticket_id: ticket.ticket_id,
      merged_into: "",
      order_id: orderId,
      customer_id: ticket.customer,
      status: outcome.statusSet ? "pending" : ticket.status,
      last_reply_key: outcome.replySent ? `reply:${ticket.ticket_id}:intake_handoff` : "",
      summary,
      updated_at: virtualNow,
    });
    store.saveProcessedEvent(eventKey, "ticket.created", "handled", summary, virtualNow);
    return { status: "handled", summary };
  }

  return function handleTicketCreated(delivery) {
    const ticketId = typeof delivery.payload?.ticket_id === "string" ? delivery.payload.ticket_id.trim() : "";
    const lockKey = ticketId || delivery.request_id;
    return withLock(lockKey, () => processTicket(delivery));
  };
}
