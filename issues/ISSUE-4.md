# #4 Enforce Tuesday 12:00 Europe/Dublin cutoff for Thursday boxes

- State: closed (by the commit with the trailer "Issue: #4" that changes this line)
- Order: larkspur-change-1
- Run: 01a29098-5e8e-7153-8f0b-e0e1f83da4ff
- Remote: https://github.com/DanielBasaznew/prd_247ebcc05fbfa7ba0092/issues/4
- Requirements: FR-4, FR-5, FR-6, FR-7, FR-8, NFR-4, BR-1, BR-2, BR-17, BR-18, C-6
- Acceptance criteria: AC-6, AC-7, AC-8, AC-9, AC-10, AC-11, AC-12, AC-13, AC-14, AC-37
- Opened: 2026-12-20T00:17:47.676Z

Update the existing packing-cutoff logic used by skip, pause, cancel, address change, and meal swap workflows (WF-2) to implement the change order forward-only:

1. Continue calling `kitchen_get_cutoffs` live and evaluating `virtual_now` in `Europe/Dublin` time (never wall-clock time).
2. For Thursday delivery boxes, compute the effective cutoff as the earlier of the live cutoff returned by `kitchen_get_cutoffs` and Tuesday `12:00:00` `Europe/Dublin` so Tuesday `12:00` is enforced even when the live API still returns Tuesday `18:00`.
3. Enforce the strictly-after boundary (`BR-18`): Thursday requests arriving at or before Tuesday `12:00:00` `Europe/Dublin` apply to this Thursday's box; requests strictly after Tuesday `12:00:00` roll to the following week and inform the customer.
4. Preserve existing Tuesday (`sun 18:00`) and Saturday (`thu 18:00`) cutoffs and ignore the outdated 48-hour public policy page (`BR-2`).
5. Apply the new cutoff forward-only (`BR-17`) to newly processed tickets and unexecuted box/address/subscription changes without altering already-executed changes.
6. Add/update unit and integration tests covering Tuesday `12:00:00` (in time) and Tuesday `12:01` (post-cutoff, even with stale live `18:00` cutoff) for skips and address changes, plus regression tests for Tuesday/Saturday cutoffs, pauses, cancels, swaps, allergen checks, and missing `subscription_id`.
