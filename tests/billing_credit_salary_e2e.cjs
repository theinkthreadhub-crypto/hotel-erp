/**
 * Owner request 02-12-2026 (Billing Desk, credit bills, salary, Settings, WhatsApp):
 *  - order panel stays beside the menu on a tablet (1024 / 820 px) and on a phone held sideways; stacks on a narrow phone
 *  - every table is a chip beside "Choose Items"; running tables have their own colour; tapping a chip opens that table
 *  - "Shift table" moves a running order to a free table (kept after a reload, written in the Audit Log)
 *  - a Credit (Pay Later) bill shows as "Credit due" on the top bar and in Credit Dues; "Receive" settles it (Cash / UPI / Card)
 *    and records a "Credit Settlement" receipt (cash goes up, sales are not counted twice); a Split bill's credit part counts
 *  - Settings has no Appearance & Theme section and no second copy of the dropdown lists (they stay in Masters)
 *  - Salary: working days for the month can be typed (e.g. 26); earned = salary ÷ working days × days worked
 *  - WhatsApp has no message balance: at 0 credits the counter still sends; only the Super Admin switch (feature) stops it,
 *    on the counter and on the cloud
 * Real counter program (both storage engines), real page in Chromium, local Worker (wrangler dev), synthetic hotel. Never production.
 *   node tests/billing_credit_salary_e2e.cjs
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..'), CLOUD = path.join(ROOT, 'cloud');
const WRANGLER = path.join(CLOUD, 'node_modules', '.bin', 'wrangler');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const ADMIN_KEY = 'synthetic-local-only-' + Math.random().toString(16).slice(2, 10);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-bcs-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 400)}`); if(!ok) failed++; };
async function waitUp(url){ for(let i = 0; i < 160; i++){ try{ const r = await fetch(url); if(r.status < 500) return; }catch(e){} await sleep(500); } throw new Error('did not start: ' + url); }
async function post(base, p, body, headers = {}){
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return [r.status, await r.json().catch(() => ({}))];
}

// Stand-in for the WhatsApp helper on the counter PC (no real WhatsApp): every send is "submitted"
let waSent = 0;
const fakeWa = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  res.setHeader('Content-Type', 'application/json');
  if(req.url === '/send'){ waSent++; return res.end(JSON.stringify({ status: 'submitted', id: 'fake_' + waSent })); }
  res.end(JSON.stringify({ state: 'open', me: '919800000001:1@s.whatsapp.net', ok: true }));
}); });

const TODAY = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const OLD = new Date(Date.now() + 330 * 60000 - 9 * 86400000).toISOString().slice(0, 10);
function db(){
  const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
  return { version: 3, savedAt: 1, data: {
    settings: { name: 'Credit Hotel', hotelId: 'BCS001', tables: ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'Parcel'], waCredits: 0 },
    auth: { hotelId: 'BCS001', isRegistered: true },
    staff: [{ id: 'st1', name: 'Ravi', role: 'Cook', salary: 26000, access: '' }, { id: 'mg1', name: 'Manager', access: 'manager', pin: '2468' }],
    menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }, { id: 'm2', name: 'Paneer', price: 220, cat: 'Main' }, { id: 'm3', name: 'Roti', price: 15, cat: 'Bread' }],
    bills: [{ id: 'old1', no: 1, date: OLD, time: '13:00', items: [{ id: 'm1', name: 'Thali', price: 150, qty: 2 }], sub: 300, total: 300, mode: 'Credit', cust: 'Ramesh', phone: '9876543210', channel: 'Dine-In', table: 'T-2' }],
    kots: [], txns: [], cnotes: [], cash: {}, sessions: [], stock: [], seq: { bill: 1, kot: 0 },
    kaccha: { 'T-3': { table: 'T-3', cart: [{ id: 'm1', name: 'Thali', price: 150, qty: 2 }], disc: 0, sent: { m1: 2 }, orderSessionId: 'ord_T3', createdAt: '12:00' } },
    att: {}, salaryDays: {},
    saas: { features: { whatsapp: true } },
    subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now(), isLifetime: true } } };
}
async function counter(engine){
  const DIR = fs.mkdtempSync(path.join(TMP, engine + '-'));
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify(db()));
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: 'http://127.0.0.1:9', SETU_BACKUP: 'off', SETU_WA_URL: WAURL };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  const p = spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env }); procs.push(p);
  await waitUp(U + '/api/ping');
  return { U, DIR, key: fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim() };
}
const OWNER = { name: 'Owner', role: 'admin', access: 'manager', hotelId: 'BCS001' };
async function open(browser, c, vp){
  const page = await (await browser.newContext({ viewport: vp || { width: 1366, height: 900 }, serviceWorkers: 'block' })).newPage();
  page.errs = []; page.on('pageerror', e => page.errs.push(e.message)); page.on('dialog', d => d.dismiss());
  await page.goto(`${c.U}/hotel_erp.html#launch=${c.key}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof go === 'function' && SRV.on, null, { timeout: 30000 }); await sleep(1500);
  await page.evaluate(u => { activeUser = { ...u, time: Date.now() }; $('#login-screen').style.display = 'none'; if(isModal()) closeModal(); go('bill', true); }, OWNER);
  await sleep(500);
  return page;
}
// Waits until the counter has the page's last save
const flushed = page => page.waitForFunction(() => !SRV.pushing && !SRV.dirty && !(SRV.queue && SRV.queue.length), null, { timeout: 15000 }).catch(() => {});
const dlgPick = async (page, label) => { await page.waitForSelector('#ui-dlg.open .ui-dlg-pick'); await page.locator('#ui-dlg.open .ui-dlg-pick', { hasText: label }).first().click(); };
const dlgOk = async page => { await page.waitForSelector('#ui-dlg.open #ui-dlg-yes'); await page.click('#ui-dlg.open #ui-dlg-yes'); };

async function run(browser, engine){
  const c = await counter(engine), T = `[${engine}]`;

  // ---------- layout: order panel beside the menu ----------
  for(const [w, h, side] of [[1024, 768, true], [820, 1180, true], [740, 400, true], [412, 900, false]]){
    const p = await open(browser, c, { width: w, height: h });
    const box = await p.evaluate(() => { const a = $('.horeca-pos-catalog').getBoundingClientRect(), b = $('.horeca-pos-checkout').getBoundingClientRect(), it = $('#items').getBoundingClientRect();
      return { cat: [Math.round(a.left), Math.round(a.top), Math.round(a.width), Math.round(a.height)], chk: [Math.round(b.left), Math.round(b.top), Math.round(b.width)], items: Math.round(it.height) }; });
    const beside = box.chk[0] >= box.cat[0] + box.cat[2] - 2 && Math.abs(box.chk[1] - box.cat[1]) < 40;
    check(side ? beside && box.cat[3] > 150 && box.items > 60 : !beside && box.chk[1] > box.cat[1], `${T} ${w}px: order panel ${side ? 'beside the menu (menu items visible)' : 'below the menu on a narrow phone'}`, box);
    const sx = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(sx <= 1, `${T} ${w}px: no sideways page scroll`, sx);
    await p.context().close();
  }

  const page = await open(browser, c);
  // ---------- table chips ----------
  const chips = await page.evaluate(() => [...document.querySelectorAll('#bill-tbl-chips .bill-tc')].map(b => [b.dataset.table, b.dataset.state, getComputedStyle(b).backgroundColor]));
  const st = Object.fromEntries(chips.map(x => [x[0], x]));
  check(chips.length === 7 && ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'Parcel'].every(t => st[t]), `${T} every table is a chip beside "Choose Items"`, chips.map(x => x[0]));
  check(st['T-3'][1] === 'run' && st['T-4'][1] === 'free' && st['T-3'][2] !== st['T-4'][2], `${T} running table T-3 has its own colour`, { run: st['T-3'], free: st['T-4'] });
  check(await page.evaluate(() => !!document.querySelector('.bill-tbl-row') && $('.horeca-pos-catalog').contains(document.querySelector('.bill-tbl-row'))), `${T} chips sit inside the menu panel (Choose Items)`);
  await page.click('#bill-tbl-chips .bill-tc[data-table="T-3"]'); await sleep(300);
  const opened = await page.evaluate(() => ({ t: B.table, n: B.cart.length, sel: document.querySelector('#bill-tbl-chips .bill-tc.sel').dataset.table, shift: !!$('#bill-shift-table') }));
  check(opened.t === 'T-3' && opened.n === 1 && opened.sel === 'T-3' && opened.shift, `${T} tapping T-3 opens its running order; "Shift table" shows`, opened);

  // ---------- shift table ----------
  await page.click('#bill-shift-table');
  const picks = await page.evaluate(async () => { await new Promise(r => setTimeout(r, 300)); return [...document.querySelectorAll('#ui-dlg.open .ui-dlg-pick')].map(b => b.textContent); });
  check(!picks.includes('T-3') && picks.includes('T-4') && picks.includes('T-1'), `${T} shift offers only free tables`, picks);
  await dlgPick(page, 'T-4'); await sleep(400);
  const moved = await page.evaluate(() => ({ k: Object.keys(D.kaccha), t: B.table, a: D.audit.slice(-1)[0] }));
  check(moved.k.includes('T-4') && !moved.k.includes('T-3') && moved.t === 'T-4' && /Table Shift/.test(JSON.stringify(moved.a)), `${T} order moved T-3 → T-4 (Audit Log: Table Shift)`, moved);
  await flushed(page); await sleep(1200);

  // ---------- credit bill from the Billing Desk ----------
  await page.evaluate(() => { B = newB('T-1', 'Dine-In'); scrBill(); });
  await page.evaluate(() => { addItem('m2'); B.cust = 'Suresh'; B.phone = '9876500011'; setPayMode('Credit'); });
  await page.evaluate(() => finalizePakkaBill()); await sleep(900);
  if(await page.evaluate(() => isModal())) await page.evaluate(() => closeModal());
  const cb = await page.evaluate(() => { const b = D.bills.slice(-1)[0]; return { mode: b.mode, total: b.total, cust: b.cust }; });
  check(cb.mode === 'Credit' && cb.total > 0, `${T} Credit (Pay Later) bill made`, cb);
  // a Split bill with a Credit part
  await page.evaluate(() => { D.bills.push({ id: 'sp1', no: D.seq.bill + 1, date: today(), time: nowTime(), items: [{ id: 'm1', name: 'Thali', price: 150, qty: 2 }], sub: 300, total: 300, mode: 'Split', pays: [{ mode: 'Cash', amt: 200 }, { mode: 'Credit', amt: 100 }], cust: 'Mohan' }); D.seq.bill++; save(); go('bill'); });
  const chip = await page.evaluate(() => { const e = $('#credit-due-chip'); return { shown: e.style.display !== 'none' && e.offsetWidth > 0, text: e.textContent.replace(/\s+/g, ' ').trim(), old: e.classList.contains('old') }; });
  const due0 = 300 + cb.total + 100;
  check(chip.shown && chip.text.includes('₹' + due0.toLocaleString('en-IN')) && /3 bills/.test(chip.text) && chip.old, `${T} top bar shows "Credit due" (3 bills, old one flagged)`, chip);
  await page.click('#credit-due-chip'); await sleep(300);
  const rows = await page.evaluate(() => [...document.querySelectorAll('#credit-dues-table tbody tr')].map(r => r.dataset.bill));
  check(rows.length === 3 && rows[0] === 'old1' && rows.includes('sp1'), `${T} Credit Dues lists the 3 bills, oldest first`, rows);
  // receive part of the old bill in Cash
  await page.click('#credit-dues-table tr[data-bill="old1"] .btn.ok');
  await page.waitForSelector('#ui-dlg.open #ui-dlg-in'); await page.fill('#ui-dlg-in', '120'); await dlgOk(page); await dlgPick(page, 'Cash'); await sleep(400);
  let s1 = await page.evaluate(() => ({ due: creditDues().find(x => x.b.id === 'old1').due, tx: D.txns.filter(t => t.creditBill === 'old1').map(t => [t.head, t.mode, t.amount]) }));
  check(s1.due === 180 && s1.tx.length === 1 && s1.tx[0][0] === 'Credit Settlement' && s1.tx[0][1] === 'Cash', `${T} ₹120 received in Cash: ₹180 still due`, s1);
  // over-payment refused
  await page.click('#credit-dues-table tr[data-bill="old1"] .btn.ok');
  await page.waitForSelector('#ui-dlg.open #ui-dlg-in'); await page.fill('#ui-dlg-in', '500'); await dlgOk(page); await sleep(300);
  check(await page.evaluate(() => D.txns.filter(t => t.creditBill === 'old1').length === 1 && !document.querySelector('#ui-dlg.open')), `${T} more than the due amount is refused`);
  // settle the rest by UPI, the split credit and the new bill by Card
  for(const [id, mode] of [['old1', 'UPI'], ['sp1', 'Card']]){
    if(!await page.evaluate(() => !!document.querySelector('#credit-dues-table'))) await page.evaluate(() => creditDuesModal());
    await page.click(`#credit-dues-table tr[data-bill="${id}"] .btn.ok`);
    await page.waitForSelector('#ui-dlg.open #ui-dlg-in'); await dlgOk(page); await dlgPick(page, mode); await sleep(400);
  }
  const left = await page.evaluate(() => creditDues().map(x => [x.b.id, x.due]));
  check(left.length === 1 && left[0][1] === cb.total, `${T} only the new credit bill is still due`, left);
  // Day Book: the receipts are cash / bank money in, not new sales
  const book = await page.evaluate(() => { const all = daybookData(today(), today(), 'all'), cash = daybookData(today(), today(), 'cash');
    const rec = cash.rows ? cash.rows : cash.entries || cash.list || [];
    return { sales: all.t.sales, cashIn: JSON.stringify(cash).includes('Credit Settlement') }; });
  check(book.cashIn, `${T} Day Book (cash) shows the Credit Settlement receipt`, book);
  await flushed(page); await sleep(1500);

  // ---------- reload: everything kept on the counter ----------
  const p2 = await open(browser, c);
  const kept = await p2.evaluate(() => ({ k: Object.keys(D.kaccha), due: creditDues().map(x => x.b.id), tx: D.txns.filter(t => t.head === 'Credit Settlement').length,
    chip: $('#credit-due-chip').textContent.replace(/\s+/g, ' ').trim() }));
  check(kept.k.includes('T-4') && !kept.k.includes('T-3') && kept.due.length === 1 && kept.tx === 3 && /1 bill/.test(kept.chip), `${T} after a reload: shifted table and credit receipts kept`, kept);

  // ---------- Settings ----------
  await p2.evaluate(() => go('settings')); await sleep(800);
  const set = await p2.evaluate(() => ({ look: !!$('#look-card'), lists: !!$('#lists-card'), appear: [...document.querySelectorAll('.ho-v3-settings-menu button, .horeca-settings-jump button')].some(b => /appearance/i.test(b.textContent)),
    titles: [...document.querySelectorAll('#main h3')].map(h => h.textContent).filter(t => /appearance|dropdown/i.test(t)), pw: ($('#op_new') || {}).parentNode ? $('#op_new').parentNode.textContent : '' }));
  check(!set.look && !set.lists && !set.appear && !set.titles.length, `${T} Settings: no Appearance & Theme, no second copy of the dropdown lists`, set);
  check(/4\+ characters/.test(set.pw), `${T} Settings: owner password label says 4+ characters`, set.pw);
  await p2.evaluate(() => go('lists')); await sleep(600);
  check(await p2.evaluate(() => /Categories & Dropdown Lists/.test(main.textContent) && !!$('#ls-tables-card')), `${T} dropdown lists still in Masters → Categories & Dropdown Lists`);

  // ---------- Salary: working days ----------
  await p2.evaluate(() => go('staff')); await sleep(600);
  const mo = await p2.evaluate(() => stMonth);
  await p2.evaluate(m => { for(let d = 1; d <= 20; d++){ const k = m + '-' + String(d).padStart(2, '0'); D.att[k] = D.att[k] || {}; D.att[k].st1 = 'P'; } save(); scrStaff(); }, mo);
  const before = await p2.evaluate(() => staffMonth(D.staff[0], stMonth).earned);
  const dim = await p2.evaluate(() => daysInMonth(stMonth));
  check(before === Math.round(26000 / dim * 20 * 100) / 100, `${T} salary by calendar days first (${dim})`, before);
  await p2.fill('#sal_base', '26'); await p2.dispatchEvent('#sal_base', 'change'); await sleep(500);
  const after = await p2.evaluate(() => ({ e: staffMonth(D.staff[0], stMonth).earned, base: D.salaryBase[stMonth], txt: main.textContent.includes('÷ 26 working days'), input: $('#sal_base').value }));
  check(after.e === 20000 && after.base === 26 && after.txt && after.input === '26', `${T} working days 26: ₹26,000 ÷ 26 × 20 = ₹20,000`, after);
  check(await p2.evaluate(() => /Days Worked: 20 \/ 26/.test(slipText('st1'))), `${T} salary slip says 20 / 26 days`);
  await flushed(p2); await sleep(1500);
  const p3 = await open(browser, c);
  check(await p3.evaluate(() => (D.salaryBase || {})[stMonth] === 26 && staffMonth(D.staff[0], stMonth).earned === 20000), `${T} working days kept after a reload`);
  await p3.evaluate(() => { go('staff'); }); await sleep(400);
  await p3.evaluate(() => setSalaryBase('')); await sleep(300);
  check(await p3.evaluate(() => !(stMonth in (D.salaryBase || {})) && $('#sal_base').value === String(daysInMonth(stMonth))), `${T} "use all days" goes back to the calendar month`);

  // ---------- WhatsApp without a balance ----------
  // calls made by the counter page itself (signed in as a manager)
  const pagePost = (pth, body) => p3.evaluate(async ([pth, body]) => {
    if(!window.__tok){ const j = await (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '2468' }) })).json(); window.__tok = j.token; }
    const r = await fetch(pth, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Setu-Token': window.__tok || '' }, body: JSON.stringify(body) });
    return [r.status, await r.json().catch(() => ({}))];
  }, [pth, body]);
  const credits = await p3.evaluate(() => D.settings.waCredits);
  const s0 = waSent;
  const r1 = await p3.evaluate(() => waSend('9876500011', 'Hello at zero balance'));
  check(credits === 0 && r1.ok !== false && !/INSUFFICIENT/.test(JSON.stringify(r1)) && waSent === s0 + 1, `${T} WhatsApp sends at 0 credits (no recharge needed)`, { credits, r1, sent: waSent - s0 });
  const [cs, cj] = await pagePost('/api/wa/send', { phone: '9876500012', text: 'Counter at zero' });
  check(cs === 200 && cj.ok !== false && waSent === s0 + 2, `${T} counter /api/wa/send at 0 credits: sent`, [cs, cj]);
  check(await p3.evaluate(() => !document.querySelector('#wa-tab-btn-rech') && typeof openWaModal === 'function'), `${T} no "Message Credits & Recharge" tab`);
  // Super Admin switched WhatsApp off
  await p3.evaluate(() => { D.saas.features.whatsapp = false; save(); }); await flushed(p3); await sleep(1500);
  const r2 = await p3.evaluate(() => waSend('9876500011', 'Should not go'));
  const [cs2, cj2] = await pagePost('/api/wa/send', { phone: '9876500012', text: 'Should not go' });
  check(r2.ok === false && /MODULE_DISABLED/.test(r2.error) && cs2 === 403 && cj2.error === 'MODULE_DISABLED' && waSent === s0 + 2, `${T} Super Admin switch off: nothing sent (page and counter)`, { r2, cs2, cj2 });
  const errs = [page, p2, p3].flatMap(p => p.errs);
  check(errs.length === 0, `${T} no page errors`, errs.slice(0, 3));
  await Promise.all([page, p2, p3].map(p => p.context().close()));
}

// Cloud (Worker): sending needs only the WhatsApp feature, not a balance
async function cloud(){
  if(!fs.existsSync(WRANGLER)){ if(process.env.SETU_REQUIRE_WRANGLER){ check(false, '[cloud] wrangler missing (npm ci in cloud/)'); } else console.log('SKIP cloud part: cloud/node_modules missing'); return; }
  const PORT = await freePort(), WB = `http://127.0.0.1:${PORT}`, ADM = { 'X-Setu-Admin': ADMIN_KEY };
  const persist = fs.mkdtempSync(path.join(TMP, 'wr-'));
  const w = spawn(WRANGLER, ['dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persist, '--var', 'ADMIN_KEY:' + ADMIN_KEY],
    { cwd: CLOUD, stdio: 'ignore', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } }); procs.push(w);
  await waitUp(WB + '/api/ping');
  const [s0, h] = await post(WB, '/api/admin/create', { name: 'Cloud WA', owner: 'Owner', phone: '9876500088', businessType: 'restaurant', days: 30, paid: true, password: 'Cloud#Wa2026', mustChange: false }, ADM);
  check(s0 === 200, '[cloud] synthetic hotel created', s0);
  await post(WB, '/api/admin/hotel', { code: h.code, update: { waCredits: 0 } }, ADM);
  const [ls, lj] = await post(WB, '/api/hotel/login', { hotelId: h.code, password: 'Cloud#Wa2026' });
  const auth = { 'X-Setu-Hotel': h.code, 'X-Setu-Token': lj.token || '', Authorization: 'Bearer ' + (lj.token || '') };
  const [a, aj] = await post(WB, '/api/wa/send', { phone: '9876500013', text: 'Cloud at zero' }, auth);
  check(ls === 200 && ![400, 401, 402, 403].includes(a) && !/balance|recharge/i.test(JSON.stringify(aj)), '[cloud] /api/wa/send at 0 credits is not refused for balance', [a, aj]);
  const [hs, hj] = await post(WB, '/api/admin/hotel', { code: h.code }, ADM);
  await post(WB, '/api/admin/hotel', { code: h.code, update: { overrides: { ...((hj.config || {}).overrides || {}), whatsapp: false } } }, ADM);
  const [b, bj] = await post(WB, '/api/wa/send', { phone: '9876500013', text: 'Cloud switched off' }, auth);
  check(b === 403 && /not enabled/i.test(bj.error || ''), '[cloud] Super Admin switched WhatsApp off: refused', [b, bj]);
  const admin = fs.readFileSync(path.join(CLOUD, 'static', 'admin.html'), 'utf8');
  check(!/addWaCredits|Recharge WA|WhatsApp Message Credits/.test(admin), '[cloud] Super Admin page: no credits / recharge');
  // the real Super Admin page loads, and its WhatsApp Allow / Stop switches the hotel back on
  const ctx = await BROWSER.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  await ctx.addInitScript(k => { try{ sessionStorage.setItem('setu_admin', k); }catch(e){} }, ADMIN_KEY);
  const adm = await ctx.newPage(); const aerr = []; adm.on('pageerror', e => aerr.push(String(e)));
  await adm.goto(WB + '/admin.html', { waitUntil: 'domcontentloaded' });
  const up = await adm.waitForFunction(() => typeof waPermAsk === 'function' && typeof META !== 'undefined' && META && typeof HOTELS !== 'undefined' && HOTELS.length, null, { timeout: 30000 }).then(() => true, () => false);
  check(up && !aerr.length, '[cloud] Super Admin page loads (no script error)', aerr.slice(0, 2));
  if(up){
    adm.evaluate(c => waPermAsk(c), h.code).catch(() => {});
    await adm.waitForSelector('#ask-ok', { timeout: 15000 }); const title = await adm.textContent('#abox h2'); await adm.click('#ask-ok'); await sleep(2500);
    const [, hj2] = await post(WB, '/api/admin/hotel', { code: h.code }, ADM);
    check(/Allow WhatsApp/.test(title) && hj2.features && hj2.features.whatsapp === true, '[cloud] Super Admin "Allow WhatsApp" turns it back on', { title, wa: hj2.features && hj2.features.whatsapp });
  }
  await ctx.close();
}

let WAURL = '', BROWSER = null;
(async () => {
  await new Promise(r => fakeWa.listen(0, '127.0.0.1', r)); WAURL = `http://127.0.0.1:${fakeWa.address().port}`;
  const browser = BROWSER = await chromium.launch();
  try{
    for(const engine of ['json', 'sqlite']) await run(browser, engine);
    await cloud();
  }catch(e){ console.log('FAIL crashed:', e.stack || e); failed++; }
  finally{ await browser.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); fakeWa.close(); }
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
  process.exit(failed ? 1 : 0);
})();
