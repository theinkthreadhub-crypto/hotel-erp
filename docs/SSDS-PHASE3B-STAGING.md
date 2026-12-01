# Phase 3B — private QR sessions (staging only)

Base: f77ba49b8c4179359afd74b738d09c8af2f506a5. Recovery snapshot: backup/main-before-ui-migration-2026-11-30.

## Implemented and verified
- Cloud Durable Object creates separate session and order-link tables; browser uses a random 256-bit session secret, stored as a SHA-256 hash server-side.
- Required name and Indian 10-digit mobile format; no OTP verification.
- Guest status is scoped to order IDs linked to that private session, not every guest at the same table.
- Identical retries reuse the original order; another session or changed payload cannot reuse its order ID.
- Global or per-table OFF prevents new orders without hiding a valid session's history.
- Guest menu uses SSDS colors, required details form, private history, running item subtotal and estimated 20-minute countdown after acceptance.
- Cloud orders still emit original qr_order inbound events; existing counter, billing, KOT and SQLite files unchanged.
- CI 46571299899: cloud inbound/private session regression, native QR and table display suites, guest JS syntax passed. No physical phone test or live deployment.

## Release blockers — do not merge or deploy
1. Persist exact QR order-to-final-bill associations across original cloud and native counter paths; close the correct guest visit only on durable settlement, with explicit credit/unpaid behavior. Never infer settlement just from table vacancy or timestamp. Resolve pending-order/settlement race.
2. Local fallback guest_local_post currently writes directly into running cart; needs authorized, durable, idempotent staging or an explicitly supported cloud-only mode. The new cloud menu rejects a server without private-session capability. Do not silently enable legacy public ordering.
3. Mobile browser interaction tests, countdown against real KOT transitions, phone and QR scanning, refresh/retry, guest privacy across successive visits on shared devices.
4. Connect customer phone to appropriate authenticated staff workflow; avoid placing personal data in logs or unrelated sync events. Define retention and session cleanup. One table can currently have multiple isolated sessions; coordinate staff table occupancy before enabling automatic close.
5. Test existing guest clients and rollout compatibility; private status now uses POST and older guest pages require upgrade. Deploy the cloud server and client as a coordinated release only after full gate passes.
6. Validate global/table QR settings with native counter, stale data, outages, accepted order recovery and multi-device concurrency. ETA is fixed estimated 20 minutes, not measured delivery time; configurable ETA remains pending.

No main merge, no live data, no production deploy.
