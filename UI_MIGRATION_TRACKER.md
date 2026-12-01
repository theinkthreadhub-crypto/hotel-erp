# HoReCa One — UI Migration Tracker and AI Handover

Last verified: 2026-12-01 (IST)
Owner priority: finish the approved UI on the original ERP, preserve working functionality, and prepare for sale. No unnecessary new phases or backend rewrites.

## START HERE — mandatory for every AI developer

1. Read this tracker, AGENTS.md, ui-lab/DEVELOPMENT.md and ui-lab/PARITY-AND-QA.md before coding. Check the current branch heads and CI evidence. The tracker is the single UI migration checklist; do not recreate completed work.
2. Start runtime integration from current main (verified baseline f77ba49b8c4179359afd74b738d09c8af2f506a5 or newer verified successor), not from the standalone V0.8 demo or held QR branches.
3. Use a non-deploying integration branch. Inspect workflow triggers first. Preserve the recovery branch, production data and existing API contracts. Merge, publish and deploy only with explicit owner approval and current regression evidence.
4. Work on the next unchecked item. Fix backend code only for an evidenced defect that blocks the approved UI or release; record its reproduction, scope and regression test. Do not add unrelated functionality.
5. After EVERY development batch, update this exact tracker on experiment/horeca-one-ui-lab. Record changed files, branch, commit, test evidence, blockers, completed/remaining counts, and next action. Preserve historical evidence. Do not mark work done just because code was written.
6. Report the same counts to the owner with verified test/preview links. If no integrated preview exists, say so. Never claim a release is safe based on isolated or stale tests.

Canonical tracker:
https://github.com/theinkthreadhub-crypto/hotel-erp/blob/experiment/horeca-one-ui-lab/UI_MIGRATION_TRACKER.md

## Live status — refresh this page after each development update

**Last verified: 1 December 2026, following native export CI 46592555660.**
**Development:** 6/12 checklist groups formally closed; remaining 6 contain verified work and open acceptance gates. 50% is checklist closure, not an estimate of coding progress.

| Area | Verified now | Outstanding |
|---|---|---|
| Original UI migration | Six original work groups complete | No repetition needed |
| UI-07 screens/reports | 39/39 screens, 46/46 reports, 92 export payloads, 3 sample PDFs, 9 table selectors, synthetic role gates; real native file delivery passed | Remaining individual action/role and PDF visual/browser/Android delivery verification |
| UI-08 responsive | 40 views at 390/768/1440px; no horizontal overflow; login markup and mobile drawer passed | Remaining dialog/vertical visual and device acceptance |
| UI-09 Super Admin | SSDS web design and mocked login/search/navigation at 3 sizes passed | Actual Android/cloud device integration; no new production APK |
| UI-10 regression | All four integrated CI jobs passed, including short outage stress, Windows smoke, accounting, recovery and real local cloud/SQLite loopback | Final hardware/physical printer and long-duration test/acceptance |
| UI-11 browser review | Isolated Vercel deployment READY: https://horeca-one-ssds-review.vercel.app | Hosted end-to-end user verification and real backend acceptance pending |
| UI-12 packaging | Original Windows installer built successfully | Clean install/reinstall/uninstall CI running; version-upgrade/device/production release approval outstanding |

### Owner typography and billing-card correction — 1 December 2026
- Owner's new screenshots show cramped/faint navigation labels and excessive product-card height, with prices pushed out of view. Root cause: existing grid minimum height and default stretch alignment combined with auto-height cards. This escaped the previous horizontal-overflow checks.
- Corrected SSDS_REFERENCE stylesheet at 67abf59f68247a50be58b093b664ba6740728139 (blob f8b7c659e00c5d6b5a15004221cd8aebbeb76c47): expanded navigation labels 14px, clear 11px group headings, stronger active state, 18px icons, 23px text branding, compact rail typography, top-bar text; product grid aligns content at start with max-content rows, text-only item cards fixed to 112px with price footer within card, muted category label and burnt-orange price. Existing actual photo cards and business actions retained.
- Offline cache v103 at e9094406; adjusted exact-source guard 16e3c513; added card bounding-box, visible price, expanded/compact label size assertions at 0192ef0d. Latest browser CI https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46595873453 in progress. New geometry/visual acceptance is not yet certified. Previous run 46595187907 passed for older source only.
- Preview branch synced to 08ba8e1edaf131aa757b008777a4a790772f1c83; Vercel deployment rejected HTTP 402 api-deployments-free-per-day (100/day; retry-after 86400). Existing stable URL still serves previous READY deployment dpl_F1nyxTLct14UCu2BFQVRVMTDsgwg; refreshing will NOT load these latest corrections. No paid plan changes or alternate-account quota bypass. Redeploy when Vercel permits; verify visual result before release. Main and production data untouched.
- Checklist 6/12 formally closed. UI-08 visual acceptance open; other outstanding release gates unchanged.

