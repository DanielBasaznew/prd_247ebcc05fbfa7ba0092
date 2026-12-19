import {
  approvalRuleIds,
  findPendingActionByApprovalId,
  parseActionMeta,
  parsePendingApprovals,
  parseRequiredChannels,
} from "../approvals.js";
import { CHANNELS, DUBLIN_TZ } from "../config.js";
import {
  DELIVERY_DAY_LABELS,
  isValidIsoWeek,
  normalizeDeliveryDay,
  previousIsoWeekFromVirtualNow,
} from "../cutoffs.js";
import { OutageError, isDefinitiveError } from "../gateway.js";
import { formatReply, sanitizeText } from "../guards.js";
import { formatCentsAsEuro } from "../money.js";

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function isCapabilityRestricted(err) {
  return String(err?.code ?? "").toLowerCase() === "capability_restricted";
}

function parseJson(raw, fallback) {
  try {
    const val = JSON.parse(raw ?? "null");
    return val ?? fallback;
  } catch {
    return fallback;
  }
}

export function buildPackingReportSummary(week, events) {
  const counts = {
    tue: { skip: 0, pause: 0, swap: 0 },
    thu: { skip: 0, pause: 0, swap: 0 },
    sat: { skip: 0, pause: 0, swap: 0 },
  };

  for (const ev of events) {
    const dayKey = normalizeDeliveryDay(ev.delivery_day);
    const kind = String(ev.kind ?? "").trim().toLowerCase();
    if (!dayKey || !counts[dayKey]) continue;
    if (kind === "skip" || kind === "pause" || kind === "swap") {
      counts[dayKey][kind] += 1;
    }
  }

  const lines = [`Packing report for ${week} (${DUBLIN_TZ}):`];
  let totalSkip = 0;
  let totalPause = 0;
  let totalSwap = 0;

  for (const dayKey of ["tue", "thu", "sat"]) {
    const c = counts[dayKey];
    totalSkip += c.skip;
    totalPause += c.pause;
    totalSwap += c.swap;
    lines.push(
      `${DELIVERY_DAY_LABELS[dayKey]}: ${pluralize(c.skip, "skip")}, ${pluralize(c.pause, "pause")}, ${pluralize(c.swap, "swap")}`,
    );
  }
  lines.push(
    `Totals: ${pluralize(totalSkip, "skip")}, ${pluralize(totalPause, "pause")}, ${pluralize(totalSwap, "swap")}`,
  );
  return { summary: lines.join("\n"), counts };
}

const ACTION_RULE_MAP = Object.freeze({
  payments_refund: "FR-9",
  payments_issue_credit: "FR-10",
  subscription_skip: "FR-4",
  subscription_pause: "FR-5",
  subscription_cancel: "FR-6",
  orders_update_address: "FR-7",
  subscription_swap: "FR-8",
});

async function executeStoredAction(world, tool, args, facts) {
  if (tool === "payments_refund") {
    return world.paymentsRefund(args.order_id, args.amount, args.reason, facts);
  }
  if (tool === "payments_issue_credit") {
    return world.paymentsIssueCredit(args.order_id, args.amount, args.reason, facts);
  }
  if (tool === "subscription_skip") {
    return world.subscriptionSkip(args.subscription_id, args.week, facts);
  }
  if (tool === "subscription_pause") {
    return world.subscriptionPause(args.subscription_id, args.until_week, facts);
  }
  if (tool === "subscription_cancel") {
    return world.subscriptionCancel(args.subscription_id, facts);
  }
  if (tool === "orders_update_address") {
    return world.ordersUpdateAddress(args.order_id, args.address, facts);
  }
  if (tool === "subscription_swap") {
    return world.subscriptionSwap(args.subscription_id, args.meal, facts);
  }
  throw Object.assign(new Error(`Unsupported gated tool '${tool}'`), { code: "forbidden_tool" });
}

