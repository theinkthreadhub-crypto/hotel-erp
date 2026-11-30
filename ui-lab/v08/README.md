# HoReCa One V0.8 — private experimental build

This is a review build, not a production release. Owner directive: all new work remains in experiment/horeca-one-ui-lab. Do not modify main, merge, publish customer installers or deploy to production. Preserve the approved V0.6/V0.7 design and original ERP features. This folder is separate from the old V0.5 review.

## Run on Windows

Install Python 3.10+ (with launcher); run START-HORECA-TEST.bat. First run needs internet to install pinned QR dependency; subsequent launches can work offline. Open http://127.0.0.1:8765. Only use a private network, no port forwarding. Review data is in review.sqlite3 (ignored by Git). Use synthetic data exclusively.

Demo properties: HRC-1001 Hotel, HRC-1002 Restaurant, HRC-1003 Café, HRC-1004 Complete. Username owner, password Review@2026. Super Admin: SUPER / admin / AdminReview@2026. These publicly documented passwords are for the private synthetic review only.

QR test: sign in as Restaurant or Complete; choose QR menu & orders, generate a table QR; scan from a phone on the same private Wi-Fi; submit a sample order; refresh orders and accept & send KOT. Verify bill, kitchen ticket, payment and history. Café uses takeaway QR. Windows firewall: private network only.

Activation: Super Admin creates property and assigns plan, owner username and expiry; copy one-time invitation; sign out and activate; create password; sign in. No real OTP/email. Staff authentication and real payment processing remain unimplemented.

## Automated tests

python -m unittest -v test_api
python -m pip install playwright==1.51.0
python -m playwright install chromium
python test_browser.py

GitHub Actions only runs on the experimental branch. CI test results are required before accepting any test build; a green run is not commercial certification.

## Architectural completion gates

- Replace whole-workspace saves with explicit transactional server commands, normalized domain tables and append-only financial records. Server validates amounts, discounts, tax, stock, permissions and tenant scope, with idempotency and reconciliation.
- Full original feature parity: inventory all 39 original navigation definitions and 46 report definitions plus the new hotel/front-office screens. Verify each action, shortcut, report, print and export, not just page rendering.
- Enforce business entitlements and per-staff roles on every API, including LAN and offline, with session expiry, invitation lifecycle, credential reset and audited permission changes.
- Hotel PMS: date-range room inventory, booking overlap prevention, rate plans, folio, room service and night audit.
- QR: valid table scope, retry idempotency, expiry/rotation, duplicate acceptance, phone order status, KOT/stock/payment reconciliation, and physical scan test.
- Accounting: integer paise, GST, discounts, split/credit payments, refunds/credit notes, supplier balances, stock consumption, cash close, Tally/export verification.
- Offline/LAN, concurrent counters, reliable sync, encrypted backup/restore, printing and power loss/restart tests. Do not replace existing verified original calculation code without regression evidence.
- Pixel-match V0.7 Super Admin and login. No alternate theme; phone/tablet/desktop design tests.
- Windows MSI: separate product code and data path, install/update/uninstall, no impact on original ERP. Test on real supported PCs.
- External services remain stubs until authorized test credentials and isolated environments exist.

Status: working local review backend with coarse tenant isolation, browser demo navigation and QR intake; the gates above are NOT certified complete. Public deployment is prohibited. No production release until all tests and explicit owner approval.
