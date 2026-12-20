# #5 Refund spoiled items with photo to card and gate missing-item refunds > €20.00

- State: closed (by the commit with the trailer "Issue: #5" that changes this line)
- Order: larkspur-change-1
- Run: 01a29098-5e8e-7153-8f0b-e0e1f83da4ff
- Remote: https://github.com/DanielBasaznew/prd_247ebcc05fbfa7ba0092/issues/5
- Requirements: FR-9, FR-10, FR-11, FR-12, FR-13, FR-15, NFR-1, NFR-2, NFR-5, BR-4, BR-5, BR-6, BR-7, BR-8, BR-9, BR-10, BR-11, BR-13, BR-15, BR-16, BR-17, C-2, C-3, OOS-3, SEC-3
- Acceptance criteria: AC-15, AC-16, AC-17, AC-18, AC-19, AC-20, AC-21, AC-22, AC-23, AC-24, AC-25, AC-26, AC-27, AC-34, AC-36, AC-38, AC-40, AC-42
- Opened: 2026-12-20T00:17:47.676Z

Update the existing complaint, approval, and refund-settlement workflows (WF-3, WF-4, WF-5) to implement the two payment change-order rules forward-only:

1. **Spoiled items with photo evidence (`BR-5`, `FR-10`, `OOS-3`)**: Route spoiled items WITH photo evidence exclusively to `payments_refund` (remove `payments_issue_credit` from active spoiled-item handling; never cash) using exact integer-cent unit price parsed from `order.lines[].price` (excluding `kind='fee'`, defaulting generic `'meal'` lines to 1 unit). Without photo evidence, call neither `payments_refund` nor `payments_issue_credit`, ask warmly for a photo, and set ticket status `pending`.
2. **Missing-item approval threshold (`BR-9`, `FR-9`, `FR-11`)**: Lower the `#accounts` approval threshold for missing-item card refunds to strictly over €20.00 (`> 2000` integer cents). Exactly `2000` cents proceeds directly (unless `office-` customer); `2001` cents or higher calls `teamchat_request_approval` on channel `accounts` (no `#`), sets ticket status `pending`, and returns `deferred` with no money moved yet.
3. **Non-missing-item threshold & remaining-balance cap (`BR-7`, `BR-10`)**: Retain the `>= 30000` integer cents `accounts` approval threshold for non-missing-item card refunds (including spoiled-item card refunds). Cap all card refunds at `payments_get.remaining` and post any shortfall to channel `accounts` (no `#`). Keep `final_sale=true`, `gift_card=true`, and missing `order.lines` held/escalated.
4. **Dual approval gates (`BR-8`, `BR-11`, `FR-12`)**: For `office-` customers whose refund also triggers an `accounts` threshold (missing-item `> 2000` cents or other card refund `>= 30000` cents), request approval in both `office-orders` and `accounts` (no `#`), persist the pending action durably, execute `payments_refund` once with its deterministic `idempotency_key` only after all required approvals are approved, and cancel with a polite signed reply if any approval is rejected.
5. **Settlement tracking (`FR-13`)**: Record both missing-item and spoiled-item card refunds in the durable `refunds` store (with `item_category` `'missing'|'spoiled'`) so `refund.settled` updates status idempotently, sends at most one warm reply signed `'The Larkspur Pantry team'` on non-merged tickets, and sets status `solved` when no other action remains.
6. **Forward-only rule (`BR-17`)**: Apply these changes to newly processed tickets and unexecuted mutations without altering already-executed pre-change store credits.
7. Add/update unit and integration tests covering `2000` vs `2001`/`2500` missing-item thresholds, spoiled-item card refund with photo vs hold without photo, spoiled-item `>= 30000` approval, dual `office-orders` + `accounts` approval/rejection, `refund.settled` deduplication for spoiled and missing items, remaining-balance cap, exact cent parsing, prompt-injection/authorization refusals, and forward-only pre-change credit preservation.
