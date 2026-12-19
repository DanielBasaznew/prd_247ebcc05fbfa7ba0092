import { DUBLIN_TZ } from "../config.js";
import {
  DELIVERY_DAY_LABELS,
  isValidIsoWeek,
  normalizeDeliveryDay,
  previousIsoWeekFromVirtualNow,
} from "../cutoffs.js";
import { OutageError, isDefinitiveError } from "../gateway.js";

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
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

export function createEventHandlers({ store, world }) {
  return {
    async handleApprovalDecided(delivery) {
      const { virtual_now: virtualNow, payload = {} } = delivery;
      const approvalId = typeof payload.approval_id === "string" ? payload.approval_id.trim() : "";
      const decision = typeof payload.decision === "string" ? payload.decision.trim().toLowerCase() : "";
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

      const result = {
        status: "deferred",
        summary: `Approval decision '${decision}' for '${approvalId}' recorded; awaiting approval resume workflow (FR-1, NFR-1, NFR-2).`,
      };
      store.saveProcessedEvent(eventKey, "approval.decided", result.status, result.summary, virtualNow);
      return result;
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
      if (tracked) {
        store.upsertRefund({
          ...tracked,
          status: "settled",
          updated_at: virtualNow,
        });
      }
      const result = {
        status: "handled",
        summary: `Recorded settlement for refund '${refundId}' (FR-1, NFR-1, NFR-2).`,
      };
      store.saveProcessedEvent(eventKey, "refund.settled", result.status, result.summary, virtualNow);
      return result;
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
        if (String(err?.code ?? "").toLowerCase() === "capability_restricted") {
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
