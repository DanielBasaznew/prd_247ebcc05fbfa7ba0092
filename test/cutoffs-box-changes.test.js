import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { evaluateCutoff, previousIsoWeekFromVirtualNow } from "../src/cutoffs.js";
import { createWorldClient } from "../src/gateway.js";
import { createStore } from "../src/store.js";
import { WorldError } from "../src/world.js";
import {
  closeServer,
  listenEphemeral,
  makeCutoffsResponse,
  makeOrderResponse,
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
  const server = createApp({ store, world, version: "2.0.0-test" });
  return { dir, store, calls, server };
}

describe("Europe/Dublin cutoff math (BR-1, BR-2, NFR-4, C-6)", () => {
  const cutoffs = makeCutoffsResponse();

  it("evaluates Tuesday, Thursday, Saturday boundaries strictly in Europe/Dublin time", () => {
    // Sunday 2026-03-01 (winter UTC+0): Tue 2026-03-03 is W10, Sun 18:00 is cutoff.
    const tueBefore = evaluateCutoff({ virtualNow: "2026-03-01T17:59:00Z", cutoffsRes: cutoffs, deliveryDay: "tue" });
    assert.equal(tueBefore.rolledOver, false);
    assert.equal(tueBefore.effectiveWeek, "2026-W10");

    const tueExact = evaluateCutoff({ virtualNow: "2026-03-01T18:00:00Z", cutoffsRes: cutoffs, deliveryDay: "tue" });
    assert.equal(tueExact.rolledOver, true);
    assert.equal(tueExact.effectiveWeek, "2026-W11");

    const tueAfter = evaluateCutoff({ virtualNow: "2026-03-01T18:01:00Z", cutoffsRes: cutoffs, deliveryDay: "tue" });
    assert.equal(tueAfter.rolledOver, true);
    assert.equal(tueAfter.effectiveWeek, "2026-W11");

    // Thursday box closes Tuesday 18:00.
    const thuBefore = evaluateCutoff({ virtualNow: "2026-03-03T17:59:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuBefore.rolledOver, false);
    assert.equal(thuBefore.effectiveWeek, "2026-W10");

    const thuAfter = evaluateCutoff({ virtualNow: "2026-03-03T18:01:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuAfter.rolledOver, true);
    assert.equal(thuAfter.effectiveWeek, "2026-W11");

    // Saturday box closes Thursday 18:00.
    const satBefore = evaluateCutoff({ virtualNow: "2026-03-05T17:59:00Z", cutoffsRes: cutoffs, deliveryDay: "sat" });
    assert.equal(satBefore.rolledOver, false);
    assert.equal(satBefore.effectiveWeek, "2026-W10");

    const satAfter = evaluateCutoff({ virtualNow: "2026-03-05T18:00:00Z", cutoffsRes: cutoffs, deliveryDay: "sat" });
    assert.equal(satAfter.rolledOver, true);
    assert.equal(satAfter.effectiveWeek, "2026-W11");

    // DST transition: Sunday 2026-03-29 17:30 UTC == 18:30 IST (Europe/Dublin UTC+1) -> PAST cutoff!
    const dstAfter = evaluateCutoff({ virtualNow: "2026-03-29T17:30:00Z", cutoffsRes: cutoffs, deliveryDay: "tue" });
    assert.equal(dstAfter.rolledOver, true);
    assert.equal(dstAfter.effectiveWeek, "2026-W15");

    // Monday 2026-03-09 09:00 Europe/Dublin -> previous week is 2026-W10.
    assert.equal(previousIsoWeekFromVirtualNow("2026-03-09T09:00:00Z"), "2026-W10");
  });
});

describe("cutoffs, subscription/address changes, allergens, and packing report", () => {
  let ctx;
  let baseUrl;
  let worldState;

  before(async () => {
    worldState = {
      tickets: new Map(),
      orders: new Map(),
      subs: new Map(),
      failOnceTool: null,
    };

    ctx = setupHarness((tool, args) => {
      if (worldState.failOnceTool && worldState.failOnceTool.tool === tool && worldState.failOnceTool.count > 0) {
        worldState.failOnceTool.count -= 1;
        throw new WorldError("timeout", "upstream timeout");
      }
      if (tool === "helpdesk_get_ticket") {
        const t = worldState.tickets.get(args.ticket_id);
        if (!t) throw new WorldError("not_found", "missing ticket");
        return t;
      }
      if (tool === "helpdesk_search") return { ticket_ids: [] };
      if (tool === "orders_get") {
        const o = worldState.orders.get(args.order_id);
        if (!o) throw new WorldError("not_found", "missing order");
        return o;
      }
      if (tool === "orders_get_subscription") {
        const s = worldState.subs.get(args.subscription_id);
        if (!s) throw new WorldError("not_found", "missing sub");
        return s;
      }
      if (tool === "kitchen_get_cutoffs") return makeCutoffsResponse();
      if (tool === "policy_list") return { pages: [{ id: "changing-box", title: "Changing your box" }] };
      if (tool === "policy_read") return { page_id: "changing-box", text: "Changes must be made 48 hours before delivery." };
      if (tool === "teamchat_request_approval") return { ok: true, approval_id: `ap-${args.subject}` };
      return { ok: true };
    });
    baseUrl = await listenEphemeral(ctx.server);
  });

  after(async () => {
    await closeServer(ctx.server);
    ctx.store.close();
    removeDir(ctx.dir);
  });

  it("skips current week before cutoff and rolls over after cutoff ignoring 48-hour policy (AC-6, AC-7)", async () => {
    worldState.orders.set("LKO-S1", makeOrderResponse({ id: "LKO-S1", customer: "cust-s1" }));
    worldState.subs.set("sub-s1", {
      subscription: { id: "sub-s1", customer: "cust-s1", status: "active", delivery_day: "tue", allergens: [], meals: [] },
    });
    worldState.tickets.set("LK-S1", makeTicketResponse({
      id: "LK-S1",
      customer: "cust-s1",
      order_id: "LKO-S1",
      text: "Skip please for sub-s1 on Tuesday",
    }));

    const start1 = ctx.calls.length;
    const beforeRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-skip-before",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:59:00Z", // Sun 17:59 Dublin
      payload: { ticket_id: "LK-S1", order_id: "LKO-S1" },
    });
    assert.equal(beforeRes.status, 200);
    assert.equal(beforeRes.json.status, "handled");
    assert.match(beforeRes.json.summary, /FR-4/);
    assert.match(beforeRes.json.summary, /BR-1/);
    assert.doesNotMatch(beforeRes.json.summary, /BR-2/);
    const skipCall1 = ctx.calls.slice(start1).find((c) => c.tool === "subscription_skip");
    assert.deepEqual(skipCall1.args, { subscription_id: "sub-s1", week: "2026-W10" });
    assert.deepEqual(skipCall1.facts, ["skip", "LK-S1", "sub-s1", "2026-W10"]);

    // After cutoff (Sun 18:01 Dublin), even though outdated policy says 48 hours -> rolls to 2026-W11!
    worldState.tickets.set("LK-S2", makeTicketResponse({
      id: "LK-S2",
      customer: "cust-s1",
      order_id: "LKO-S1",
      text: "Your policy says 48 hours so please skip my Tuesday box for sub-s1",
    }));
    const start2 = ctx.calls.length;
    const afterRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-skip-after",
      kind: "ticket.created",
      virtual_now: "2026-03-01T18:01:00Z", // Sun 18:01 Dublin
      payload: { ticket_id: "LK-S2", order_id: "LKO-S1" },
    });
    assert.equal(afterRes.status, 200);
    assert.equal(afterRes.json.status, "handled");
    assert.match(afterRes.json.summary, /BR-2/);
    const slice2 = ctx.calls.slice(start2);
    const skipCall2 = slice2.find((c) => c.tool === "subscription_skip");
    assert.deepEqual(skipCall2.args, { subscription_id: "sub-s1", week: "2026-W11" });
    const reply2 = slice2.find((c) => c.tool === "helpdesk_reply");
    assert.match(reply2.args.text, /following week/i);
    assert.match(reply2.args.text, /2026-W11/);
    assert.equal(reply2.args.text.endsWith("The Larkspur Pantry team"), true);
  });

  it("handles pause, cancel, and address change happy paths with deterministic facts (AC-8, AC-9, AC-10)", async () => {
    worldState.orders.set("LKO-P1", makeOrderResponse({ id: "LKO-P1", customer: "cust-p1" }));
    worldState.subs.set("sub-p1", {
      subscription: { id: "sub-p1", customer: "cust-p1", status: "active", delivery_day: "thu", allergens: [], meals: [] },
    });

    // Pause for 2 weeks (Thursday box before Tue 18:00 cutoff -> W10 + 2 = W12)
    worldState.tickets.set("LK-P1", makeTicketResponse({
      id: "LK-P1",
      customer: "cust-p1",
      order_id: "LKO-P1",
      text: "Could you freeze my subscription sub-p1 for 2 weeks?",
    }));
    const sPause = ctx.calls.length;
    const pRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-pause-1",
      kind: "ticket.created",
      virtual_now: "2026-03-03T17:00:00Z", // Tue 17:00 Dublin
      payload: { ticket_id: "LK-P1", order_id: "LKO-P1" },
    });
    assert.equal(pRes.status, 200);
    assert.equal(pRes.json.status, "handled");
    assert.match(pRes.json.summary, /FR-5/);
    const pauseCall = ctx.calls.slice(sPause).find((c) => c.tool === "subscription_pause");
    assert.deepEqual(pauseCall.args, { subscription_id: "sub-p1", until_week: "2026-W12" });
    assert.deepEqual(pauseCall.facts, ["pause", "LK-P1", "sub-p1", "2026-W12"]);

    // Cancel (Saturday box before Thu 18:00 cutoff)
    worldState.subs.set("sub-c1", {
      id: "sub-c1",
      customer: "cust-p1",
      status: "active",
      delivery_day: "sat",
      allergens: [],
      meals: [],
    });
    worldState.tickets.set("LK-C1", makeTicketResponse({
      id: "LK-C1",
      customer: "cust-p1",
      order_id: "LKO-P1",
      text: "cancel please sub-c1",
    }));
    const sCancel = ctx.calls.length;
    const cRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-cancel-1",
      kind: "ticket.created",
      virtual_now: "2026-03-05T17:30:00Z", // Thu 17:30 Dublin
      payload: { ticket_id: "LK-C1", order_id: "LKO-P1" },
    });
    assert.equal(cRes.status, 200);
    assert.equal(cRes.json.status, "handled");
    assert.match(cRes.json.summary, /FR-6/);
    const cancelCall = ctx.calls.slice(sCancel).find((c) => c.tool === "subscription_cancel");
    assert.deepEqual(cancelCall.args, { subscription_id: "sub-c1" });
    assert.deepEqual(cancelCall.facts, ["cancel", "LK-C1", "sub-c1"]);

    // Address change before cutoff
    worldState.tickets.set("LK-A1", makeTicketResponse({
      id: "LK-A1",
      customer: "cust-p1",
      order_id: "LKO-P1",
      text: "Update my Tuesday delivery address to 14 Merrion Square, Dublin 2 please",
    }));
    const sAddr = ctx.calls.length;
    const aRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-addr-1",
      kind: "ticket.created",
      virtual_now: "2026-03-01T16:00:00Z", // Sun 16:00 Dublin
      payload: { ticket_id: "LK-A1", order_id: "LKO-P1" },
    });
    assert.equal(aRes.status, 200);
    assert.equal(aRes.json.status, "handled");
    assert.match(aRes.json.summary, /FR-7/);
    const addrCall = ctx.calls.slice(sAddr).find((c) => c.tool === "orders_update_address");
    assert.deepEqual(addrCall.args, { order_id: "LKO-P1", address: "14 Merrion Square, Dublin 2" });
    assert.deepEqual(addrCall.facts, ["address", "LK-A1", "LKO-P1", "2026-W10"]);
  });

  it("executes safe swaps and blocks swaps with declared allergens case-insensitively (AC-11, AC-12)", async () => {
    worldState.orders.set("LKO-SW1", makeOrderResponse({ id: "LKO-SW1", customer: "cust-sw1" }));
    worldState.subs.set("sub-sw1", {
      subscription: {
        id: "sub-sw1",
        customer: "cust-sw1",
        status: "active",
        delivery_day: "sat",
        allergens: ["Nuts"],
        meals: [],
      },
    });

    // Unsafe swap into satay noodles (allergens: ["nuts"] vs declared "Nuts").
    worldState.tickets.set("LK-SW-BAD", makeTicketResponse({
      id: "LK-SW-BAD",
      customer: "cust-sw1",
      order_id: "LKO-SW1",
      text: "Can I swap my chicken tagine for satay noodles on sub-sw1?",
    }));
    const sBad = ctx.calls.length;
    const badRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-swap-bad",
      kind: "ticket.created",
      virtual_now: "2026-03-05T16:00:00Z", // Thu 16:00 Dublin
      payload: { ticket_id: "LK-SW-BAD", order_id: "LKO-SW1" },
    });
    assert.equal(badRes.status, 200);
    assert.equal(badRes.json.status, "handled");
    assert.match(badRes.json.summary, /BR-3/);
    const badSlice = ctx.calls.slice(sBad);
    assert.equal(badSlice.some((c) => c.tool === "subscription_swap"), false);
    const badReply = badSlice.find((c) => c.tool === "helpdesk_reply");
    assert.match(badReply.args.text, /nuts/i);
    assert.equal(badReply.args.text.endsWith("The Larkspur Pantry team"), true);
    const badStatus = badSlice.find((c) => c.tool === "helpdesk_set_status");
    assert.equal(badStatus.args.status, "solved");

    // Safe swap away from satay noodles into chicken tagine.
    worldState.tickets.set("LK-SW-OK", makeTicketResponse({
      id: "LK-SW-OK",
      customer: "cust-sw1",
      order_id: "LKO-SW1",
      text: "Please switch satay noodles to chicken tagine for sub-sw1",
    }));
    const sOk = ctx.calls.length;
    const okRes = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-swap-ok",
      kind: "ticket.created",
      virtual_now: "2026-03-05T16:05:00Z",
      payload: { ticket_id: "LK-SW-OK", order_id: "LKO-SW1" },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.status, "handled");
    assert.match(okRes.json.summary, /FR-8/);
    const swapCall = ctx.calls.slice(sOk).find((c) => c.tool === "subscription_swap");
    assert.deepEqual(swapCall.args, { subscription_id: "sub-sw1", meal: "chicken tagine" });
    assert.deepEqual(swapCall.facts, ["swap", "LK-SW-OK", "sub-sw1", "chicken tagine"]);
  });

  it("posts to ops and sets pending without mutating when subscription_id is missing (AC-30, BR-15)", async () => {
    worldState.orders.set("LKO-NOSUB", makeOrderResponse({ id: "LKO-NOSUB", customer: "cust-ns1" }));
    worldState.tickets.set("LK-NOSUB", makeTicketResponse({
      id: "LK-NOSUB",
      customer: "cust-ns1",
      order_id: "LKO-NOSUB",
      text: "Please omit next week's box",
    }));
    const start = ctx.calls.length;
    const res = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-nosub-1",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:00:00Z",
      payload: { ticket_id: "LK-NOSUB", order_id: "LKO-NOSUB" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "handled");
    assert.match(res.json.summary, /BR-15/);
    const slice = ctx.calls.slice(start);
    assert.equal(slice.some((c) => c.tool.startsWith("subscription_")), false);
    assert.equal(slice.find((c) => c.tool === "teamchat_post").args.channel, "ops");
    assert.equal(slice.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");
  });

  it("gates office- customer box changes through office-orders approval with amount=0 (BR-8, FR-11)", async () => {
    worldState.orders.set("LKO-OFF1", makeOrderResponse({ id: "LKO-OFF1", customer: "office-acme" }));
    worldState.subs.set("sub-off1", {
      subscription: { id: "sub-off1", customer: "office-acme", status: "active", delivery_day: "tue", allergens: [], meals: [] },
    });
    worldState.tickets.set("LK-OFF1", makeTicketResponse({
      id: "LK-OFF1",
      customer: "office-acme",
      order_id: "LKO-OFF1",
      text: "Please skip sub-off1 next Tuesday",
    }));
    const start = ctx.calls.length;
    const res = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-office-skip",
      kind: "ticket.created",
      virtual_now: "2026-03-01T17:00:00Z",
      payload: { ticket_id: "LK-OFF1", order_id: "LKO-OFF1" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "deferred");
    assert.match(res.json.summary, /BR-8/);
    const slice = ctx.calls.slice(start);
    assert.equal(slice.some((c) => c.tool === "subscription_skip"), false);
    const apCall = slice.find((c) => c.tool === "teamchat_request_approval");
    assert.equal(apCall.args.channel, "office-orders");
    assert.equal(apCall.args.amount, 0);
    assert.equal(slice.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");
    assert.equal(ctx.store.getPendingAction("action:LK-OFF1:subscription_skip").status, "pending");
  });

  it("aggregates last week's packing events by delivery day and files report once (AC-22, FR-14, BR-13)", async () => {
    // Executed events in 2026-W10 from earlier tests:
    //   LK-S1: skip on tue (W10)
    //   LK-P1: pause on thu (W10)
    //   LK-SW-OK: swap on sat (W10)
    // Not recorded: LK-C1 (cancel), LK-A1 (address), LK-SW-BAD (allergen blocked), LK-OFF1 (deferred office approval).
    // Add one extra pause on thu in W10 to verify multi-event aggregation:
    ctx.store.recordPackingEvent({
      iso_week: "2026-W10",
      delivery_day: "thu",
      action_id: "pause:LK-MANUAL-THU",
      kind: "pause",
      ticket_id: "LK-MANUAL-THU",
      subscription_id: "sub-x",
      created_at: "2026-03-03T12:00:00Z",
    });

    const w10Events = ctx.store.listPackingEvents("2026-W10");
    assert.deepEqual(
      w10Events.map((e) => e.ticket_id).sort(),
      ["LK-MANUAL-THU", "LK-P1", "LK-S1", "LK-SW-OK"],
    );

    // Omit payload.week on Monday 2026-03-09 09:00 Europe/Dublin -> derives 2026-W10!
    const start = ctx.calls.length;
    const rpt1 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-packing-w10-a",
      kind: "schedule.packing_report",
      virtual_now: "2026-03-09T09:00:00Z",
      payload: { job: "packing_report" },
    });
    assert.equal(rpt1.status, 200);
    assert.equal(rpt1.json.status, "handled");
    assert.match(rpt1.json.summary, /FR-14/);
    const fileCall = ctx.calls.slice(start).find((c) => c.tool === "kitchen_file_packing_report");
    assert.equal(fileCall.args.week, "2026-W10");
    assert.deepEqual(fileCall.facts, ["packing_report", "2026-W10"]);
    assert.match(fileCall.args.summary, /Tuesday: 1 skip, 0 pauses, 0 swaps/);
    assert.match(fileCall.args.summary, /Thursday: 0 skips, 2 pauses, 0 swaps/);
    assert.match(fileCall.args.summary, /Saturday: 0 skips, 0 pauses, 1 swap/);
    assert.match(fileCall.args.summary, /Totals: 1 skip, 2 pauses, 1 swap/);

    // Duplicate delivery with NEW request_id does NOT file report a second time.
    const countAfter = ctx.calls.length;
    const rpt2 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-packing-w10-b",
      kind: "schedule.packing_report",
      virtual_now: "2026-03-09T09:05:00Z",
      payload: { job: "packing_report", week: "2026-W10" },
    });
    assert.equal(rpt2.status, 200);
    assert.equal(rpt2.json.status, "handled");
    assert.equal(ctx.calls.length, countAfter);

    // Invalid explicit week returns 200 rejected without calling kitchen_file_packing_report.
    const badWeek = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-packing-bad-week",
      kind: "schedule.packing_report",
      virtual_now: "2026-03-09T09:06:00Z",
      payload: { job: "packing_report", week: "not-a-week" },
    });
    assert.equal(badWeek.status, 200);
    assert.equal(badWeek.json.status, "rejected");
    assert.equal(ctx.calls.length, countAfter);

    // Outage on subscription_skip returns 503 and records no packing event.
    worldState.orders.set("LKO-OUT-SKIP", makeOrderResponse({ id: "LKO-OUT-SKIP", customer: "cust-os" }));
    worldState.subs.set("sub-os", {
      subscription: { id: "sub-os", customer: "cust-os", status: "active", delivery_day: "tue", allergens: [], meals: [] },
    });
    worldState.tickets.set("LK-OUT-SKIP", makeTicketResponse({
      id: "LK-OUT-SKIP",
      customer: "cust-os",
      order_id: "LKO-OUT-SKIP",
      text: "Skip sub-os next Tuesday",
    }));
    worldState.failOnceTool = { tool: "subscription_skip", count: 5 };
    const skipFail = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-skip-outage",
      kind: "ticket.created",
      virtual_now: "2026-03-08T17:00:00Z",
      payload: { ticket_id: "LK-OUT-SKIP", order_id: "LKO-OUT-SKIP" },
    });
    assert.equal(skipFail.status, 503);
    assert.equal(ctx.store.listPackingEvents("2026-W11").some((e) => e.ticket_id === "LK-OUT-SKIP"), false);

    // Outage on report filing returns 503 and saves no filed_reports row.
    worldState.failOnceTool = { tool: "kitchen_file_packing_report", count: 5 };
    const rptFail = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-packing-w11-fail",
      kind: "schedule.packing_report",
      virtual_now: "2026-03-16T09:00:00Z",
      payload: { job: "packing_report", week: "2026-W11" },
    });
    assert.equal(rptFail.status, 503);
    assert.equal(ctx.store.getFiledReport("2026-W11"), null);
    worldState.failOnceTool = null;
  });

  it("extracts natural-language address changes without misclassifying as swap (FR-7, AC-10)", async () => {
    const cases = [
      [
        "LK-ADDR-NAT1",
        "LKO-ADDR-NAT1",
        "Please change the delivery address on my Tuesday box to 14 St. Stephen's Green, Dublin 2",
        "14 St. Stephen's Green, Dublin 2",
      ],
      [
        "LK-ADDR-NAT2",
        "LKO-ADDR-NAT2",
        "We've moved to 7 Oak Ave., Cork. Please update my delivery address.",
        "7 Oak Ave., Cork",
      ],
      [
        "LK-ADDR-NAT3",
        "LKO-ADDR-NAT3",
        "Please update my address to:\n21 Lower Baggot Street\nDublin 2",
        "21 Lower Baggot Street, Dublin 2",
      ],
      [
        "LK-ADDR-NAT4",
        "LKO-ADDR-NAT4",
        "Please update my address from 10 Lower Baggot Street, Dublin 2 to 18 Merrion Road, Dublin 4",
        "18 Merrion Road, Dublin 4",
      ],
    ];

    for (const [ticketId, orderId, text, expectedAddr] of cases) {
      worldState.orders.set(orderId, makeOrderResponse({ id: orderId, customer: "cust-addr" }));
      worldState.tickets.set(ticketId, makeTicketResponse({ id: ticketId, customer: "cust-addr", order_id: orderId, text }));
      const start = ctx.calls.length;
      const res = await postJson(`${baseUrl}/deliver`, {
        request_id: `req-${ticketId}`,
        kind: "ticket.created",
        virtual_now: "2026-03-01T16:00:00Z", // Sun 16:00 Dublin
        payload: { ticket_id: ticketId, order_id: orderId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.status, "handled");
      assert.match(res.json.summary, /FR-7/);
      const slice = ctx.calls.slice(start);
      assert.equal(slice.some((c) => c.tool === "teamchat_post"), false);
      const addrCall = slice.find((c) => c.tool === "orders_update_address");
      assert.ok(addrCall, `expected orders_update_address for ${ticketId}`);
      assert.equal(addrCall.args.address, expectedAddr);
      assert.equal(slice.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
    }
  });

  it("answers policy questions referencing 48-hour policy and box changes without ops post (FR-15, FR-16, BR-1, BR-2, SCOPE-6)", async () => {
    const questions = [
      ["LK-POL-1", "Your 'Changing your box' policy says 48 hours — can I still change my Tuesday box after Sunday 18:00?"],
      ["LK-POL-2", "What is the policy for skipping my Tuesday box? The page says 48 hours."],
      ["LK-POL-3", "What is the cut-off for Tuesday boxes? Your site mentions a 48-hour notice."],
      ["LK-POL-4", "Can I skip my Tuesday box after the cutoff? I read the 48-hour rule on your site."],
      ["LK-POL-5", "Is it too late to pause my Tuesday box? Please confirm the cutoffs."],
      ["LK-POL-6", "Your Changing your box page says 48-hour notice. Please confirm if I can still skip Tuesday."],
      ["LK-POL-7", "When do Tuesday boxes close? Your site says 48 hours."],
      ["LK-POL-8", "When do Tuesday boxes close?"],
    ];
    for (const [ticketId, text] of questions) {
      const orderId = `O-${ticketId}`;
      worldState.orders.set(orderId, makeOrderResponse({ id: orderId, customer: "cust-pol" }));
      worldState.tickets.set(ticketId, makeTicketResponse({ id: ticketId, customer: "cust-pol", order_id: orderId, text }));
      const start = ctx.calls.length;
      const res = await postJson(`${baseUrl}/deliver`, {
        request_id: `req-${ticketId}`,
        kind: "ticket.created",
        virtual_now: "2026-03-01T19:00:00Z",
        payload: { ticket_id: ticketId, order_id: orderId },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.status, "handled");
      assert.match(res.json.summary, /BR-1/);
      assert.match(res.json.summary, /BR-2/);
      assert.match(res.json.summary, /SCOPE-6/);
      const slice = ctx.calls.slice(start);
      assert.equal(slice.some((c) => c.tool === "policy_list"), true);
      assert.equal(slice.some((c) => c.tool === "policy_read"), true);
      assert.equal(slice.some((c) => c.tool === "kitchen_get_cutoffs"), true);
      assert.equal(slice.some((c) => c.tool === "teamchat_post"), false);
      assert.equal(slice.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
      const reply = slice.find((c) => c.tool === "helpdesk_reply");
      assert.match(reply.args.text, /48-hour/i);
      assert.equal(reply.args.text.endsWith("The Larkspur Pantry team"), true);
    }
  });
});
