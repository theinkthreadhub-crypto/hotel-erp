# Restaurant workflow parity — experiment handoff

Reference: https://github.com/elitale/restro (README, package.json, source tree and AGPL-3.0 license inspected on 2026-12-03). No upstream code or assets are included. This is an independent feature experiment, not a release or a complete integration.

## Scope and priorities

| Workflow | Isolated prototype | Production acceptance |
|---|---|---|
| POS menu, search, categories, variants and modifiers | Sample cart and price variants | Existing catalog IDs, flexible modifier groups, discounts and manager approvals, GST and existing billing API |
| Kitchen display and order board | Queued → Preparing → Ready → Served | Per-line status, delta KOT, device updates, English alerts, printer routing, idempotency |
| Table occupancy and settlement | Table cards and exact multi-tender batch settlement | Existing running bills and split payments, concurrency and cancellation audit |
| Guest self-ordering | Local guest-menu simulation | Real per-table QR, signed table token, required guest name and phone, configurable availability, order confirmation and status, rate limiting |
| Menu and inventory | Add item, availability, one-ingredient recipe, stock receive/waste | Multiple recipes and units, existing stock transaction semantics, bulk counts, audit, reversals, expiry |
| Dashboard | Demo sales, settlement count, payment mix and occupancy | Existing authoritative reports, day/month trends, AOV, reconciliation |
| Staff | Local sample directory and role labels | Actual existing authentication, role guards, tenant isolation and access logs |
| Billing and print | Pre-tax sample subtotal only | Existing GST, invoices, round-off, refunds, thermal printing, reporting and backups |
| Restaurant profile, platform administration | Not implemented | Preserve existing super admin, owner login and subscription contracts |

## Guardrails
- Keep approved HoReCa One 0.8 UI and English copy; this lab is not a replacement design.
- Keep offline Windows counter, LAN, SQLite, cloud sync, activation and print contracts; do not migrate to Restro's Next.js/PostgreSQL stack merely for feature parity.
- Do not introduce AGPL code or assets into proprietary application without explicit licensing review. Review each third-party dependency separately.
- Prototype is in-memory sample data only; do not use it with customers or real transactions.
- No modifications to main, production deployments or existing data.

## Verification performed
Fetched committed index.html and ran its JavaScript with DOM stubs: 9 assertions passed — cart subtotal, ticket and recipe debit, blocked invalid transition, valid status progression, rejected underpayment, split settlement, blocked duplicate settlement, blocked unavailable item, blocked insufficient stock. No browser test, production adapter test, network test, or release sign-off performed. Tests were executed in an isolated evaluator, not added to CI.

## Next release gates
1. Compare each workflow against current production implementation before adding anything redundant.
2. Implement missing features behind the existing service/API boundary on an experiment branch.
3. Test billing, GST, stock reversal, printer/KOT, concurrent orders, offline recovery, authorization and cloud isolation.
4. Browser review with the approved 0.8 design, then owner approval before merging or deploying.
