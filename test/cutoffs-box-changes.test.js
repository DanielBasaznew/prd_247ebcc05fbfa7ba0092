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

    // Thursday box closes Tuesday 12:00:00 (BR-1, BR-17, BR-18), even with stale live Tue 18:00.
    const thuBefore = evaluateCutoff({ virtualNow: "2026-03-03T11:59:59Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuBefore.rolledOver, false);
    assert.equal(thuBefore.effectiveWeek, "2026-W10");
    assert.equal(thuBefore.cutoffSpec, "tue 12:00");
    assert.equal(thuBefore.liveCutoffSpec, "tue 18:00");
    assert.equal(thuBefore.changeOrderApplied, true);

    const thuExact = evaluateCutoff({ virtualNow: "2026-03-03T12:00:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuExact.rolledOver, false);
    assert.equal(thuExact.effectiveWeek, "2026-W10");

    const thuMsAfter = evaluateCutoff({ virtualNow: "2026-03-03T12:00:00.001Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuMsAfter.rolledOver, true);
    assert.equal(thuMsAfter.effectiveWeek, "2026-W11");

    const thuSecAfter = evaluateCutoff({ virtualNow: "2026-03-03T12:00:01Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuSecAfter.rolledOver, true);
    assert.equal(thuSecAfter.effectiveWeek, "2026-W11");

    const thuAfter = evaluateCutoff({ virtualNow: "2026-03-03T12:01:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuAfter.rolledOver, true);
    assert.equal(thuAfter.effectiveWeek, "2026-W11");

    const thuMidAfternoon = evaluateCutoff({ virtualNow: "2026-03-03T17:59:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuMidAfternoon.rolledOver, true);
    assert.equal(thuMidAfternoon.effectiveWeek, "2026-W11");

    const thuLate = evaluateCutoff({ virtualNow: "2026-03-03T18:01:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(thuLate.rolledOver, true);
    assert.equal(thuLate.effectiveWeek, "2026-W11");

    // Earlier live cutoff wins over Tuesday 12:00.
    const earlierLive = { cutoffs: { tue: "sun 18:00", thu: "tue 10:00", sat: "thu 18:00" }, tz: "Europe/Dublin" };
    const thuLiveEarlierIn = evaluateCutoff({ virtualNow: "2026-03-03T09:59:00Z", cutoffsRes: earlierLive, deliveryDay: "thu" });
    assert.equal(thuLiveEarlierIn.rolledOver, false);
    assert.equal(thuLiveEarlierIn.cutoffSpec, "tue 10:00");
    assert.equal(thuLiveEarlierIn.changeOrderApplied, false);
    const thuLiveEarlierOut = evaluateCutoff({ virtualNow: "2026-03-03T10:01:00Z", cutoffsRes: earlierLive, deliveryDay: "thu" });
    assert.equal(thuLiveEarlierOut.rolledOver, true);
    assert.equal(thuLiveEarlierOut.cutoffSpec, "tue 10:00");

    // Updated live cutoff at Tuesday 12:00 keeps strict boundary without flagging override.
    const updatedLive = { cutoffs: { tue: "sun 18:00", thu: "tue 12:00", sat: "thu 18:00" }, tz: "Europe/Dublin" };
    const thuUpdatedExact = evaluateCutoff({ virtualNow: "2026-03-03T12:00:00Z", cutoffsRes: updatedLive, deliveryDay: "thu" });
    assert.equal(thuUpdatedExact.rolledOver, false);
    assert.equal(thuUpdatedExact.changeOrderApplied, false);
    const thuUpdatedAfter = evaluateCutoff({ virtualNow: "2026-03-03T12:00:01Z", cutoffsRes: updatedLive, deliveryDay: "thu" });
    assert.equal(thuUpdatedAfter.rolledOver, true);

    // DST summer time (Tuesday 2026-03-31, Europe/Dublin = IST = UTC+1): 11:00Z == 12:00 IST.
    const dstThuExact = evaluateCutoff({ virtualNow: "2026-03-31T11:00:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(dstThuExact.rolledOver, false);
    assert.equal(dstThuExact.effectiveWeek, "2026-W14");
    const dstThuAfter = evaluateCutoff({ virtualNow: "2026-03-31T11:01:00Z", cutoffsRes: cutoffs, deliveryDay: "thu" });
    assert.equal(dstThuAfter.rolledOver, true);
    assert.equal(dstThuAfter.effectiveWeek, "2026-W15");

    // Missing live thu entry defaults safely to Tuesday 12:00.
    const missingThu = { cutoffs: { tue: "sun 18:00", sat: "thu 18:00" }, tz: "Europe/Dublin" };
    const thuMissingAfter = evaluateCutoff({ virtualNow: "2026-03-03T12:01:00Z", cutoffsRes: missingThu, deliveryDay: "thu" });
    assert.equal(thuMissingAfter.rolledOver, true);
    assert.equal(thuMissingAfter.cutoffSpec, "tue 12:00");

    // Earlier day live cutoff (Monday 18:00) also wins over Tuesday 12:00.
    const monLive = { cutoffs: { tue: "sun 18:00", thu: "mon 18:00", sat: "thu 18:00" }, tz: "Europe/Dublin" };
    const thuMonOut = evaluateCutoff({ virtualNow: "2026-03-02T18:01:00Z", cutoffsRes: monLive, deliveryDay: "thu" });
    assert.equal(thuMonOut.rolledOver, true);
    assert.equal(thuMonOut.cutoffSpec, "mon 18:00");
    assert.equal(thuMonOut.changeOrderApplied, false);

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

    // Pause for 2 weeks (Thursday box before Tue 12:00 cutoff -> W10 + 2 = W12)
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
      virtual_now: "2026-03-03T11:30:00Z", // Tue 11:30 Dublin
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

  it("enforces Tuesday 12:00 Europe/Dublin for Thursday skips and address changes even with stale live 18:00 (AC-8, AC-9, BR-17, BR-18)", async () => {
    worldState.orders.set("LKO-THU-1", makeOrderResponse({
      id: "LKO-THU-1",
      customer: "cust-thu1",
      delivered_at: "2026-03-19T17:00", // Thursday of W12
    }));
    worldState.subs.set("sub-thu1", {
      subscription: { id: "sub-thu1", customer: "cust-thu1", status: "active", delivery_day: "thu", allergens: [], meals: [] },
    });

    // Skip at exact Tuesday 12:00:00 Europe/Dublin -> IN TIME for W12!
    worldState.tickets.set("LK-THU-SKIP-IN", makeTicketResponse({
      id: "LK-THU-SKIP-IN",
      customer: "cust-thu1",
      order_id: "LKO-THU-1",
      text: "Skip Thu sub-thu1",
    }));
    const s1 = ctx.calls.length;
    const r1 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-skip-1200",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:00:00Z", // Tue 12:00:00 Dublin
      payload: { ticket_id: "LK-THU-SKIP-IN", order_id: "LKO-THU-1" },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.status, "handled");
    assert.match(r1.json.summary, /FR-4/);
    assert.match(r1.json.summary, /BR-18/);
    assert.match(r1.json.summary, /BR-17/);
    assert.doesNotMatch(r1.json.summary, /BR-2/);
    const slice1 = ctx.calls.slice(s1);
    assert.equal(slice1.some((c) => c.tool === "kitchen_get_cutoffs"), true);
    assert.deepEqual(slice1.find((c) => c.tool === "subscription_skip").args, { subscription_id: "sub-thu1", week: "2026-W12" });
    assert.equal(ctx.store.listPackingEvents("2026-W12").some((e) => e.ticket_id === "LK-THU-SKIP-IN" && e.delivery_day === "thu"), true);

    // Skip at Tuesday 12:01:00 Europe/Dublin with stale live tue 18:00 -> POST-CUTOFF, rolls to W13!
    worldState.tickets.set("LK-THU-SKIP-OUT", makeTicketResponse({
      id: "LK-THU-SKIP-OUT",
      customer: "cust-thu1",
      order_id: "LKO-THU-1",
      text: "Please skip my Thursday box for sub-thu1",
    }));
    const s2 = ctx.calls.length;
    const r2 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-skip-1201",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z", // Tue 12:01:00 Dublin
      payload: { ticket_id: "LK-THU-SKIP-OUT", order_id: "LKO-THU-1" },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.status, "handled");
    assert.match(r2.json.summary, /BR-2/);
    assert.match(r2.json.summary, /BR-17/);
    assert.match(r2.json.summary, /BR-18/);
    const slice2 = ctx.calls.slice(s2);
    assert.equal(slice2.some((c) => c.tool === "kitchen_get_cutoffs"), true);
    assert.deepEqual(slice2.find((c) => c.tool === "subscription_skip").args, { subscription_id: "sub-thu1", week: "2026-W13" });
    const reply2 = slice2.find((c) => c.tool === "helpdesk_reply").args.text;
    assert.match(reply2, /tue 12:00 Europe\/Dublin/i);
    assert.match(reply2, /following week/i);
    assert.match(reply2, /2026-W13/);
    assert.equal(reply2.endsWith("The Larkspur Pantry team"), true);
    assert.equal(ctx.store.listPackingEvents("2026-W13").some((e) => e.ticket_id === "LK-THU-SKIP-OUT" && e.delivery_day === "thu"), true);

    // Address change at exact Tuesday 12:00:00 (inferred from order.delivered_at) -> IN TIME for W12.
    worldState.tickets.set("LK-THU-ADDR-IN", makeTicketResponse({
      id: "LK-THU-ADDR-IN",
      customer: "cust-thu1",
      order_id: "LKO-THU-1",
      text: "Update my delivery address to 5 Baggot Street, Dublin 2",
    }));
    const s3 = ctx.calls.length;
    const r3 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-addr-1200",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:00:00Z",
      payload: { ticket_id: "LK-THU-ADDR-IN", order_id: "LKO-THU-1" },
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.status, "handled");
    assert.match(r3.json.summary, /FR-7/);
    assert.doesNotMatch(r3.json.summary, /BR-2/);
    assert.deepEqual(ctx.calls.slice(s3).find((c) => c.tool === "orders_update_address").facts, ["address", "LK-THU-ADDR-IN", "LKO-THU-1", "2026-W12"]);

    // Address change at Tuesday 12:01:00 with stale live tue 18:00 -> POST-CUTOFF, rolls to W13.
    worldState.tickets.set("LK-THU-ADDR-OUT", makeTicketResponse({
      id: "LK-THU-ADDR-OUT",
      customer: "cust-thu1",
      order_id: "LKO-THU-1",
      text: "Change address on my Thursday box to 9 Dawson Street, Dublin 2",
    }));
    const s4 = ctx.calls.length;
    const r4 = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-addr-1201",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z",
      payload: { ticket_id: "LK-THU-ADDR-OUT", order_id: "LKO-THU-1" },
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.json.status, "handled");
    assert.match(r4.json.summary, /FR-7/);
    assert.match(r4.json.summary, /BR-2/);
    const slice4 = ctx.calls.slice(s4);
    const addrCall4 = slice4.find((c) => c.tool === "orders_update_address");
    assert.deepEqual(addrCall4.args, { order_id: "LKO-THU-1", address: "9 Dawson Street, Dublin 2" });
    assert.deepEqual(addrCall4.facts, ["address", "LK-THU-ADDR-OUT", "LKO-THU-1", "2026-W13"]);
    const reply4 = slice4.find((c) => c.tool === "helpdesk_reply").args.text;
    assert.match(reply4, /tue 12:00 Europe\/Dublin/i);
    assert.match(reply4, /following week/i);
    assert.match(reply4, /2026-W13/);
  });

  it("rolls Thursday pause, cancel, and swap after Tuesday 12:00, keeps prior executed changes intact, and quotes tue 12:00 in policy replies (BR-17, BR-18)", async () => {
    worldState.orders.set("LKO-THU-2", makeOrderResponse({
      id: "LKO-THU-2",
      customer: "cust-thu2",
      delivered_at: "2026-03-19T17:00",
    }));
    worldState.subs.set("sub-thu2", {
      subscription: { id: "sub-thu2", customer: "cust-thu2", status: "active", delivery_day: "thu", allergens: [], meals: [] },
    });

    // Pause after 12:00 -> rolls to W13.
    worldState.tickets.set("LK-THU-PAUSE-OUT", makeTicketResponse({
      id: "LK-THU-PAUSE-OUT",
      customer: "cust-thu2",
      order_id: "LKO-THU-2",
      text: "Pause my Thursday box sub-thu2",
    }));
    const sp = ctx.calls.length;
    const rp = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-pause-1201",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z",
      payload: { ticket_id: "LK-THU-PAUSE-OUT", order_id: "LKO-THU-2" },
    });
    assert.equal(rp.status, 200);
    assert.match(rp.json.summary, /FR-5/);
    assert.match(rp.json.summary, /BR-2/);
    assert.deepEqual(ctx.calls.slice(sp).find((c) => c.tool === "subscription_pause").args, { subscription_id: "sub-thu2", until_week: "2026-W13" });

    // Cancel after 12:00 -> notifies following week & tue 12:00.
    worldState.tickets.set("LK-THU-CANCEL-OUT", makeTicketResponse({
      id: "LK-THU-CANCEL-OUT",
      customer: "cust-thu2",
      order_id: "LKO-THU-2",
      text: "Cancel my Thursday subscription sub-thu2 please",
    }));
    const sc = ctx.calls.length;
    const rc = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-cancel-1201",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z",
      payload: { ticket_id: "LK-THU-CANCEL-OUT", order_id: "LKO-THU-2" },
    });
    assert.equal(rc.status, 200);
    assert.match(rc.json.summary, /FR-6/);
    assert.match(rc.json.summary, /BR-2/);
    assert.match(ctx.calls.slice(sc).find((c) => c.tool === "helpdesk_reply").args.text, /tue 12:00 Europe\/Dublin/i);

    // Swap after 12:00 -> rolls to W13.
    worldState.tickets.set("LK-THU-SWAP-OUT", makeTicketResponse({
      id: "LK-THU-SWAP-OUT",
      customer: "cust-thu2",
      order_id: "LKO-THU-2",
      text: "Swap satay noodles for chicken tagine on Thursday sub-thu2",
    }));
    const ss = ctx.calls.length;
    const rs = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-swap-1201",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z",
      payload: { ticket_id: "LK-THU-SWAP-OUT", order_id: "LKO-THU-2" },
    });
    assert.equal(rs.status, 200);
    assert.match(rs.json.summary, /FR-8/);
    assert.match(rs.json.summary, /BR-2/);
    assert.equal(ctx.store.listPackingEvents("2026-W13").some((e) => e.ticket_id === "LK-THU-SWAP-OUT" && e.kind === "swap"), true);

    // Forward-only (BR-17): re-delivering earlier ticket LK-S1 under new request_id does not re-execute or alter W10 events.
    const countBeforeReplay = ctx.calls.length;
    const replay = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-replay-s1-after-change",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:05:00Z",
      payload: { ticket_id: "LK-S1", order_id: "LKO-S1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(ctx.calls.length, countBeforeReplay);
    assert.equal(ctx.store.listPackingEvents("2026-W10").some((e) => e.ticket_id === "LK-S1"), true);

    // Policy question quotes effective Thursday tue 12:00 even when live kitchen_get_cutoffs returns tue 18:00.
    worldState.tickets.set("LK-THU-POL", makeTicketResponse({
      id: "LK-THU-POL",
      customer: "cust-thu2",
      order_id: "LKO-THU-2",
      text: "When do Thursday boxes close? Your site says 48 hours.",
    }));
    const spol = ctx.calls.length;
    const rpol = await postJson(`${baseUrl}/deliver`, {
      request_id: "req-thu-pol",
      kind: "ticket.created",
      virtual_now: "2026-03-17T12:01:00Z",
      payload: { ticket_id: "LK-THU-POL", order_id: "LKO-THU-2" },
    });
    assert.equal(rpol.status, 200);
    const polReply = ctx.calls.slice(spol).find((c) => c.tool === "helpdesk_reply").args.text;
    assert.match(polReply, /Thursday boxes close tue 12:00/i);
    assert.doesNotMatch(polReply, /Thursday boxes close tue 18:00/i);
  });
});
