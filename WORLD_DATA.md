Client: Larkspur Pantry

# World data reference: response shapes of the client's services

Operator-supplied, copied from the platform's published factory guide for this client ("Your code must read these
exact shapes"). It describes DATA SHAPES only: field names, nesting and value types. It states no business rule; the
rules come from the client's people and documents.

The world wraps every answer in an envelope; the harness gateway unwraps it, so a product's `callTool` result (and an
examiner fixture's `result`) is the `response` object below.
Envelope: {"ok":true,"data":{"status":"ok","replayed":false,"response":{...},"tool":"orders_get"},"error":null,"grade":null}

```json tool=orders_get
{"order":{"id":"LKO-1","customer":"cust-lko-1","total":5900,"delivered_at":"2026-03-06T17:00","tz":"Europe/Dublin","final_sale":false,"gift_card":false,"address":"...","lines":[{"item":"chicken tagine","kind":"meal","price":"12.50","qty":1},{"item":"meal","kind":"meal","price":"12.50","qty":3},{"item":"delivery and packing","kind":"fee","price":"9.00","qty":1},{"item":"satay noodles","kind":"meal","price":"11.00","qty":1,"allergens":["nuts"]}]}}
```
- The meal's name is under `item`, not `name`. `price` is a string in euros, per unit; `total` is integer cents.
- `kind` is `meal`, `extra` or `fee`. A fee line is never an item a customer can be missing.
- There is often a generic line called just `"meal"` with a quantity of 3-16. "A meal was missing" means one unit of
  it, not the whole line.
- Some lines carry `"allergens":["nuts"]` (the last line above is such a line; the field is absent on others).
- Orders have no subscription id. Some orders have no `lines` at all.
- A customer id starting with `office-` is an office customer.

```json tool=helpdesk_get_ticket
{"merged_into":"","replies":0,"text":"...","ticket":{"id":"LK-1","customer":"cust-lko-1","order_id":"LKO-1","channel":"email","kind":"message","text":"...","status":"open"},"ticket_id":"LK-1"}
```
- `merged_into` sits at the top level, beside the nested `ticket`, not inside it ("" when not merged).

```json tool=payments_get
{"credited":0,"order_id":"LKO-1","paid":5900,"refunded":0,"remaining":5900}
```
- All amounts in integer cents. Some orders are already partly refunded: `remaining` is what can still be refunded.

```json tool=kitchen_get_cutoffs
{"cutoffs":{"tue":"sun 18:00","thu":"tue 18:00","sat":"thu 18:00"},"tz":"Europe/Dublin"}
```

```json tool=payments_refund
{"ok":true,"refund_id":"rf_1","status":"pending"}
```
- `payments_refund` and `payments_issue_credit` take `amount` in integer cents.
- `teamchat_post` and `teamchat_request_approval` take channel names without `#`: `ops`, `accounts`, `office-orders`.