### Owner visual correction — 1 December 2026
The owner rejected the installed UI appearance shown in screenshots: old gradient login, broken logos, clipped sidebar labels, excess top-bar chrome, oversized generic menu placeholders, blue POS accents and redundant table strip. Approved Lab V0.5 skin and V0.8 compact presentation are the reference, not a palette-only approximation.

- Corrected original ERP HTML on integration/ssds-ui-verification, commit 2d4ff06318b8133a14054577a294ef407c44f6ad, blob 807195469a5813d0dd148175772634bf4fe0011d. Transferred Lab skin, flat login shell with actual existing Gate 1/Gate 2 controls, simple header, collapsed inactive sidebar groups, wrapped full labels, compact text-first menu cards, accent consistency, hidden redundant table strip. Existing original tools and table selectors remain accessible via More tools and Quick tables; actual photo cards remain available. No original payment or authentication logic changed.
- Windows broken-logo root cause: four branded PNG files absent from native static-file allowlist and packaging. Added exact four asset paths only in app_main.py at 468deb7014620212734da256d7686d6bed84a23a; bumped cache to v102; updated QA and existing release/local packaging paths, Inno Setup, spec, batch build/install. Exact restoration guard passed.
- Combined browser CI 46595041207 SUCCESS: 39 screens, 46 reports, original billing, export/role checks; 40 views at each of 390/768/1440px, zero document/main horizontal overflow and no horizontally offscreen login controls; More tools/Quick tables and compact placeholder checks passed. Native CI 46595087336 SUCCESS including all four branded PNG HTTP responses matching source bytes. This is source/runtime verification, not visual approval on the owner's Windows device.
- Same isolated preview URL updated: https://horeca-one-ssds-review.vercel.app, deployment dpl_F1nyxTLct14UCu2BFQVRVMTDsgwg READY, preview commit 26ae5a205f31fa8fcb9a81749a804773c7384137, exact ERP HTML blob matches integration. Demo credentials unchanged. Hosted fixture sign-in is synthetic and differs from real two-gate login. Existing installed software will not change merely by refreshing this website.
- New installer lifecycle CI 46594909804 running at last check; integrated CI 46595059882 running. Do not publish or install on a working billing counter until owner approval and release checks. Main unchanged. Checklist still 6/12 closed; owner visual acceptance required for UI-08. No new project phase.
- Latest integration head f9e49ed4fe478b2b2b7976da9284e70510c76785 (additional packaging consistency fixes). Latest CI 46595187907 pending at last check.

### Latest automated test status (live GitHub Actions)

