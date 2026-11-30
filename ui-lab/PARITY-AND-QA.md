# HoReCa One UI Lab — parity and release gates

Baseline: original main a1a20c09cb50747255cbafb250bba72f9c13aa9d.
Lab V0.3: 39 MENU entries and 46 AN_REPORTS definitions inventoried directly from hotel_erp.html. These counts are navigation/report definitions, not verified complete modules. Some original reports are estimates or pending. Preserve every existing route, business rule, keyboard shortcut, export and role permission during integration.

## Owner-approved direction
- Single approved design. Experimental branch only; explicit approval required before merging.
- Business entitlements: Hotel only, Restaurant only, Café only, combined. Combinations/add-ons and pricing require owner approval. Current UI Lab demonstrates three single-workspace plans, all-three and expired access; not commercial plan configuration.
- Do not confuse business entitlement, Basic/Premium/Diamond tier, tenant identity and staff role. Actual authorization must be enforced server-side on each read/write, export, sync, device login and integration. Derive tenant from verified session and validate resource ownership; never trust a client-supplied tenant or plan. Preserve signed offline entitlements with explicit expiry/grace policy.
- Separate staging data, credentials, worker and integration stubs from production; do not use the current production endpoints or tenant data.

## Original evidence (retained, not newly revalidated)
- docs/MASTER_CHECKLIST.md, docs/BUG_REGISTRY.md, docs/CHANGE_LEDGER.md
- qa_reports/TENANT_ISOLATION_TEST.md, qa_reports/BILLING_RECONCILIATION.md, qa_reports/QA_TEST_CASES.csv
- REPORTS-CHECKLIST.md, tests/run_accounting_p0_suite.cjs, tests/commercial_finance_e2e.py, tests/commercial_security_e2e.py, tests/phase35e_credit_note_e2e.py
- Existing master checklist dated 2026-11-10 recorded 54/56 milestones and four blocked release gates. Do not mark them passed without current evidence.

## V0.3 implementation and verification
- Isolated in-memory demo accounts, allowed workspace controls and expired plan navigation lock.
- Original feature catalogue and report directory with explicitly pending integration status.
- Five demo report computations (daily sales, payment methods, bill register, item and category sales) from a per-account, per-workspace integer-paise ledger. Credit is separated from collections; unpaid KOT excluded. Hotel occupancy is a separate demo. GST, split payments, discounts, refunds, date-range reporting and production accounting are not integrated.
- 23/23 simulated DOM JavaScript checks passed, including source inventory counts, subscription navigation/action guards, tenant demo separation, hotel booking, repeated payment, KOT exclusion, credit reconciliation, report views, combined workspace report scope, reset isolation. Not a real browser or server security audit.

## V0.5 — all original modules in the Lab design (2026-11-30)
- Owner direction: bring every original feature into the approved Lab UI on this branch only; merge to main only after final owner approval and passing tests.
- `ui-lab/lab-skin.css` is injected into the isolated review build (`original.html`). It restyles all 39 original modules (sidebar, top bar, cards, buttons, forms, tables, modals) to the Lab tokens (charcoal #20262e, burnt orange #ad4712, Segoe UI, 5px radius). A palette swap is applied only inside `<style>` blocks of the review copy. `hotel_erp.html`, business logic, routes, calculations and storage code are unchanged.
- Phone (≤760px): sidebar becomes a ☰ drawer; top bar trimmed.
- Lab Module catalogue links every module to the real screen (`original.html#<route>`), opened after demo sign-in.
- Verification: all 39 MENU routes render without the error screen or JavaScript errors in the isolated review; Playwright checks for skin, phone drawer, deep link and catalogue links added to `test_original_review.py`.
- Simple mode (owner request): full ERP top bar keeps only menu, hotel name, Back, user and Staff Logout (screen-name pill, WhatsApp icon, licence chip, sync pill, Install PC App, clock, ERP badge and footer hidden; all still reachable from Settings/modules). Dashboard quick actions use one neutral style. Lab home: repeated demo banner and internal "QA & accuracy" page removed (QA evidence stays in this document).
- Table Plan (owner request): separate Lab-style screen (`ui-lab/lab-tables.js`, menu entry above Billing Desk, route `tables`) with table tiles (Available / Running / QR order), running total and selected-table items. Choosing a table opens the original Billing Desk through `switchTable()`; the horizontal table strip is hidden there and a "Table Plan" button returns. After a dine-in bill is settled, "New Bill / Select Table" returns to the Table Plan. KOT, running orders, GST and settlement still use the original functions; nothing in `D` is written by the Lab code. Playwright covers table → KOT → running tile → settle → table free.
- Declutter round 2 (owner-approved items only): sidebar brand is plain "HoReCa One" text (logo kept in the top bar); sidebar groups start collapsed except the open screen's group. Billing Desk and Dashboard left unchanged by owner choice. Fixed: on phone, opening a sidebar group no longer closes the drawer.
- Not yet done: design is a visual layer over original markup, so some inner screen elements keep original layout; Hotel PMS gaps and backend gates above still apply.

## Integration order and release gates
1. Establish isolated backend with synthetic hotels and genuine test authentication, signed subscription entitlements and per-tenant access; negative direct API, role, expiry, restore and concurrent tenant tests.
2. Bind approved UI to original billing, KOT, inventory, accounts and report engines without replacing verified calculation code. Verify integer paise, GST, discounts, split/credit payments, cancellation, credit notes, supplier balances, stock movements and report/export reconciliation.
3. Integrate all remaining original routes, masters, settings, QR, WhatsApp, staff, offline/LAN, backup/restore and sync. No real external sends or charges in staging.
4. Audit hotel PMS gaps (actual date-based room inventory, rate plans, reservation overlap, check-in/out, folio ledger, room service and night audit). Implement missing functions as separate additions with dedicated tests.
5. Test UI at phone and desktop dimensions; run original regression suites and new integration tests; verify simultaneous users, retry/idempotency, outage recovery and cross-tenant data isolation. Physical device/printing and production release gates require separate evidence.
6. Owner review and explicit merge approval only after documented QA. No production deployment from Lab.

Stable review URL: https://horeca-one-ui-lab-inkthread.vercel.app
