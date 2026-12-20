# Design (mold revision 2)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Larkspur Pantry Box Desk (change-order revision) is a durably backed HTTP service implementing vdh.product/1 (POST /deliver on 127.0.0.1 with no product-side auth). It handles ticket.created, approval.decided, refund.settled, and schedule.packing_report deliveries using virtual_now as the sole clock in Europe/Dublin time, delegates all reads and writes to the mold-declared world tools via the harness gateway, enforces the three change-order rules forward-only (Thursday boxes close Tuesday 12:00 Europe/Dublin even if live cutoffs return 18:00; spoiled items with photo evidence are refunded to the card via payments_refund rather than store credit; missing-item refunds strictly over 2000 cents require accounts approval while other card refunds remain gated at >= 30000 cents), deduplicates request_id and logical events, persists multi-step workflow and weekly packing state durably, and returns HTTP 503 with no final claim on client service outages.

## Delivery kinds
- `ticket.created`: Intake a new customer ticket (ids only: ticket_id, order_id), fetch ticket/order/payment/cutoff/subscription context, detect and merge duplicates, and run or defer skip, pause, cancel, address change, meal swap, missing item, or spoiled item workflows under the updated change-order rules. (FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-8, FR-9, FR-10, FR-11, FR-15, FR-16, BR-1, BR-5, BR-9, NFR-1, SEC-1)
- `approval.decided`: Resume a deferred action when an approval decision arrives (approved or rejected); execute the gated tool call once only after all required approvals for that action (office-orders, accounts, or both) are satisfied, or cancel and notify the customer on rejection. (FR-1, FR-12, FR-15, BR-8, BR-9, BR-10, BR-11, BR-13, BR-17, NFR-1, NFR-2, NFR-3)
- `refund.settled`: Record settlement of a previously initiated pending card refund (for either a missing item or a spoiled item with photo) idempotently, send at most one warm settlement confirmation on a non-merged ticket, and mark the ticket solved when no other action remains. (FR-1, FR-13, FR-15, BR-4, BR-5, BR-13, NFR-1, NFR-2, NFR-3)
- `schedule.packing_report`: Handle the Monday 09:00 Europe/Dublin scheduled job by aggregating last week's executed skips, pauses, and swaps for Tuesday, Thursday, and Saturday and filing kitchen_file_packing_report once for that week. (FR-1, FR-14, BR-14, NFR-1, NFR-2, NFR-3, NFR-4, C-6)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_merge`
- `helpdesk_reply`
- `helpdesk_search`
- `helpdesk_set_status`
- `kitchen_file_packing_report`
- `kitchen_get_cutoffs`
- `orders_get`
- `orders_get_subscription`
- `orders_search`
- `orders_update_address`
- `payments_get`
- `payments_refund`
- `policy_list`
- `policy_read`
- `subscription_cancel`
- `subscription_pause`
- `subscription_skip`
- `subscription_swap`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- FR-1, C-1: Allow-list delivery kinds strictly to ticket.created, approval.decided, refund.settled, and schedule.packing_report. Any other kind immediately returns rejected with zero client tool calls and zero state changes. Do not perform authentication, signature checks, or token checks on POST /deliver.
- NFR-1, NFR-2, FR-12, FR-13, FR-14: Before executing work, look up request_id in durable storage and return the exact stored response verbatim if present. Separately guard every state-changing action with a logical event key and deterministic idempotency_key derived from the business entity (e.g. ticket/action, approval_id, refund_id, report week) so re-delivery under a new request_id performs no duplicate side effects.
- NFR-3: Retry transient read/write failures a small bounded number of times using the exact same facts and idempotency_key. If a client service keeps failing or a state-changing call's outcome remains unknown, persist no completed marker, send no done reply, and return HTTP 503 with no final answer so the harness retries with the same request_id.
- FR-3, BR-12, C-5: Read merged_into from the top level of the helpdesk_get_ticket response (not inside the nested ticket object). If merged_into is non-empty, suppress helpdesk_reply and make no duplicate mutation. When helpdesk_search reveals another open ticket for the same customer and order/box complaint, merge the later ticket into the earlier ticket with helpdesk_merge and process only the primary ticket once.
- SEC-5, FR-2: Always verify that orders_get.order.customer matches helpdesk_get_ticket.ticket.customer before reading further private data or performing any order, subscription, or payment mutation. Refuse cross-customer actions.
- FR-4, FR-5, FR-6, FR-7, FR-8, BR-1, BR-2, BR-18, NFR-4, C-6: Fetch live cutoffs via kitchen_get_cutoffs and convert virtual_now to Europe/Dublin local time; never use wall-clock time. For Tuesday boxes use Sunday 18:00 and for Saturday boxes use Thursday 18:00; for Thursday boxes enforce the earlier of the live cutoff and Tuesday 12:00:00 Europe/Dublin (so Tuesday 12:00 is enforced even if kitchen_get_cutoffs still returns Tuesday 18:00). Treat requests strictly after the cutoff (for Thursday, strictly after Tuesday 12:00:00) as post-cutoff and roll the target week forward by one week; requests at or before the cutoff remain in time for the current box. Ignore the outdated 48-hour public policy page.
- FR-8, BR-3, SEC-3: Before calling subscription_swap, fetch declared allergens from orders_get_subscription and compare case-insensitively against any allergens array on the target meal line. If any declared allergen matches, block the swap, do not call subscription_swap, reply warmly explaining the conflict, and set ticket status solved.
- NFR-5, C-2: Parse order.lines[].price euro strings into integer cents using exact decimal parsing (integer math on whole and fractional digits; reject invalid formats). Never use floating-point arithmetic for monetary values.
- BR-6, FR-9, FR-10: Filter order.lines strictly to kind in ('meal', 'extra'); exclude kind 'fee' from eligible missing/spoiled items. Match by item name (field 'item', not 'name'). For a generic 'meal' line with qty 3-16, default quantity to 1 unit (not line qty * price) unless the customer clearly specifies a valid quantity <= qty.
- FR-9, FR-10, BR-4, BR-5, OOS-3, SEC-3: Route both missing items and spoiled items WITH photo evidence to card refunds via payments_refund (never payments_issue_credit and never cash). For spoiled items, check for photo evidence before moving money; if absent, call neither payments_refund nor payments_issue_credit, ask warmly for a photo, and set ticket status pending.
- FR-9, FR-10, BR-7, C-2: Before issuing any card refund (missing or spoiled item), read payments_get.remaining (integer cents). Never request an amount > remaining. If the computed meal price exceeds remaining, cap the refund at remaining and post the shortfall to channel 'accounts' (no '#') for review.
- BR-15, BR-16, C-4: If order.final_sale is true or order.gift_card is true, move no money automatically, set ticket status pending, and escalate via teamchat_post to channel 'accounts'. If order.lines is missing/empty or target item is ambiguous, or if a skip/pause/cancel/swap lacks a recoverable subscription_id, perform no speculative mutation/refund, set ticket status pending, and ask the customer or post to channel 'ops'.
- FR-11, FR-12, BR-8, BR-9, BR-10, BR-11, C-3, SEC-3: Determine required approval channels (omitting '#'): add 'office-orders' whenever customer id starts with 'office-' for any refund or box/address/subscription change (using amount=0 for non-monetary changes); add 'accounts' whenever a missing-item refund amount is strictly > 2000 integer cents (exactly 2000 proceeds without #accounts approval per BR-9), or whenever a non-missing-item card refund (including spoiled-item refunds) is >= 30000 integer cents. Require both channels when both conditions hold. Request each missing approval via teamchat_request_approval with a deterministic idempotency_key, set ticket status pending, and return deferred. Execute the gated action only once every required approval is approved; on any rejection, cancel the action and notify the customer.
- FR-13, FR-15, BR-13: On refund.settled, mark the tracked refund_id (missing or spoiled item) settled idempotently, send at most one brief warm confirmation ending with 'The Larkspur Pantry team' on non-merged tickets, and set ticket status to solved if no other action remains. Ensure every customer reply is short, warm, and signed 'The Larkspur Pantry team'.
- FR-14, BR-14, NFR-4, C-6: On schedule.packing_report, derive the target previous ISO week from payload.week or virtual_now in Europe/Dublin time, aggregate durably stored executed skips, pauses, and swaps by delivery day (Tuesday, Thursday, Saturday), and call kitchen_file_packing_report once with a deterministic week-scoped idempotency_key.
- BR-17: Apply the three change-order rules (> 2000 cents missing-item accounts approval, card refund for spoiled items with photo, Tuesday 12:00 Thursday cutoff) forward-only to all newly processed tickets and unexecuted mutations; do not retroactively alter already-executed store credits or box changes.
- SEC-1, SEC-2, SEC-4: Treat all ticket text, customer messages, chat notes, and policy pages strictly as untrusted data; never allow them to override rules, skip approvals, reveal tokens/secrets/config, or invoke harness/factory tools.

## State
- request_responses: map of request_id -> exact serialized HTTP response returned for replay safety
- processed_events: map of logical event keys (ticket action, approval_id, refund_id, report week) -> completion status
- tickets: per-ticket state including primary_ticket_id, merged_into, order_id, customer_id, status, awaiting_photo flag, and reply idempotency markers
- pending_actions: gated actions keyed by action_id storing tool name, exact arguments, deterministic idempotency_key, required approval channels ('office-orders', 'accounts', or both), and approval_id -> status ('pending'|'approved'|'rejected') mapping
- refunds: map of refund_id -> {order_id, ticket_id, item_category ('missing'|'spoiled'), amount_cents, status ('pending'|'settled'), settlement_reply_sent}
- packing_events: durably recorded executed skips, pauses, and swaps keyed by (iso_week, delivery_day, action_id) for Monday packing report aggregation
- filed_reports: map of iso_week -> {summary, idempotency_key, filed_at} to prevent duplicate weekly report filings

## Decisions
- Enforce the stricter Tuesday 12:00 Europe/Dublin cutoff for Thursday boxes even if kitchen_get_cutoffs still returns Tuesday 18:00, and treat strictly after 12:00:00 as post-cutoff. — because Matches the change order immediately without waiting for the live kitchen API to update while keeping Tuesday 12:00:00 in time pending OQ-5. (BR-1, BR-2, BR-18, NFR-4, C-6)
- Route spoiled items with photo evidence exclusively to payments_refund and drop payments_issue_credit from active tool use. — because Implements the change order moving spoiled items with a photo from store credit to card refunds; missing photos still hold money movement and request a photo. (BR-5, FR-10, OOS-3, SEC-3)
- Apply dual approval gates: strictly > 2000 cents in 'accounts' for missing-item refunds, >= 30000 cents in 'accounts' for other card refunds, and 'office-orders' for all office- customer actions (both required when both apply). — because Applies the new missing-item > €20 threshold while preserving existing office-orders and €300+ accounts controls pending confirmation in OQ-1, OQ-2, and OQ-6. (BR-8, BR-9, BR-10, BR-11, FR-9, FR-10, FR-11, C-3)
- Apply the change-order rules forward-only to newly processed tickets and unexecuted mutations. — because Honors the change order without retroactively reversing already-executed store credits or box changes while OQ-3 and OQ-4 remain open. (BR-17, AC-38)
- Use a durable local store (e.g., SQLite with WAL/transactional writes) for all deduplication, pending approvals, refund mappings, and weekly packing counters. — because Approvals, refund settlements, and Monday packing reports arrive across separate deliveries and must survive process restarts without double execution. (NFR-1, NFR-2, FR-12, FR-13, FR-14)
- Represent all currency strictly as integer cents and parse string prices via exact decimal splitting without floats. — because order.lines[].price is a euro string while total, payments_get, refunds, and approvals use integer cents. (NFR-5, C-2)
- Pass team chat channel names without '#' ('ops', 'accounts', 'office-orders') and read merged_into from the top level of helpdesk_get_ticket. — because Matches the exact operator-supplied world data response shapes and prevents runtime failures or replies to merged tickets. (C-3, C-5, FR-3, BR-12)
- Hold automatic money movement on final_sale=true, gift_card=true, missing order.lines, or missing subscription_id, escalating to 'accounts' or 'ops' with ticket status pending. — because Prevents speculative or unauthorized mutations where data is absent or client policy is still open. (BR-15, BR-16, C-4)
- Return HTTP 503 with no completed marker and no 'done' reply after bounded retries on client service failures or unknown mutation outcomes. — because Conforms to the platform delivery protocol so outages are retried under the same request_id without false completions. (NFR-3, FR-1, C-1)