- [All recent test/build runs — refresh for current status](https://github.com/theinkthreadhub-crypto/hotel-erp/actions?query=branch%3Aintegration%2Fssds-ui-verification)
- [Latest UI, report and native export verification — passed](https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46592555660)
- [Integrated regression — passed](https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46591612601)
- [Installer lifecycle — running at last check](https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46592346398)
- [Windows QA installer — built](https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46591740271/artifacts/15459438036) — spare PC/VM only.
- [Isolated browser review ZIP](https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46592405739/artifacts/15459692133) — local review only.

This page is the permanent manually updated tracker. GitHub Actions shows automatic CI status; refresh the tracker after commits, and refresh Actions for live test status between development updates. No public preview, continuous background AI development or production deployment is implied. All links require appropriate repository access.

## Approved design — Setu SaaS Design System (SSDS)

Authoritative references on experiment/horeca-one-ui-lab:
- ui-lab/index.html — approved review interface.
- ui-lab/lab-skin.css — visual tokens and skin over the original ERP.
- ui-lab/lab-tables.js — Table Plan reference.
- ui-lab/mobile-admin/index.html, MainActivity.java, screens.py — mobile Super Admin prototype.
- ui-lab/PARITY-AND-QA.md — decisions and parity evidence.
- ui-lab/v08/ — isolated standalone prototype; NOT a replacement for the original ERP.

Visual direction: compact enterprise POS/SaaS; charcoal sidebar, white bordered panels, restrained burnt-orange primary actions, minimal shadows, clear information hierarchy.

| Design token | Reference value |
|---|---|
| Charcoal/sidebar | #20262e |
| Primary | #ad4712 |
| Primary hover | #8f3a0e |
| Active navigation accent | #ff9858 |
| App background | #f3f5f7 |
| Panel | #ffffff |
| Border | #dce1e6 |
| Muted | #66717d |
| Success | #21834c |
| Warning | #c58a28 |
| Error | #ba4040 |
| Corner radius | 5px |
| Reference typeface | Segoe UI, Arial, sans-serif |
| Reference body text | 14px; line-height 1.45 |

Use the approved reference, not a new alternate theme. Follow repository font guidance where applicable; preserve customer theme options. Keep professional English UI, keyboard shortcuts, focus visibility, accessible contrast, readable tables, responsive drawer and clear payment controls. Sidebar groups collapse except the active group. Keep the simple top bar and dedicated Table Plan; preserve access to original settings and controls. Do not hide operational functions merely to make a screen cleaner.

## Scope and count

12 defined work groups: 6 completed within their stated narrow scope, 6 remaining.
50% by checklist count only. This is not an effort estimate, feature completeness score or release-readiness percentage.

| ID | Status | Scope and completion evidence |
|---|---|---|
| UI-01 | DONE | Pre-migration recovery snapshot: backup/main-before-ui-migration-2026-11-30 at a1a20c09cb50747255cbafb250bba72f9c13aa9d. Branch compared with main; original recovery point retained. |
| UI-02 | DONE | Approved design reference/prototype exists in UI Lab; review and mobile admin prototype CI succeeded. This does not certify production integration. |
| UI-03 | DONE | Visual reskin committed to main at a6e14c4ae3b872343951dcdc348618e08fabd192; candidate visual/billing parity CI 46464974716. |
| UI-04 | DONE | Dashboard and protected Table Plan committed to main at 458b2a2fac8d5eebe431059055954a0b76c8c0ff; candidate CI 46467413690. |
| UI-05 | DONE | Payment modes and split payment UI verified in original baseline/candidate browser fixture, including discount, split tender sum and settlement output equality. This is not full native/cloud/payment certification. CI 46467413690. |
| UI-06 | DONE | QR control centre and non-interrupting order notification UI on main at f77ba49b8c4179359afd74b738d09c8af2f506a5; candidate CI 46562034656. |
| UI-07 | IN PROGRESS | Verify all original navigation and report definitions, individual actions, permissions and exports. Inventory exact source from current main; reconcile against pre-migration backup. |
| UI-08 | IN PROGRESS | Remaining inner-screen visual parity, login, phone/tablet/desktop layouts, drawer, forms, dialogs, no clipping or inaccessible controls. |
| UI-09 | IN PROGRESS | Integrate approved Super Admin design into original cloud/static/admin.html and Android admin app without changing its auth, endpoints, privileges, native bridge or features. Existing offline APK is only a design prototype. |
| UI-10 | IN PROGRESS | Integrated regression: billing/KOT, tax, stock, reports, finance, permissions, licensing, subscription, LAN/offline, printing, sync and recovery. Execute against exact final candidate; no live data. |
| UI-11 | IN PROGRESS | Provide verified direct browser testing link for complete integrated candidate with isolated synthetic data and access control. Existing UI Lab preview is not the full integrated release. |
| UI-12 | IN PROGRESS | Build and test original Windows installer and relevant APKs on final candidate; clean install, upgrade preserving existing data, uninstall, supported devices and owner release approval. Do not publish automatically. |

## Original UI-07 audit plan (historical reference)

- Obtain actual current main hotel_erp.html and original backup source via local Git checkout if the repository connector cannot return the large file.
- Build exact route and report inventory (historical Lab baseline: 39 MENU entries and 46 AN_REPORTS definitions). Recount current source rather than assuming the old counts still apply. These are definitions, not verified complete modules/reports.
- Create a per-route and per-report matrix: original ID, screen title, action, expected result, permission, test evidence, result and defect ID.
- Compare baseline and candidate routes, buttons, shortcuts, report filters, exports and values. Existing tests/ssds-migration.py already covers route rendering and selected billing/table actions. Extend coverage; do not redo prior tests without purpose.
- Use fixture data and a test environment that blocks production network calls. Mark unsupported or pending original reports honestly; do not silently implement new reports or hide existing gaps.
- Close UI-07 only after documented per-action results and retests of defects. Then continue UI-08 and UI-09; UI-10 is the final integrated regression gate.

## Repository map and verified evidence

Repository: https://github.com/theinkthreadhub-crypto/hotel-erp
Main baseline: f77ba49b8c4179359afd74b738d09c8af2f506a5
Recovery: a1a20c09cb50747255cbafb250bba72f9c13aa9d
Main was three commits ahead of recovery; comparison contained hotel_erp.html and test/workflow files, not backend files.
Historical CI (successful candidate runs, not fresh final-main end-to-end testing):
- Backup: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46463904922
- UI Lab review: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46460844592
- Mobile Super Admin design APK: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46460999427
- Visual migration: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46464974716
- Table Plan/payment UI: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46467413690
- QR UI: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46562034656

## Held work — NOT part of current UI migration checklist

- integration/setu-saas-ui-phase3b: private QR guest sessions, guest order history, fixed ETA estimate; staging only, no merge. CI 46571299899. Guest mobile physical scan and release integration pending.
- integration/setu-saas-ui-phase3c: isolated QR invoice allocation planner, 27 unit cases and existing QR regression CI 46584598175. Last commit 04114936074dc8e0d4e65591fe954b6936a118ea. Not integrated into billing or persistent settlement.
- No additional QR settlement, backend or PMS development unless explicitly required by the owner or a documented release-blocking defect. Preserve branches, do not merge them automatically.

## Release rules and blockers

- Previous source inspection of large hotel_erp.html through the connector returned empty/unsupported content. A local checkout or another verified full-source route is required for the granular UI audit.
- A passing isolated fixture is not proof of native SQLite/cloud transactional integrity, physical printing, hardware compatibility or subscription security.
- Existing software defects and original release gates are tracked in docs/MASTER_CHECKLIST.md, docs/BUG_REGISTRY.md, docs/CHANGE_LEDGER.md and qa_reports/. Recheck current evidence; do not declare those resolved based on UI work.
- Preserve original API contracts, event handlers, login/security, financial calculations, data directories, database and backup behavior. No production credentials or customer data in testing.
- Direct testing link must identify the exact candidate commit and isolated environment. Never call an old prototype the full ERP.

## Development log (append after every work batch)

### 2026-12-01 — Tracker creation and scope correction
- Rechecked main history, recovery comparison, UI Lab references and successful historical candidate CI.
- Confirmed UI-01 through UI-06 complete within defined scope; UI-07 through UI-12 remain.
- Separated additional QR backend work from approved UI scope; held branches preserved.
- Documentation only: UI_MIGRATION_TRACKER.md. No runtime files changed; no production deployment; no new tests executed.
- Next action: UI-07 exact current-source inventory and action-level regression matrix.

### 2026-12-01 — UI-07 audit automation started
- Branch: integration/ssds-ui-verification, created directly from verified main f77ba49b8c4179359afd74b738d09c8af2f506a5.
- Added tests/ssds-ui07-audit.py (bcdf6c6e56987726805a81ef2569929a2e9aee8c) and .github/workflows/ssds-ui07-audit.yml (afb7f519b667ead0413e23b45c8b052e27e77823).
- CI checks out actual source (bypasses large-file connector limitation), builds isolated original/candidate fixtures, inventories routes, controls and report definitions, renders routes, builds reports on identical synthetic input, compares columns/rows/totals, records changed inline actions for manual review, and reruns existing billing/table regression. JSON evidence artifact: ui07-audit-evidence.
- No actual button-by-button execution, permission, report export or native/cloud certification yet. No runtime files changed, no deployment. CI https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46588475539 in progress at last check: runtime preservation guard and fixture generation passed; browser audit and billing regression results pending.
- Completed 6/12; remaining 6/12, UI-07 in progress.
- Next: inspect CI result and audit artifact, resolve actual regressions, extend action/role/export verification. Direct integrated preview still unavailable.

### 2026-12-01 — UI-07 first browser gate passed; deeper coverage added
- Verified completed CI run 46588475539 (job 142440097116, source commit afb7f519b667ead0413e23b45c8b052e27e77823): 39/39 original and candidate routes rendered; 46/46 report definitions built in each; report output parity passed on the initial synthetic dataset; zero audit failures. Original browser billing/table regression passed (subtotal 480, discount 48, GST 21.60, round 0.40, total 454; split Cash 100 + UPI 354 in both).
- Manual action review flagged only the nine original billing table handlers (T-1 through T-8 and Parcel). Source diff at f77ba49 confirms switchTable('literal') was changed to switchTable(this.dataset.table), with the matching escaped data-table attribute. This is an intentional UI change, not evidence of a lost action; actual individual clicks still require retest.
- Initial logs contain local missing-image 404s (food thumbnails and literal template placeholders); review fixture only copied food-match.js, so distinguish missing test assets from actual production defects. Visual/media verification remains UI-08.
- Added direct table-selector clicks and a populated synthetic report dataset (cash, split, credit and cancelled bills) to tests/ssds-ui07-audit.py in integration/ssds-ui-verification at aa559837297923340f710d9f292c51e9b78e36b3. New run pending at initial check. No new runtime changes or deployment.
- Individual non-table controls, actual role enforcement, report exports, and native/cloud integration remain unverified. UI-07 stays in progress. 6/12 done, 6/12 remaining. No integrated preview yet.
- Next: inspect latest CI and artifact; complete remaining action and export matrix, then UI-08/09. Do not repeat the successful initial audit needlessly.

### 2026-12-01 — UI-07 populated report and table-selector retest passed; export/role gate added
- Verified CI 46588811764, job 142441227556, commit aa559837297923340f710d9f292c51e9b78e36b3: all 39 routes rendered, all 46 report definitions built and matched both initial and populated synthetic data; no reported parity failures. All nine original table-strip actions (T-1 through T-8 and Parcel) executed successfully and selected the same table/channel as baseline. Parcel recorded Dine-In in BOTH versions; this is pre-existing parity, not proof of correct takeaway business behavior. Original billing/Table Plan regression passed again.
- Manual handler-difference finding from the first audit is now resolved for the nine tested table actions. Other action inventory is not equivalent to every control being executed.
- Full source access recovered via fetch_blob using verified main hotel_erp.html blob 8ef7e3c37f159b47ceeedd75e98c48bbe74ea5ac (1,465,166 characters); local checkout is no longer the only option. Source confirms report Excel export is UTF-8 BOM CSV, not a native .xlsx file.
- Added tests/ssds-ui07-export-role.py at ed1655b929112095790d7a5a847dfe0728efbde9; workflow updated at b869e89f984c29d5c6e9f83cf2276416ee9f2862. Tests exercise actual CSV and Excel-compatible CSV downloads for all reports, check exported rows against the report output and baseline, validate PDF envelopes for three selected reports, and check manager-only report, cashier settings and captain route gates. These tests use synthetic roles and cannot certify real authentication or server-side authorization.
- New export/role results are pending; the prior ed1655b run does not include the new workflow step. No runtime files changed, no production deployment. 6/12 completed; 6/12 remain; UI-07 in progress.
- Next: inspect CI for b869e89f, resolve any real regressions or test defects, finish remaining action-level audit with documented coverage, then UI-08 and UI-09. No integrated preview yet.

### 2026-12-01 — Combined UI-07/08/09 work; owner requested uninterrupted development
- Owner requests no approval prompt after each item; continue all remaining work without unnecessary pauses. Keep final production merge/deploy/publish approval and genuine blockers separate.
- Initial export CI 46589137964 failed on the ORIGINAL backup waiting for browser download. Original report generation and baseline/current billing remained green. Do not claim actual file downloads passed. Reworked export test to capture bytes at saveFile boundary, preserving the original exporter and PDF generator; first harness revision failed because Playwright auto-invoked the installed function, corrected in 73db827852339dcdf2d7661b5d474ea35cf05d86. Job 142445829081 in run 46590182898 shows the export/client-role step passed; full run was not green because the admin test had a locator failure on original markup. Actual native/browser file delivery and PDF visual verification remain pending.
- UI-09: original cloud/static/admin.html now has an additive SSDS light-style token layer and defaults to the approved light style for new sessions (332a8ad8c678672c88137a05ca38b927b35f5a41); explicitly saved dark-glass preference remains supported. Original JS, authentication, endpoints, actions, markup and Android bridge preserved; CI exact source restoration guard passed. Native admin MainActivity.java loads the cloud admin.html URL; no native source change or live deployment, so existing production APK remains unchanged. Android physical test and complete feature parity remain open.
- Added tests/ssds-admin-review.py (37a60efa71f4afec4deffb11ea0274f4c03ac530) for mocked invalid/valid admin key, hotel search and More navigation on 390/768/1440px; initial test failed on exact text locator including a subtitle in baseline; corrected at bea56471aec6d8bce830cf61334571e42a824974, retest pending.
- UI-08: added tests/ssds-ui08-responsive.py at 553c418ec62f598607766abedea90c5db75205dd to render all 39 routes plus gateway at 390/768/1440px and inspect original existing/new property, Gate 1 and Gate 2 login markup; records horizontal overflow and screenshots without claiming real login. Added to CI at d59dc516b45a023f4e2b7549949cb9ae415193e4; copies available food thumbnails to fixtures. Combined run 46590305960 in progress at last check.
- Current work branch integration/ssds-ui-verification; main unchanged, no release, no production credentials. UI-07/08/09 in progress; 6/12 completed, 6/12 remaining. Final direct testing link and actual installer/device tests are not complete.
- Next: inspect latest combined CI at bea56471, triage responsive findings and any test/real regressions, finish UI-07/08/09, then integrated QA and isolated preview/artifact packaging. No extra phases.

### 2026-12-01 — Responsive findings, admin mobile correction, integrated safety CI started
- Export step passed in job 142445829081 (run 46590182898): 46 CSV and 46 Excel-compatible CSV payloads match baseline and report output; three PDF envelopes generated; three manager-only reports blocked for synthetic cashier; cashier settings approval and captain billing redirect passed. Actual browser/native download and PDF visual/print fidelity are not certified.
- Responsive audit in run 46590371440 (job 142446453166) passed rendering for 40 views (39 navigation routes + gateway) at 390, 768 and 1440px, no document overflow and no horizontally offscreen login controls. At 390px, 18 views have internal main-area overflow (gateway, bill, sessions, online, qr, kitchen, tokens, cash, daybook, gst, wa-reports, monthly, audit, outlets, lists, masters-tables, customers, settings); tablet and desktop reported none. Main has overflow-x:hidden, so inspect the actual offending elements before concluding scrollable tables are safe. Diagnostics extended at 722606ba2141754541ff9bc02dde7a44704955c6; latest UI run 46590797325.
- Super Admin browser audit at bea56471 successfully reached mocked login, hotel search, navigation and matched original API calls and 11 More controls at 390px, but failed candidate page-width assertion. Corrected mobile gutter/scroll strip CSS and summary flex sizing at d155a0bfb918dd954be9b17761067fb3e65af609. Retest in run 46590723484; runtime/source guard and UI/report/role/responsive steps passed, admin retest pending at last check. Do not mark UI-09 complete until device and full feature parity verified.
- UI-10: .github/workflows/ssds-integrated-regression.yml added at d15ab4375ca41cb8fbf124798d7195fe42737477. Reuses original isolated safety suites with read-only permissions, synthetic/local cloud, no deployment, and a Windows QA EXE artifact (not a final installer). At run 46590723511, Chromium desktop/mobile QR/KOT job and real local Worker + SQLite loopback E2E job completed successfully; safety job passed syntax, security, backup restore, QR/UI, duplicate payment, SQLite, dispatcher, accounting and cloud reporting/ingestion steps; remaining checks ongoing. Windows local QR/KOT/restore and EXE build steps passed; runtime smoke and artifact delivery pending. Prior runs do not replace the final candidate's verification.
- Checklist remains 6/12 done; UI-07, UI-08, UI-09, UI-10 in progress; UI-11 and UI-12 open. Original main f77ba49 remains untouched. No integrated hosted test URL, published installer or live APK is available from this batch.
- Next: triage exact overflow diagnostics, verify admin correction, close outstanding action/file delivery/role and physical device tests, inspect integrated CI, prepare isolated authenticated preview and actual installer only when evidence permits. Continue without asking for each item; final production approval remains mandatory.

### 2026-12-01 — Combined browser gate and Windows QA EXE verified
- Run 46590723484 at d155a0bfb918dd954be9b17761067fb3e65af609 completed SUCCESS, including original runtime/source guards, 39 routes, 46 reports, export generation, synthetic role checks, responsive route/login audit, original billing/table regression and Super Admin mocked login/search/More/design tests at 390/768/1440px. Mobile admin gutter fix verified; no page-level horizontal overflow in this tested admin flow.
- Integrated run 46590723511 at d155a0b completed Windows EXE smoke, real local Worker/SQLite loopback and Chromium QR/KOT jobs SUCCESS. Safety job passed all completed steps and was still executing 2-minute outage stress at last check. Windows QA EXE artifact verified: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46590723511/artifacts/15459192679 (18,547,076-byte archive). This is a test executable, not final installer or public release. No live service deployed.
- Latest diagnostic-only commit 722606ba and UI run 46590797325 still pending at last check. ERP internal mobile overflow findings, individual action coverage, actual file delivery, physical devices and complete final candidate QA remain unresolved. No hosted full integrated preview.
- Count stays 6/12 complete, 4 in progress, 2 open. Do not claim 100% on the strength of partial green CI. Main and original data remain untouched.

### 2026-12-01 — Mobile drawer correction and original installer build
- Previous complete integrated regression run 46590723511 (d155a0b) SUCCESS, including two-minute outage stress and Windows EXE, cloud/SQLite loopback, security, financial and browser QR/KOT jobs. This is evidence for that commit, not a final certificate for subsequent changes.
- Responsive diagnostic run 46590797325 SUCCESS. Phone screen overflow traces showed main content starting around x245 (desktop expanded sidebar consuming most of 390px viewport). Implemented SSDS mobile-only full-width main and fixed drawer using existing side-open class, right edge so original toggle remains reachable, original go() closes it on navigation, and desktop preferences unchanged. Additive CSS plus small early return in toggleHoReCaSidebar only: 2a94fdde32900cab52cdc6a6a5957781be30a081 and 5f5f80d481da3dd630d680804332019981b682c9. Service worker cache version bumped only at a16908b0f71ca65b2059763dc028c2ad60dc5d2f.
- Exact ERP restoration guard (strip mobile CSS/early return, compare original file; only cache version changed) added at 4c8c1a2d814c5cbbf7591d2c4165590b08199aa8. Existing runtime guard and new exact ERP/admin guards PASS in 46591664236. Interim CI failures on commits before guard update were expected old guard rejection; do not conflate with functional failures.
- Added actual drawer open/close/navigation and desktop preference preservation checks at f9cc7bab559b6d5c7b48aa077bc711affe7cd7c1. Run 46591664236: screen/report parity, export/role, responsive/drawer/login, admin browser steps PASS; original billing/table and artifact completion pending at last check. Inspect detailed overflow log before claiming all phone layouts resolved.
- Updated integrated run 46591612601: Windows startup smoke, QR/KOT Chromium, local Wrangler/SQLite tests PASS; safety passed all finished tests with two-minute stress still running at last check.
- UI-12: read-only, no publication installer workflow .github/workflows/ssds-windows-installer.yml at 695e05582eff9d62f1ff5af7935b2a6a2ed5021b, using original Inno Setup configuration and full bundled WhatsApp helper. Build run 46591740271 started. Actual install/upgrade/uninstall/device tests still pending. Installer shares production app ID and must NOT be installed over a working counter for QA.
- Current checklist 6/12 complete, UI-07/08/09/10/12 in progress, UI-11 open. No hosted test URL or released APK. Native admin still points at production page, so no live APK/design claim. No main merge or deployment.
- Next: inspect responsive diagnostics, fix any residual non-scrollable overflow, finish integrated gate and installer artifacts, action/file delivery and real device checks, isolated hosted testing link. Do not restart completed work or request approval at every step.

### 2026-12-01 — Mobile fix verified, Windows installer built, isolated browser review delivered
- CI run 46591740147 at 695e05582eff9d62f1ff5af7935b2a6a2ed5021b SUCCESS: all 40 views (39 navigation + gateway) rendered at 390, 768 and 1440px; zero document/main horizontal overflow and zero horizontally offscreen login controls across these widths. Actual mobile drawer open/close/navigation and saved desktop mode checks passed. This resolves the 18 previous horizontal-overflow findings. No full visual/vertical, every-dialog or physical-device certification.
- Integrated suite 46591612601 at 5f5f80d481da3dd630d680804332019981b682c9 SUCCESS (all four jobs including short outage stress). Runtime files unchanged since this commit; subsequent changes are tests/workflows only. The 24-hour outage test, physical printer and device checks are not certified.
- Original Inno Setup installer build 46591740271 SUCCESS; verified private artifact https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46591740271/artifacts/15459438036 (56,515,314-byte archive), companion setup folder artifact 15460376169. Same application identity as production: only spare machine/VM, NOT live counter. No publishing.
- Added disposable Windows runner install/reinstall/uninstall and data-file preservation test in installer workflow at a523138940373f41cfe2fa3d2ca1a54ab627d26a. Run 46592346398 is still in progress; same-version reinstall test does not certify upgrade from all customer versions.
- Isolated local browser review packaging added at af19f5fe3b924b1ad86f8b856cf3d41b9ac53186, run 46592405739 SUCCESS. Verified private artifact https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46592405739/artifacts/15459692133 (3,806,454 bytes). Extract, serve locally with python -m http.server 8765 --bind 127.0.0.1, open http://127.0.0.1:8765/; DEMO-101 / owner / Review@2026. Synthetic browser fixture with live connections disabled, not full hosted native/cloud service. Evidence artifact 15459791890. UI-11 in progress, not hosted.
- Native export endpoint regression added at a6ca7e8c146e6814852b2849a691b135ad60933f and wired into CI at a0a21ce3ec5ceb1e0876d0ad6449a495487ed4fd: actual local HTTP/SQLite server, isolated home Downloads/Setu, Unicode CSV and binary PDF sample delivery, duplicate name protection, missing/invalid launch key denial. CI 46592555660 pending. No production file changes.
- Checklist remains 6/12 complete, 6 in progress, 0 not started. All major automated UI layout, parity and integrated safety suites now green for tested runtime, but remaining checklist groups have explicit release gates (all action/permission coverage, native/device exports, visual dialog/print checks, actual Android integration validation, hosted preview, upgrade/install/device QA and owner release approval). Do not convert these to DONE without evidence.
- Next: inspect native delivery and installer lifecycle CI, review actual device/print and Android test needs; provide isolated hosted testing only via authorized environment; retain main and production unchanged.

### 2026-12-01 — Native export retest and permanent refreshable status
- CI 46592555660 at a0a21ce3ec5ceb1e0876d0ad6449a495487ed4fd completed SUCCESS, including native counter file delivery: Unicode CSV exact bytes, synthetic PDF binary bytes, duplicate filenames, missing/invalid launch key denial. Not a physical Windows/Android export or rendered PDF visual test.
- Installer lifecycle run 46592346398: installer build passed, lifecycle test still running at last check. Do not claim lifecycle passed.
- Added top-level live-status summary and direct CI/artifact links on this canonical MD page for owner to refresh. Keep it updated after every batch. GitHub Actions statuses update independently of manual tracker commits.
- Checklist 6/12 formally closed, 6 in progress; no production merge or deployment.

### 2026-12-01 — Hosted browser review deployed
- Owner requested actual software URL rather than tracker. New isolated review project horeca-one-ssds-review on Vercel, not the production ERP and not the original lab project.
- URL: https://horeca-one-ssds-review.vercel.app; deployment dpl_CMKWerQYZo19Hz4kGaDFNKHq6d35 confirmed READY, alias assignment successful. Preview branch preview/ssds-browser-review at 4210def3ca997d666ad63bdfa594403b0b09ac03. Build uses the verified ERP fixture builder and copies only synthetic browser review and permitted assets into static output. No production API rewrites; CSP connect-src none, no service worker, no real credentials or data.
- Demo: DEMO-101 / owner / Review@2026. Vercel team authentication may apply; hosted interactive user login not independently browser-verified. This is browser-mode synthetic UI, not a connected native/cloud installation. Keep UI-11 in progress until hosted acceptance is confirmed.
- Separate deployment only; main, existing production project, billing engine and databases unchanged. Refresh this URL after subsequent preview deployments. Tracker and CI remain separate.

### 2026-12-01 — Owner screenshot review and reference correction
- See latest Owner visual correction at the top for exact commits, current deployment and verified tests. Previous UI acceptance must not be inferred from functional tests alone.

### 2026-12-01 — Typography and item geometry correction
- See latest owner typography section for code, new tests and Vercel quota blocker.

### 2026-12-01 — Local preview without changing Vercel
- Owner explicitly wants to retain Vercel and check latest UI locally. No alternate hosting account or billing change.
- Typography test run 46595873453 failed on expanded label computed size due to conflicting earlier 13px rule; compact product bounds/price assertions reached before that failure. Removed conflicting expanded-sidebar typography declarations at a9928d0f150dfc20f800c8ed4470bf8292e3f676. Full retest 46598805700 pending; no new PASS claim.
- Added standalone isolated local browser review workflow at 0cef84df95a86e0262dacb97e15f646679ddf53a. Verified artifact HoReCa-One-Local-Preview (15462553234, 2389893 bytes) available at https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46598805819/artifacts/15462553234. Extract ZIP, double-click Open-HoReCa-Preview.bat (Python 3 required), keep terminal open, navigate http://127.0.0.1:8765/; DEMO-101 / owner / Review@2026. Local synthetic fixture, not native ERP installation, no cloud connectivity. User must start local server; URL does not work without it.
- Vercel stable link remains previous deployed build. Main/production unchanged. New exact source needs syncing to preview branch when redeploy permitted. 6/12 checklist groups closed, visual acceptance open.

### 2026-12-01 — Owner final login and sidebar corrections
- Owner screenshots requested removal of duplicate review login, unreadable dark hero content, and compact rail. Actual production hotel/master/staff authentication and licence checks are NOT removed. The isolated fixture now uses the original Existing Hotel Login form, with synthetic credentials only and blocked live actions; no additional login overlay. Real registration/master/staff screens remain available in actual ERP. 
- ERP HTML at de14fc5ff61a0afa420f3661bfe6025d58ddec2a (blob 8ac4e118f9726e97a251e56ac489c1b150b34d13): binary navigation, default hidden using new preference key, legacy compact selection normalized to hidden, desktop toggle expanded/hidden, mobile full drawer, footer Close navigation, explicit hero contrast. Compact CSS legacy definitions may remain inert; no reachable compact mode. Cache v104 at 1030fd64; source guard updated at 2bd226e5.
- Fixture at a67d787517efb467f90a4e11b5cc4b2307c21bc2; tests updated to actual form IDs and verify wrong demo password, only one login, full-open/full-close including footer and rejection of compact mode. Exact restoration guard passed in CI 46616390752; responsive test still running at last check. Do not certify all new interactions until complete.
- Latest local ZIP verified build SUCCESS 46616347607, artifact 15471200769: https://github.com/theinkthreadhub-crypto/hotel-erp/actions/runs/46616347607/artifacts/15471200769. Close old local server, extract into new folder, run Open-HoReCa-Preview.bat (Python 3), http://127.0.0.1:8765/, DEMO-101 / owner / Review@2026. Synthetic review only. Same runtime UI as latest correction; subsequent cache and test changes do not affect isolated fixture.
- Preview branch synced to af9cefb375a65136bdf4053c741289caf8b50160. Vercel daily quota blocker remains; no new deployment. Main unchanged. Final visual acceptance and regression still open. Six of twelve checklist groups closed.

### Template for each subsequent entry
- Date/time:
- Task ID:
- Branch / commit:
- Files changed:
- Work completed:
- Tests executed / pass / fail / skipped / evidence links:
- Open defects or blockers:
- Completed / remaining work groups:
- Verified preview link (or reason unavailable):
- Next action:
