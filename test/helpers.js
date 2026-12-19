import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export function makeTempDir(prefix = "larkspur-test-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

export async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

export async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

export async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

export function makeTicketResponse({
  id = "LK-1",
  customer = "cust-lko-1",
  order_id = "LKO-1",
  channel = "email",
  kind = "message",
  text = "Hello",
  status = "open",
  merged_into = "",
  replies = 0,
} = {}) {
  // Exact WORLD_DATA.md shape: merged_into sits at the top level beside ticket.
  return {
    merged_into,
    replies,
    text,
    ticket: { id, customer, order_id, channel, kind, text, status },
    ticket_id: id,
  };
}

const DEFAULT_LINES = [
  { item: "chicken tagine", kind: "meal", price: "12.50", qty: 1 },
  { item: "meal", kind: "meal", price: "12.50", qty: 3 },
  { item: "delivery and packing", kind: "fee", price: "9.00", qty: 1 },
  { item: "satay noodles", kind: "meal", price: "11.00", qty: 1, allergens: ["nuts"] },
];

export function makeOrderResponse(opts = {}) {
  const {
    id = "LKO-1",
    customer = "cust-lko-1",
    total = 5900,
    delivered_at = "2026-03-06T17:00",
    tz = "Europe/Dublin",
    final_sale = false,
    gift_card = false,
    address = "12 Grafton Street, Dublin",
  } = opts;
  // Exact WORLD_DATA.md shape: no subscription_id; lines omitted when explicitly passed as undefined.
  const order = { id, customer, total, delivered_at, tz, final_sale, gift_card, address };
  if (!Object.hasOwn(opts, "lines")) {
    order.lines = DEFAULT_LINES;
  } else if (opts.lines !== undefined) {
    order.lines = opts.lines;
  }
  return { order };
}

export function makePaymentsResponse({
  order_id = "LKO-1",
  paid = 5900,
  refunded = 0,
  credited = 0,
  remaining = 5900,
} = {}) {
  return { credited, order_id, paid, refunded, remaining };
}

export function makeCutoffsResponse() {
  return {
    cutoffs: { tue: "sun 18:00", thu: "tue 18:00", sat: "thu 18:00" },
    tz: "Europe/Dublin",
  };
}

export function createMockGatewayServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/tools") {
      const json = JSON.stringify({ tools: [] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(json);
      return;
    }
    if (req.method === "POST" && url.pathname === "/call") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        calls.push(body);
        try {
          const out = await handler(body, calls);
          const json = JSON.stringify(out);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(json);
        } catch (err) {
          const json = JSON.stringify({ ok: false, error: { code: "internal_error", message: String(err.message) } });
          res.writeHead(500, { "content-type": "application/json" });
          res.end(json);
        }
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "unknown route" } }));
  });
  return { server, calls };
}
