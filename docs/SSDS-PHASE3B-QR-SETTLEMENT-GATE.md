# Phase 3B — QR-to-invoice settlement implementation gate

Status: audited, implementation and tests pending. Do not deploy or merge this branch.

## Verified source findings
- `cloud/src/worker.js`: guest_session and guest_session_order establish private ownership; guest status exposes closed, and new orders are blocked for a closed session. No durable invoice association is implemented yet.
- Cloud POST /api/bill/settle (around lines 3976–4031): deduplicates bills, records paymentStatus='recorded', marks UPI unverified, and clears the table's running cart. It does not close guest sessions.
- Cloud inbound sync bill upserts (around lines 2120–2167): persist the bill and item/payment raw JSON. This is a separate path from direct cloud settlement and must be included.
- `app_main.py`: legacy settle_bill (around line 685) and SQLite native settle_bill (around line 2388) both clear the running cart. The native method uses apply_ops for atomic bill, inventory, sequence, cart deletion and outbox changes.
- `setu_sqlite.py` _apply_qr_status (around line 2601): accepted QR cart lines already carry src='qr' and qr_order_id, and table order has qr order IDs. This is a useful provenance source but does not prove that every line was included in a final bill.
- Existing Phase 3B CI explicitly requires app_main.py, hotel_erp.html, setu_sqlite.py and setu_security.py to remain identical to the Phase 3A base. Native settlement integration therefore needs a separate controlled stage and revised regression gates rather than weakening the current guard silently.

## Proposed implementation contract (not yet implemented)
1. Preserve stable QR order and line provenance through cart edits, splits, bill creation and native outbox. Do not associate all table orders merely because a bill clears the table. Validate the authoritative cart revision and actual billed quantities; do not trust arbitrary browser-provided QR IDs.
2. Persist an immutable association of hotel-scoped QR order IDs and final bill ID with quantities as needed for partial settlement. Use durable uniqueness and transactional writes, including idempotent retries; reject conflicting associations instead of reassigning an order. Legacy bills without provenance remain unchanged.
3. Apply the same eligibility and closure logic for direct cloud settlement, native sync and supported legacy snapshot paths, or explicitly disable unsupported auto-closure paths. Use the existing durable settlement/outbox mechanisms. No closure from a guest request, table vacancy, KOT completion, timestamp, name or phone.
4. Recheck session/order state in the authoritative transaction. A guest session with a pending or unbilled accepted order must not close; a simultaneous new order must either be accepted before settlement and remain outstanding, or be rejected after closure. A different guest session at the same table must never be closed by the first guest's bill.
5. Separate invoice finalization from money collection. Proposed conservative rule: credit, unpaid or partial payment must not be labelled paid or trigger payment-linked closure; UPI recorded by an operator is not bank verification. Explicitly define accepted manual-payment and credit policies before activation. Preserve history; never automatically reopen a session on a later cancellation or refund without an explicit policy and audit.
6. Retain idempotency, tenant isolation, bill numbering, GST, stock movements, KOTs, permissions and existing API response contracts. No guest secrets or phone numbers in bill or sync payloads. Add feature gating and fail-closed behavior for ambiguous links. No migration should change historical financial records.

## Acceptance matrix (all pending)
| ID | Scenario | Required outcome |
|---|---|---|
| QR-PAY-01 | One guest, one fully paid eligible bill | Exact linked order(s) settled; session closes once |
| QR-PAY-02 | Two independent guests at same table | Only fully settled session closes |
| QR-PAY-03 | Guest adds another order before finalization | Outstanding order prevents closure |
| QR-PAY-04 | Simultaneous order submission and settlement | No lost order or false closure |
| QR-PAY-05 | Same settlement/outbox message retried | Same bill and association; no duplicate closure |
| QR-PAY-06 | Partial item or split invoice | Unbilled quantities prevent closure |
| QR-PAY-07 | Credit, unpaid, partial payment, invalid split | No false paid status or premature closure |
| QR-PAY-08 | Wrong order ID, tenant or session | No foreign association or data leak |
| QR-PAY-09 | Native counter offline then reconnects | Durable association syncs exactly once; no premature cloud closure |
| QR-PAY-10 | Crash between commit and response | Replay resolves to the same bill and closure |
| QR-PAY-11 | Cancelled/reversed bill | Audit retained; no unapproved automatic reopen |
| QR-PAY-12 | Existing non-QR billing / stock / KOT / GST | Existing behavior remains unchanged |
| QR-PAY-13 | Older client or bill without provenance | No inferred closure; explicit compatibility behavior |
| QR-PAY-14 | Guest history after closure and QR OFF | Private history accessible; new order blocked |

Next coding step: trace the cart-to-bill UI builder and partial settlement support, then implement authoritative provenance in a dedicated integration stage with synthetic data and regression tests. Do not mark any acceptance case PASS without an executed retest tied to the commit.