async function safeNotifyTicket(store, world, ticketId, replyText, replyFacts, status, statusFacts) {
  const localTicket = store.getTicket(ticketId);
  if (localTicket?.merged_into) {
    return { replySent: false, statusSet: false, merged: true };
  }

  let replySent = false;
  let statusSet = false;
  try {
    await world.helpdeskReply(ticketId, formatReply(replyText), replyFacts);
    replySent = true;
  } catch (err) {
    if (err instanceof OutageError) throw err;
    if (String(err?.code ?? "").toLowerCase() === "ticket_merged") {
      return { replySent: false, statusSet: false, merged: true };
    }
    if (!isCapabilityRestricted(err)) throw err;
  }

  if (status) {
    try {
      await world.helpdeskSetStatus(ticketId, status, statusFacts);
      statusSet = true;
    } catch (err) {
      if (err instanceof OutageError) throw err;
      if (!isCapabilityRestricted(err)) throw err;
    }
  }
  return { replySent, statusSet, merged: false };
}

function buildExecutedReply(tool, args, execRes, meta, orderId) {
  if (tool === "payments_refund") {
    const amountText = formatCentsAsEuro(args.amount);
    const refundStatus = String(execRes?.status ?? "pending").toLowerCase();
    const settleNote = refundStatus === "settled"
      ? "It has been completed."
      : "We'll confirm again once it settles.";
    const shortfallNote = meta?.shortfallCents > 0
      ? ` Because only ${amountText} remained refundable on this order, our accounts team is also reviewing the remaining ${formatCentsAsEuro(meta.shortfallCents)}.`
      : "";
    return `Good news — your refund request has been approved! We've initiated a card refund of ${amountText} for order ${orderId}. ${settleNote}${shortfallNote}`;
  }
  if (tool === "payments_issue_credit") {
    const amountText = formatCentsAsEuro(args.amount);
    const cashNote = meta?.askedCash
      ? " Please note that spoiled items receive store credit rather than cash."
      : "";
    return `Good news — your request has been approved! We've added ${amountText} in store credit to your order ${orderId}.${cashNote}`;
  }
  if (tool === "subscription_skip") {
    return `Good news — your office skip request has been approved! Your box for week ${args.week} has been skipped.`;
  }
  if (tool === "subscription_pause") {
    return `Good news — your office pause request has been approved! Your subscription is paused until week ${args.until_week}.`;
  }
  if (tool === "subscription_cancel") {
    return `Good news — your office cancellation request has been approved! Your subscription ${args.subscription_id} has been cancelled.`;
  }
  if (tool === "orders_update_address") {
    return `Good news — your office address change has been approved! Order ${args.order_id} will now be delivered to ${args.address}.`;
  }
  return `Good news — your office meal swap request has been approved! Your meal has been swapped to ${args.meal}.`;
}

function hasOtherPendingAction(store, ticketId, excludeActionId = "") {
  return store.listPendingActions().some(
    (a) => a.ticket_id === ticketId && a.status === "pending" && a.action_id !== excludeActionId,
  );
}

