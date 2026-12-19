import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { createWorldClient } from "../src/gateway.js";
import { createStore } from "../src/store.js";
import { WorldError } from "../src/world.js";
import {
  closeServer,
  listenEphemeral,
  makeCutoffsResponse,
  makeOrderResponse,
  makePaymentsResponse,
  makeTempDir,
  makeTicketResponse,
  postJson,
  removeDir,
} from "./helpers.js";

function setupHarness(worldHandler) {
  const dir = makeTempDir();
  const store = createStore(dir);
  const calls = [];
  const world = createWorldClient({
    maxRetries: 2,
    retryBaseMs: 0,
    callTool: async (tool, args, facts) => {
      calls.push({ tool, args, facts });
      return worldHandler(tool, args, facts, calls);
    },
  });
  const server = createApp({ store, world, version: "1.2.3-test" });
  return { dir, store, calls, server };
}

describe("HTTP contract, routing, intake, dedup, and merges", () => {
  let ctx;
  let baseUrl;
  let worldState;

  before(async () => {
    worldState = {
      tickets: new Map(),
      orders: new Map(),
      search: new Map(),
      payments: new Map(),
      policies: [{ id: "changing-box", title: "Changing your box", updated_at: "2024-01-01" }],
      policyText: "Changes must be made 48 hours before delivery.",
      failMode: null,
    };

    ctx = setupHarness((tool, args) => {
      if (worldState.failMode && worldState.failMode.tool === tool && worldState.failMode.count > 0) {
        worldState.failMode.count -= 1;
        throw new WorldError(worldState.failMode.code, worldState.failMode.code);
      }
      if (tool === "helpdesk_get_ticket") {
        const t = worldState.tickets.get(args.ticket_id);
        if (!t) throw new WorldError("not_found", "ticket not found");
        return t;
      }
      if (tool === "helpdesk_search") {
        return { ticket_ids: worldState.search.get(args.query) ?? [] };
      }
      if (tool === "orders_get") {
        const o = worldState.orders.get(args.order_id);
        if (!o) throw new WorldError("not_found", "order not found");
        return o;
      }
      if (tool === "payments_get") {
        return worldState.payments.get(args.order_id) ?? makePaymentsResponse({ order_id: args.order_id });
      }
      if (tool === "kitchen_get_cutoffs") {
        return makeCutoffsResponse();
      }
      if (tool === "policy_list") {
        return { pages: worldState.policies };
      }
      if (tool === "policy_read") {
        return { page_id: args.page_id, text: worldState.policyText };
      }
      if (tool === "helpdesk_merge" || tool === "helpdesk_reply" || tool === "helpdesk_set_status" || tool === "teamchat_post" || tool === "kitchen_file_packing_report") {
        return { ok: true };
      }
      throw new Error(`Unexpected tool ${tool}`);
    });
    baseUrl = await listenEphemeral(ctx.server);
  });

  after(async () => {
    await closeServer(ctx.server);
    ctx.store.close();
    removeDir(ctx.dir);
  });

  it("reports health with PRODUCT_VERSION and rejects unknown kinds with zero side effects (AC-1, C-1)", async () => {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.deepEqual(health, { status: "ok", version: "1.2.3-test" });

    const beforeCalls = ctx.calls.length;
    const res = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-unk-1",
      kind: "something.unknown",
      virtual_now: "2026-03-01T17:00:00Z",
      payload: { foo: "bar" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "rejected");
    assert.match(res.json.summary, /FR-1/);
    assert.equal(ctx.calls.length, beforeCalls);

    const replay = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-unk-1",
      kind: "something.unknown",
      virtual_now: "2026-03-01T17:00:00Z",
      payload: { foo: "bar" },
    });
    assert.equal(replay.text, res.text);
  });

  it("routes all allowed delivery kinds cleanly using virtual_now (AC-2, AC-25)", async () => {
    const approval = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-ap-1",
      kind: "approval.decided",
      virtual_now: "2026-03-02T08:00:00Z",
      payload: { approval_id: "ap-1", subject: "LK-1", amount: 30000, decision: "approved", by: "aoife" },
    });
    assert.equal(approval.status, 200);
    assert.equal(approval.json.status, "deferred");

    const refund1 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-rf-1",
      kind: "refund.settled",
      virtual_now: "2026-03-02T08:10:00Z",
      payload: { refund_id: "rf-1", order_id: "LKO-1", amount: 1250, status: "settled" },
    });
    assert.equal(refund1.status, 200);
    assert.equal(refund1.json.status, "handled");

    const refund2 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-rf-2-new",
      kind: "refund.settled",
      virtual_now: "2026-03-02T08:11:00Z",
      payload: { refund_id: "rf-1", order_id: "LKO-1", amount: 1250, status: "settled" },
    });
    assert.equal(refund2.json.summary, refund1.json.summary);

    const report = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-rpt-1",
      kind: "schedule.packing_report",
      virtual_now: "2026-03-02T09:00:00Z",
      payload: { job: "packing_report", week: "2026-W09" },
    });
    assert.equal(report.status, 200);
    assert.equal(report.json.status, "handled");
    assert.match(report.json.summary, /FR-14/);
  });

  it("gathers context for missing item and policy questions, signs replies, and deduplicates events (AC-3, AC-23, AC-25, C-3, C-4)", async () => {
    worldState.tickets.set("LK-10", makeTicketResponse({ id: "LK-10", order_id: "LKO-10", text: "One meal was missing from my box." }));
    worldState.orders.set("LKO-10", makeOrderResponse({ id: "LKO-10", lines: undefined }));
    worldState.search.set("LKO-10", ["LK-10"]);
    const start = ctx.calls.length;

    const first = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-10",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:30:00Z",
      payload: { ticket_id: "LK-10", order_id: "LKO-10" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.status, "handled");
    assert.match(first.json.summary, /C-4/);

    const slice = ctx.calls.slice(start);
    const tools = slice.map((c) => c.tool);
    assert.equal(tools.includes("helpdesk_get_ticket"), true);
    assert.equal(tools.includes("helpdesk_search"), true);
    assert.equal(tools.includes("orders_get"), true);
    assert.equal(tools.includes("payments_get"), true);
    const opsPost = slice.find((c) => c.tool === "teamchat_post");
    assert.equal(opsPost.args.channel, "ops");
    const reply = slice.find((c) => c.tool === "helpdesk_reply");
    assert.equal(reply.args.text.endsWith("The Larkspur Pantry team"), true);

    // Same request_id replays verbatim without extra calls.
    const countAfterFirst = ctx.calls.length;
    const replay = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-10",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:30:00Z",
      payload: { ticket_id: "LK-10", order_id: "LKO-10" },
    });
    assert.equal(replay.text, first.text);
    assert.equal(ctx.calls.length, countAfterFirst);

    // New request_id for same ticket performs zero duplicate world actions.
    const redelivery = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-10-dup",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:31:00Z",
      payload: { ticket_id: "LK-10", order_id: "LKO-10" },
    });
    assert.equal(redelivery.json.summary, first.json.summary);
    assert.equal(ctx.calls.length, countAfterFirst);

    // Policy question uses policy_list, policy_read, and live kitchen_get_cutoffs.
    worldState.tickets.set("LK-11", makeTicketResponse({ id: "LK-11", order_id: "LKO-11", text: "What is your cutoff policy for changing a box?" }));
    worldState.orders.set("LKO-11", makeOrderResponse({ id: "LKO-11" }));
    worldState.search.set("LKO-11", ["LK-11"]);
    const pStart = ctx.calls.length;
    const policyRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-11",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:35:00Z",
      payload: { ticket_id: "LK-11", order_id: "LKO-11" },
    });
    assert.equal(policyRes.status, 200);
    const pSlice = ctx.calls.slice(pStart);
    assert.equal(pSlice.some((c) => c.tool === "policy_list"), true);
    assert.equal(pSlice.some((c) => c.tool === "policy_read"), true);
    assert.equal(pSlice.some((c) => c.tool === "kitchen_get_cutoffs"), true);
    const pReply = pSlice.find((c) => c.tool === "helpdesk_reply");
    assert.match(pReply.args.text, /sun 18:00/i);
    assert.equal(pReply.args.text.endsWith("The Larkspur Pantry team"), true);
  });

  it("merges duplicate open tickets into the first and never replies to merged tickets (AC-4, AC-5, BR-11, C-5)", async () => {
    worldState.tickets.set("LK-20", makeTicketResponse({ id: "LK-20", order_id: "LKO-20", text: "skip please" }));
    worldState.tickets.set("LK-21", makeTicketResponse({ id: "LK-21", order_id: "LKO-20", text: "skip please again" }));
    worldState.orders.set("LKO-20", makeOrderResponse({ id: "LKO-20" }));
    worldState.search.set("LKO-20", ["LK-20", "LK-21"]);

    const start1 = ctx.calls.length;
    const r1 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-20",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:40:00Z",
      payload: { ticket_id: "LK-20", order_id: "LKO-20" },
    });
    assert.equal(r1.status, 200);
    const slice1 = ctx.calls.slice(start1);
    assert.equal(slice1.some((c) => c.tool === "helpdesk_merge" && c.args.ticket_id === "LK-21" && c.args.into_ticket_id === "LK-20"), true);
    assert.equal(slice1.some((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "LK-20"), true);
    assert.equal(slice1.some((c) => c.tool === "helpdesk_reply" && c.args.ticket_id === "LK-21"), false);

    // Separate already-merged ticket (top-level merged_into).
    worldState.tickets.set("LK-22", makeTicketResponse({ id: "LK-22", order_id: "LKO-20", merged_into: "LK-20", text: "hello" }));
    const start2 = ctx.calls.length;
    const r2 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-t-22",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:41:00Z",
      payload: { ticket_id: "LK-22", order_id: "LKO-20" },
    });
    assert.equal(r2.status, 200);
    const slice2 = ctx.calls.slice(start2);
    assert.equal(slice2.some((c) => c.tool === "helpdesk_reply"), false);
    assert.equal(slice2.some((c) => c.tool === "helpdesk_set_status"), false);
  });
});
