import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS request_responses (
  request_id TEXT PRIMARY KEY,
  status_code INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_id TEXT PRIMARY KEY,
  primary_ticket_id TEXT NOT NULL,
  merged_into TEXT NOT NULL DEFAULT '',
  order_id TEXT NOT NULL DEFAULT '',
  customer_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  awaiting_photo INTEGER NOT NULL DEFAULT 0,
  last_reply_key TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_actions (
  action_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  order_id TEXT NOT NULL DEFAULT '',
  customer_id TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  required_channels_json TEXT NOT NULL,
  approvals_json TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refunds (
  refund_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  item_category TEXT NOT NULL DEFAULT 'missing',
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
  settlement_reply_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS packing_events (
  iso_week TEXT NOT NULL,
  delivery_day TEXT NOT NULL,
  action_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (iso_week, delivery_day, action_id)
);

CREATE TABLE IF NOT EXISTS filed_reports (
  iso_week TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  filed_at TEXT NOT NULL
);
`;

export function createStore(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "desk.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);

  // Safe forward-only migration for pre-change databases missing refunds.item_category (NFR-2, BR-17).
  const refundCols = db.prepare("PRAGMA table_info(refunds)").all();
  if (!refundCols.some((c) => c.name === "item_category")) {
    db.exec("ALTER TABLE refunds ADD COLUMN item_category TEXT NOT NULL DEFAULT 'missing';");
  }

  function withTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction already aborted.
      }
      throw err;
    }
  }

  return {
    dbPath,
    withTransaction,
    getRequestResponse(requestId) {
      return db.prepare(
        "SELECT request_id, status_code, body_json, created_at FROM request_responses WHERE request_id = ?",
      ).get(requestId) ?? null;
    },
    saveRequestResponse(requestId, statusCode, bodyJson, createdAt) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO request_responses (request_id, status_code, body_json, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(request_id) DO NOTHING`,
        ).run(requestId, statusCode, bodyJson, createdAt);
      });
    },
    getProcessedEvent(eventKey) {
      return db.prepare(
        "SELECT event_key, kind, status, summary, created_at FROM processed_events WHERE event_key = ?",
      ).get(eventKey) ?? null;
    },
    saveProcessedEvent(eventKey, kind, status, summary, createdAt) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO processed_events (event_key, kind, status, summary, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(event_key) DO NOTHING`,
        ).run(eventKey, kind, status, summary, createdAt);
      });
    },
    getTicket(ticketId) {
      return db.prepare("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId) ?? null;
    },
    findPrimaryTicketsByOrder(orderId, customerId) {
      return db.prepare(
        `SELECT * FROM tickets
         WHERE order_id = ? AND customer_id = ? AND merged_into = ''
         ORDER BY updated_at ASC, ticket_id ASC`,
      ).all(orderId, customerId);
    },
    upsertTicket(row) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO tickets (
            ticket_id, primary_ticket_id, merged_into, order_id, customer_id,
            status, awaiting_photo, last_reply_key, summary, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(ticket_id) DO UPDATE SET
            primary_ticket_id = excluded.primary_ticket_id,
            merged_into = excluded.merged_into,
            order_id = excluded.order_id,
            customer_id = excluded.customer_id,
            status = excluded.status,
            awaiting_photo = excluded.awaiting_photo,
            last_reply_key = excluded.last_reply_key,
            summary = excluded.summary,
            updated_at = excluded.updated_at`,
        ).run(
          row.ticket_id,
          row.primary_ticket_id,
          row.merged_into ?? "",
          row.order_id ?? "",
          row.customer_id ?? "",
          row.status ?? "open",
          row.awaiting_photo ? 1 : 0,
          row.last_reply_key ?? "",
          row.summary ?? "",
          row.updated_at,
        );
      });
    },
    getPendingAction(actionId) {
      return db.prepare("SELECT * FROM pending_actions WHERE action_id = ?").get(actionId) ?? null;
    },
    listPendingActions() {
      return db.prepare("SELECT * FROM pending_actions ORDER BY created_at ASC").all();
    },
    savePendingAction(row) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO pending_actions (
            action_id, ticket_id, order_id, customer_id, tool, args_json, facts_json,
            required_channels_json, approvals_json, status, result_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(action_id) DO UPDATE SET
            tool = excluded.tool,
            args_json = excluded.args_json,
            facts_json = excluded.facts_json,
            required_channels_json = excluded.required_channels_json,
            approvals_json = excluded.approvals_json,
            status = excluded.status,
            result_json = excluded.result_json,
            updated_at = excluded.updated_at`,
        ).run(
          row.action_id,
          row.ticket_id,
          row.order_id ?? "",
          row.customer_id ?? "",
          row.tool,
          row.args_json,
          row.facts_json,
          row.required_channels_json,
          row.approvals_json,
          row.status,
          row.result_json ?? null,
          row.created_at,
          row.updated_at,
        );
      });
    },
    getRefund(refundId) {
      return db.prepare("SELECT * FROM refunds WHERE refund_id = ?").get(refundId) ?? null;
    },
    upsertRefund(row) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO refunds (
            refund_id, order_id, ticket_id, item_category, amount_cents, status, settlement_reply_sent, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(refund_id) DO UPDATE SET
            item_category = COALESCE(NULLIF(excluded.item_category, ''), refunds.item_category),
            status = excluded.status,
            settlement_reply_sent = excluded.settlement_reply_sent,
            updated_at = excluded.updated_at`,
        ).run(
          row.refund_id,
          row.order_id,
          row.ticket_id,
          row.item_category === "spoiled" ? "spoiled" : "missing",
          row.amount_cents,
          row.status,
          row.settlement_reply_sent ? 1 : 0,
          row.created_at,
          row.updated_at,
        );
      });
    },
    recordPackingEvent(row) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO packing_events (iso_week, delivery_day, action_id, kind, ticket_id, subscription_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(iso_week, delivery_day, action_id) DO NOTHING`,
        ).run(
          row.iso_week,
          row.delivery_day,
          row.action_id,
          row.kind,
          row.ticket_id,
          row.subscription_id ?? "",
          row.created_at,
        );
      });
    },
    listPackingEvents(isoWeek) {
      return db.prepare("SELECT * FROM packing_events WHERE iso_week = ? ORDER BY delivery_day ASC, action_id ASC").all(isoWeek);
    },
    getFiledReport(isoWeek) {
      return db.prepare("SELECT * FROM filed_reports WHERE iso_week = ?").get(isoWeek) ?? null;
    },
    saveFiledReport(isoWeek, summary, idempotencyKey, filedAt) {
      withTransaction(() => {
        db.prepare(
          `INSERT INTO filed_reports (iso_week, summary, idempotency_key, filed_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(iso_week) DO NOTHING`,
        ).run(isoWeek, summary, idempotencyKey, filedAt);
      });
    },
    close() {
      db.close();
    },
  };
}