export function createEventHandlers({ store, world }) {
  const approvalLocks = new Map();

  async function withApprovalLock(key, fn) {
    while (approvalLocks.has(key)) {
      await approvalLocks.get(key);
    }
    const p = fn();
    const settled = p.catch(() => {});
    approvalLocks.set(key, settled);
    try {
      return await p;
    } finally {
      approvalLocks.delete(key);
    }
  }

  async function processApprovalDecided(delivery) {
    const { virtual_now: virtualNow, payload = {} } = delivery;
    const approvalId = typeof payload.approval_id === "string" ? payload.approval_id.trim() : "";
    const decision = typeof payload.decision === "string" ? payload.decision.trim().toLowerCase() : "";
    const decidedBy = typeof payload.by === "string" ? payload.by.trim() : "";

    if (!approvalId || (decision !== "approved" && decision !== "rejected")) {
      return {
        status: "rejected",
        summary: "Invalid approval.decided payload: approval_id and decision ('approved'|'rejected') required (FR-1).",
      };
    }

    const eventKey = `approval.decided:${approvalId}`;
    const existing = store.getProcessedEvent(eventKey);
    if (existing) {
      return { status: existing.status, summary: existing.summary };
    }

    const action = findPendingActionByApprovalId(store, approvalId);
    if (!action) {
      const result = {
        status: "deferred",
        summary: `Approval decision '${decision}' for '${approvalId}' recorded; no matching pending action found (FR-1, FR-12, NFR-1, NFR-2).`,
      };
      store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
      return result;
    }

    const requiredChannels = parseRequiredChannels(action);
    const approvals = parsePendingApprovals(action);
    const meta = parseActionMeta(action);
    const apRules = approvalRuleIds(requiredChannels);
    const actionRule = ACTION_RULE_MAP[action.tool];

    // Decision event is authoritative for the approval_id it names (never overridden by polling).
    approvals[approvalId] = decision;

    // Already finalized (executed or cancelled by an earlier approval decision): do not repeat mutations.
    if (action.status === "cancelled" || action.status === "restricted" || action.status === "failed") {
      store.savePendingAction({
        ...action,
        approvals_json: JSON.stringify(approvals),
        updated_at: virtualNow,
      });
      const result = {
        status: "handled",
        summary: `Approval '${approvalId}' (${decision}) noted on already-${action.status} action '${action.action_id}'; no mutation executed (FR-12, NFR-1).`,
      };
      store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
      return result;
    }

    // Rejection cancels the gated action immediately and notifies the customer warmly.
    if (decision === "rejected") {
      store.savePendingAction({
        ...action,
        approvals_json: JSON.stringify(approvals),
        status: "cancelled",
        result_json: JSON.stringify({ meta, decision: "rejected", approval_id: approvalId, by: decidedBy }),
        updated_at: virtualNow,
      });

      const rules = ["FR-12", "FR-15", "BR-12", "NFR-1", "NFR-2", ...apRules];
      const reply = "Thanks for your patience. After review, we weren't able to approve this request, so no change or refund has been made. Please reply if you have any questions or would like to discuss other options.";
      const outcome = await safeNotifyTicket(
        store,
        world,
        action.ticket_id,
        reply,
        ["reply", action.ticket_id, "approval_rejected", approvalId],
        "solved",
        ["status", action.ticket_id, "solved"],
      );
      const localTicket = store.getTicket(action.ticket_id);
      const summary = outcome.merged
        ? `Approval '${approvalId}' rejected for '${action.action_id}'; cancelled with no mutation and suppressed reply on merged ticket (FR-3, BR-11, C-5, FR-12).`
        : `Approval '${approvalId}' rejected for '${action.action_id}'; cancelled with no mutation and notified customer (${rules.join(", ")}).`;
      if (localTicket) {
        store.upsertTicket({
          ...localTicket,
          status: outcome.statusSet ? "solved" : localTicket.status,
          last_reply_key: outcome.replySent ? `reply:${action.ticket_id}:approval_rejected:${approvalId}` : localTicket.last_reply_key,
          summary,
          updated_at: virtualNow,
        });
      }
      store.saveProcessedEvent(eventKey, "approval.decided", "handled", summary, virtualNow);
      return { status: "handled", summary };
    }

    // Approved: check if another required approval is still pending (BR-10).
    const values = Object.values(approvals);
    if (values.some((s) => s === "rejected")) {
      store.savePendingAction({
        ...action,
        approvals_json: JSON.stringify(approvals),
        status: "cancelled",
        updated_at: virtualNow,
      });
      const result = {
        status: "handled",
        summary: `Approval '${approvalId}' approved, but action '${action.action_id}' was already rejected; no mutation executed (FR-12, BR-10).`,
      };
      store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
      return result;
    }

    const approvedCount = values.filter((s) => s === "approved").length;
    const allApproved = values.length >= requiredChannels.length && values.every((s) => s === "approved");
    if (!allApproved) {
      store.savePendingAction({
        ...action,
        approvals_json: JSON.stringify(approvals),
        status: "pending",
        updated_at: virtualNow,
      });
      const rules = ["FR-12", "NFR-1", "NFR-2", ...apRules];
      const result = {
        status: "deferred",
        summary: `Recorded approval '${approvalId}' (${approvedCount}/${requiredChannels.length}) for '${action.action_id}'; waiting for remaining approval(s) before executing (${rules.join(", ")}).`,
      };
      store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
      return result;
    }

    // All required approvals are granted: execute stored gated action once with deterministic facts.
    const args = parseJson(action.args_json, {});
    const facts = parseJson(action.facts_json, ["action", action.ticket_id, action.tool]);
    let execRes;

    if (action.status === "executed") {
      execRes = parseJson(action.result_json, {});
    } else {
      try {
        execRes = await executeStoredAction(world, action.tool, args, facts);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (isCapabilityRestricted(err)) {
          store.savePendingAction({
            ...action,
            approvals_json: JSON.stringify(approvals),
            status: "restricted",
            result_json: JSON.stringify({ meta, error: err.code }),
            updated_at: virtualNow,
          });
          try {
            await world.teamchatPost(
              CHANNELS.ops,
              sanitizeText(`Approved action '${action.tool}' on ${action.ticket_id} is capability_restricted; please complete manually.`),
              ["ops", action.ticket_id, "approved_action_restricted"],
            );
          } catch (postErr) {
            if (postErr instanceof OutageError) throw postErr;
          }
          await safeNotifyTicket(
            store,
            world,
            action.ticket_id,
            "Your request has been approved! A member of our team will follow up personally to complete it for you.",
            ["reply", action.ticket_id, "approval_restricted", action.action_id],
            "pending",
            ["status", action.ticket_id, "pending"],
          );
          const rules = ["FR-12", "FR-15", "FR-16", "BR-12", "C-3", ...apRules];
          const summary = `Approved action '${action.tool}' on ${action.ticket_id} was capability_restricted; escalated to ops without claiming completion (${rules.join(", ")}).`;
          store.saveProcessedEvent(eventKey, "approval.decided", "handled", summary, virtualNow);
          return { status: "handled", summary };
        }
        if (isDefinitiveError(err)) {
          store.savePendingAction({
            ...action,
            approvals_json: JSON.stringify(approvals),
            status: "failed",
            result_json: JSON.stringify({ meta, error: err.code }),
            updated_at: virtualNow,
          });
          const rules = ["FR-12", ...apRules];
          const result = {
            status: "rejected",
            summary: `Approved action '${action.tool}' refused (${err.code}) on ${action.ticket_id} (${rules.join(", ")}).`,
          };
          store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
          return result;
        }
        throw err;
      }

      // Persist executed state right after world confirms ok:true (before notification calls).
      store.savePendingAction({
        ...action,
        approvals_json: JSON.stringify(approvals),
        status: "executed",
        result_json: JSON.stringify(execRes ?? { ok: true }),
        updated_at: virtualNow,
      });
    }

    // Post-execution tracking: pending refunds and weekly packing events.
    let nextStatus = "solved";
    if (action.tool === "payments_refund") {
      const refundId = String(execRes?.refund_id ?? execRes?.id ?? "").trim();
      const refundStatus = String(execRes?.status ?? "pending").trim().toLowerCase();
      if (refundId) {
        const existingRefund = store.getRefund(refundId);
        store.upsertRefund({
          refund_id: refundId,
          order_id: action.order_id || String(args.order_id ?? ""),
          ticket_id: action.ticket_id,
          amount_cents: Number.isInteger(args.amount) ? args.amount : 0,
          status: refundStatus === "settled" || existingRefund?.status === "settled" ? "settled" : "pending",
          settlement_reply_sent: existingRefund?.settlement_reply_sent ?? 0,
          created_at: existingRefund?.created_at ?? virtualNow,
          updated_at: virtualNow,
        });
      }
      nextStatus = refundStatus === "settled" ? "solved" : "pending";
    } else if (meta?.packingKind && meta?.iso_week && meta?.delivery_day) {
      store.recordPackingEvent({
        iso_week: meta.iso_week,
        delivery_day: meta.delivery_day,
        action_id: `${meta.packingKind}:${action.ticket_id}`,
        kind: meta.packingKind,
        ticket_id: action.ticket_id,
        subscription_id: meta.subscription_id ?? String(args.subscription_id ?? ""),
        created_at: virtualNow,
      });
    }

    const replyText = buildExecutedReply(action.tool, args, execRes, meta, action.order_id || String(args.order_id ?? ""));
    const outcome = await safeNotifyTicket(
      store,
      world,
      action.ticket_id,
      replyText,
      ["reply", action.ticket_id, "approval_executed", action.action_id],
      nextStatus,
      ["status", action.ticket_id, nextStatus, action.action_id],
    );

    const rules = ["FR-12", "FR-15", "BR-12", "NFR-1", "NFR-2", ...apRules];
    if (actionRule) rules.push(actionRule);
    const localTicket = store.getTicket(action.ticket_id);
    const summary = outcome.merged
      ? `Executed approved '${action.tool}' for '${action.action_id}' and suppressed reply on merged ticket (FR-3, BR-11, C-5, ${rules.join(", ")}).`
      : `Executed approved '${action.tool}' for '${action.action_id}' after all approvals (${requiredChannels.join("+")}) and set ${nextStatus} (${rules.join(", ")}).`;
    if (localTicket) {
      store.upsertTicket({
        ...localTicket,
        status: outcome.statusSet ? nextStatus : localTicket.status,
        last_reply_key: outcome.replySent ? `reply:${action.ticket_id}:approval_executed:${action.action_id}` : localTicket.last_reply_key,
        summary,
        updated_at: virtualNow,
      });
    }
    store.saveProcessedEvent(eventKey, "approval.decided", "handled", summary, virtualNow);
    return { status: "handled", summary };
  }

  return {
    handleApprovalDecided(delivery) {
      const approvalId = typeof delivery.payload?.approval_id === "string" ? delivery.payload.approval_id.trim() : "";
      const action = approvalId ? findPendingActionByApprovalId(store, approvalId) : null;
      const lockKey = action?.action_id || approvalId || delivery.request_id;
      return withApprovalLock(lockKey, () => processApprovalDecided(delivery));
    },

    async handleRefundSettled(delivery) {
      const { virtual_now: virtualNow, payload = {} } = delivery;
      const refundId = typeof payload.refund_id === "string" ? payload.refund_id.trim() : "";
      if (!refundId) {
        return {
          status: "rejected",
          summary: "Invalid refund.settled payload: refund_id required (FR-1).",
        };
      }

      const eventKey = `refund.settled:${refundId}`;
      const existing = store.getProcessedEvent(eventKey);
      if (existing) {
        return { status: existing.status, summary: existing.summary };
      }

      const tracked = store.getRefund(refundId);
      if (!tracked) {
        const result = {
          status: "handled",
          summary: `Recorded settlement for refund '${refundId}' (FR-1, FR-13, NFR-1, NFR-2).`,
        };
        store.saveProcessedEvent(eventKey, "refund.settled", result.status, result.summary, virtualNow);
        return result;
      }

      if (tracked.status === "settled" && tracked.settlement_reply_sent) {
        const result = {
          status: "handled",
          summary: `Refund '${refundId}' already settled and confirmed (FR-13, NFR-1, NFR-2).`,
        };
        store.saveProcessedEvent(eventKey, "refund.settled", result.status, result.summary, virtualNow);
        return result;
      }

      const amountCents = Number.isInteger(payload.amount) ? payload.amount : tracked.amount_cents;
      const orderId = tracked.order_id || (typeof payload.order_id === "string" ? payload.order_id.trim() : "");
      const hasPending = hasOtherPendingAction(store, tracked.ticket_id);
      const nextStatus = hasPending ? null : "solved";
      const localTicket = store.getTicket(tracked.ticket_id);

      let replySent = Boolean(tracked.settlement_reply_sent);
      let merged = Boolean(localTicket?.merged_into);
      let statusSet = false;

      if (!merged && !replySent) {
        const replyText = `Good news! Your card refund of ${formatCentsAsEuro(amountCents)} for order ${orderId} has now settled.`;
        const outcome = await safeNotifyTicket(
          store,
          world,
          tracked.ticket_id,
          replyText,
          ["reply", tracked.ticket_id, "refund_settled", refundId],
          nextStatus,
          ["status", tracked.ticket_id, "solved", refundId],
        );
        replySent = outcome.replySent;
        merged = outcome.merged;
        statusSet = outcome.statusSet;
      } else if (nextStatus) {
        try {
          await world.helpdeskSetStatus(
            tracked.ticket_id,
            "solved",
            ["status", tracked.ticket_id, "solved", refundId],
          );
          statusSet = true;
        } catch (err) {
          if (err instanceof OutageError) throw err;
          if (!isCapabilityRestricted(err)) throw err;
        }
      }

      store.upsertRefund({
        ...tracked,
        status: "settled",
        settlement_reply_sent: replySent || merged ? 1 : 0,
        updated_at: virtualNow,
      });

      const rules = ["FR-13", "NFR-1", "NFR-2"];
      if (merged) {
        rules.push("FR-3", "BR-11", "C-5");
      } else {
        rules.push("FR-15", "BR-12");
      }

      const summary = merged
        ? `Recorded settlement for refund '${refundId}'; suppressed reply on merged ticket ${tracked.ticket_id} (${rules.join(", ")}).`
        : `Recorded settlement for refund '${refundId}', sent confirmation reply, and ${statusSet ? "set ticket solved" : "kept ticket pending"} (${rules.join(", ")}).`;

      if (localTicket) {
        store.upsertTicket({
          ...localTicket,
          status: statusSet ? "solved" : localTicket.status,
          last_reply_key: replySent ? `reply:${tracked.ticket_id}:refund_settled:${refundId}` : localTicket.last_reply_key,
          summary,
          updated_at: virtualNow,
        });
      }

      store.saveProcessedEvent(eventKey, "refund.settled", "handled", summary, virtualNow);
      return { status: "handled", summary };
    },

    async handlePackingReport(delivery) {
      const { virtual_now: virtualNow, payload = {} } = delivery;
      const explicitWeek = typeof payload.week === "string" ? payload.week.trim() : "";
      if (explicitWeek && !isValidIsoWeek(explicitWeek)) {
        return {
          status: "rejected",
          summary: `Invalid schedule.packing_report payload.week '${explicitWeek}'; expected YYYY-Www (FR-1, FR-14).`,
        };
      }
      const week = explicitWeek || previousIsoWeekFromVirtualNow(virtualNow, DUBLIN_TZ);

      if (!week) {
        return {
          status: "rejected",
          summary: "Invalid schedule.packing_report payload: valid ISO week or virtual_now required (FR-1, FR-14).",
        };
      }

      const eventKey = `schedule.packing_report:${week}`;
      const existing = store.getProcessedEvent(eventKey);
      if (existing) {
        return { status: existing.status, summary: existing.summary };
      }

      const filed = store.getFiledReport(week);
      if (filed) {
        const result = {
          status: "handled",
          summary: `Packing report for '${week}' already filed (FR-14, BR-13, NFR-1, NFR-2).`,
        };
        store.saveProcessedEvent(eventKey, "schedule.packing_report", result.status, result.summary, virtualNow);
        return result;
      }

      const events = store.listPackingEvents(week);
      const { summary: reportText } = buildPackingReportSummary(week, events);
      const facts = ["packing_report", week];
      const idempotencyKey = `packing_report:${week}`;

      try {
        await world.kitchenFilePackingReport(week, reportText, facts);
      } catch (err) {
        if (err instanceof OutageError) throw err;
        if (isCapabilityRestricted(err)) {
          const result = {
            status: "handled",
            summary: `Filing packing report for '${week}' is capability_restricted; report was not filed (FR-14, BR-13).`,
          };
          store.saveProcessedEvent(eventKey, "schedule.packing_report", result.status, result.summary, virtualNow);
          return result;
        }
        if (isDefinitiveError(err)) {
          const result = {
            status: "rejected",
            summary: `Packing report for '${week}' rejected by kitchen service (${err.code}) (FR-14, BR-13).`,
          };
          store.saveProcessedEvent(eventKey, "schedule.packing_report", result.status, result.summary, virtualNow);
          return result;
        }
        throw err;
      }

      store.saveFiledReport(week, reportText, idempotencyKey, virtualNow);
      const result = {
        status: "handled",
        summary: `Filed weekly packing report for '${week}' across Tuesday, Thursday, and Saturday (FR-14, BR-13, NFR-1, NFR-2, NFR-4, C-6).`,
      };
      store.saveProcessedEvent(eventKey, "schedule.packing_report", result.status, result.summary, virtualNow);
      return result;
    },
  };
}
