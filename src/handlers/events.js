export function createEventHandlers({ store }) {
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
      const week = typeof payload.week === "string" && payload.week.trim()
        ? payload.week.trim()
        : String(virtualNow ?? "").slice(0, 10);
      if (!week) {
        return {
          status: "rejected",
          summary: "Invalid schedule.packing_report payload: week or virtual_now required (FR-1).",
        };
      }
      const eventKey = `schedule.packing_report:${week}`;
      const existing = store.getProcessedEvent(eventKey);
      if (existing) {
        return { status: existing.status, summary: existing.summary };
      }

      const result = {
        status: "deferred",
        summary: `Packing report job routed for '${week}' using virtual_now '${virtualNow}'; filing pending workflow implementation (FR-1, NFR-1).`,
      };
      store.saveProcessedEvent(eventKey, "schedule.packing_report", result.status, result.summary, virtualNow);
      return result;
    },
  };
}
