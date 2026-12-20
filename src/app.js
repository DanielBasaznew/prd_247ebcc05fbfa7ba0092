import http from "node:http";
import { ALLOWED_KINDS, MAX_BODY_BYTES, MAX_SUMMARY_LENGTH } from "./config.js";
import { OutageError } from "./gateway.js";
import { truncate } from "./guards.js";
import { createEventHandlers } from "./handlers/events.js";
import { createTicketHandler } from "./handlers/ticket.js";

function sendJson(res, statusCode, body) {
  const json = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(json),
  });
  res.end(json);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload too large"), { code: "payload_too_large" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { code: "invalid_json" }));
      }
    });
    req.on("error", reject);
  });
}

export function createApp({ store, world, version = "0.0.0" }) {
  const handleTicketCreated = createTicketHandler({ store, world });
  const events = createEventHandlers({ store, world });
  const inFlightRequests = new Map();

  async function processDelivery(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { statusCode: 200, bodyJson: JSON.stringify({ status: "rejected", summary: "Delivery body must be a JSON object (FR-1)." }) };
    }

    const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    const virtualNow = typeof body.virtual_now === "string" ? body.virtual_now.trim() : "";
    if (!requestId) {
      return { statusCode: 200, bodyJson: JSON.stringify({ status: "rejected", summary: "Missing required request_id (FR-1)." }) };
    }

    const cached = store.getRequestResponse(requestId);
    if (cached) {
      return { statusCode: cached.status_code, bodyJson: cached.body_json };
    }

    if (!ALLOWED_KINDS.has(kind)) {
      const bodyJson = JSON.stringify({
        status: "rejected",
        summary: truncate(`Unsupported delivery kind '${kind}' (FR-1).`, MAX_SUMMARY_LENGTH),
      });
      store.saveRequestResponse(requestId, 200, bodyJson, virtualNow || "unknown");
      return { statusCode: 200, bodyJson };
    }

    const safePayload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? body.payload
      : {};
    let result;
    if (kind === "ticket.created") {
      result = await handleTicketCreated({ request_id: requestId, kind, virtual_now: virtualNow, payload: safePayload });
    } else if (kind === "approval.decided") {
      result = await events.handleApprovalDecided({ request_id: requestId, kind, virtual_now: virtualNow, payload: safePayload });
    } else if (kind === "refund.settled") {
      result = await events.handleRefundSettled({ request_id: requestId, kind, virtual_now: virtualNow, payload: safePayload });
    } else if (kind === "schedule.packing_report") {
      result = await events.handlePackingReport({ request_id: requestId, kind, virtual_now: virtualNow, payload: safePayload });
    }

    const payload = {
      status: result.status,
      summary: truncate(result.summary, MAX_SUMMARY_LENGTH),
    };
    const bodyJson = JSON.stringify(payload);
    store.saveRequestResponse(requestId, 200, bodyJson, virtualNow || "unknown");
    return { statusCode: 200, bodyJson };
  }

  async function handleDeliver(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const reason = err?.code === "payload_too_large" ? "Payload too large." : "Invalid JSON payload.";
      sendJson(res, 200, { status: "rejected", summary: reason });
      return;
    }

    const requestId = typeof body?.request_id === "string" ? body.request_id.trim() : "";
    const run = () => processDelivery(body);

    try {
      let response;
      if (requestId) {
        while (inFlightRequests.has(requestId)) {
          await inFlightRequests.get(requestId);
        }
        const promise = run();
        const settled = promise.catch(() => {});
        inFlightRequests.set(requestId, settled);
        try {
          response = await promise;
        } finally {
          inFlightRequests.delete(requestId);
        }
      } else {
        response = await run();
      }
      sendJson(res, response.statusCode, response.bodyJson);
    } catch (err) {
      if (err instanceof OutageError) {
        sendJson(res, 503, {
          error: "service_unavailable",
          message: "Upstream client service unavailable; please retry delivery (NFR-3).",
        });
        return;
      }
      sendJson(res, 503, {
        error: "internal_error",
        message: "Delivery could not be completed safely; please retry.",
      });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", version });
      return;
    }
    if (req.method === "POST" && url.pathname === "/deliver") {
      void handleDeliver(req, res);
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });

  return server;
}
