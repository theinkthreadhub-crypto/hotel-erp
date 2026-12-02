/**
 * Module audit (owner request 02-12-2026: "koi module unnecessary / duplicate / galat jagah to nahi"):
 *  - every sidebar module opens; one shortcut key per module; no module listed twice
 *  - Floor Map buttons (go('tables')) open the Billing Desk table plan; Masters → Dining Tables opens the tables list
 *  - Cash Counter + Cashier Shifts = one module (two tabs); a shift close can use the day's note count
 *  - Reports & Tally Export + WhatsApp Reports live inside Reports & Analytics (old addresses still open)
 *  - Zomato / Swiggy payouts only in Settlement (now under Accounts & GST); "Zomato & Swiggy Orders"; "HoReCa One License"
 *  - staff "allowed screens" saved with an old screen still work
 * Real counter (both storage engines), Chromium, synthetic hotel, no internet.
 *   node tests/module_audit_e2e.cjs
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 300)}`); if(!ok) failed++; };

function db(){
  const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10), today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const bills = Array.from({ length: 6 }, (_, i) => ({ id: 'b' + i, no: i + 1, date: today, time: '12:0' + i, items: [{ id: 'm1', name: 'Thali', price: 150, qty: 2 }], sub: 300, total: 300, mode: i % 2 ? 'UPI' : 'Cash', type: 'Dine-in', table: 'T-1' }));
  return { version: 3, savedAt: 1, data: { settings: { name: 'Audit Hotel', hotelId: 'AUDIT001', tables: ['T-1', 'T-2', 'Parcel'] }, auth: { hotelId: 'AUDIT001', isRegistered: true },
    staff: [{ id: 'st1', name: 'Ravi', access: 'cashier', pin: '5813', perms: ['bill', 'sessions'] }, { id: 'st2', name: 'Mona', access: 'cashier', pin: '7391', perms: ['bill', 'cash'] }],
    menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }], bills, kots: [], txns: [], cnotes: [], kaccha: {}, cash: {}, sessions: [], stock: [{ id: 's1', name: 'Rice', unit: 'kg', qty: 10 }], seq: { bill: 6, kot: 0 },
    subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now(), isLifetime: true } } };
}
async function counter(engine){
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-audit-' + engine + '-'));
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify(db()));
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: 'http://127.0.0.1:9', SETU_BACKUP: 'off' };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  const p = spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env }); procs.push(p);
  for(let i = 0; i < 160; i++){ try{ if((await fetch(U + '/api/ping')).ok) break; }catch(e){} await sleep(500); }
  return { U, p, key: fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim() };
}
const as = (page, user) => page.evaluate(u => { activeUser = { ...u, time: Date.now() }; $('#login-screen').style.display = 'none'; go('gateway', true); }, user);
const OWNER = { name: 'Owner', role: 'admin', access: 'manager', hotelId: 'AUDIT001' };

async function run(browser, engine){
  const c = await counter(engine);
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage();
  const errs = [], dialogs = []; page.on('pageerror', e => errs.push(e.message)); page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(`${c.U}/hotel_erp.html#launch=${c.key}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof go === 'function' && SRV.on, null, { timeout: 30000 }); await sleep(2000);
  await as(page, OWNER);
  const T = `[${engine}]`;

  // ---------- menu shape ----------
  const shape = await page.evaluate(() => {
    const keys = MENU.map(m => m[0]), ids = MENU.map(m => m[2]);
    drawSide();
    const side = [...document.querySelectorAll('#side .nav-item, nav .nav-item, .nav-item')].map(b => (b.getAttribute('onclick') || '').match(/go\('([^']+)'\)/)).filter(Boolean).map(m => m[1]);
    const grp = id => (MENU.find(m => m[2] === id) || [])[3];
    const label = id => (MENU.find(m => m[2] === id) || [])[1];
    return { dupKeys: keys.filter((k, i) => keys.indexOf(k) !== i), dupIds: ids.filter((k, i) => ids.indexOf(k) !== i), sideDup: side.filter((k, i) => side.indexOf(k) !== i),
      inMenu: ['sessions', 'reports', 'wa-reports'].filter(x => ids.includes(x)), settlement: grp('settlement'), online: label('online'), license: label('license'), cash: label('cash'), n: MENU.length };
  });
  check(!shape.dupKeys.length && !shape.dupIds.length, `${T} every module has its own shortcut key and appears once in the menu`, shape);
  check(!shape.sideDup.length, `${T} sidebar lists no module twice (Stock Items / Suppliers only under Purchase & Stock)`, shape.sideDup);
  check(!shape.inMenu.length, `${T} merged modules are not separate menu entries (Cashier Shifts, Tally Export, WhatsApp Reports)`, shape.inMenu);
  check(shape.settlement === 'Accounts & GST' && shape.online === 'Zomato & Swiggy Orders' && shape.license === 'HoReCa One License' && shape.cash === 'Cash Counter & Shifts',
    `${T} Settlement under Accounts & GST; names: Zomato & Swiggy Orders, HoReCa One License, Cash Counter & Shifts`, shape);

  // ---------- every module (and every old address) opens ----------
  const opened = await page.evaluate(async () => {
    const out = [];
    for(const id of [...MENU.map(m => m[2]), 'gateway', 'sessions', 'reports', 'wa-reports', 'wareports', 'tables', 'masters']){
      try{ go(id, true); }catch(e){ out.push([id, 'throw ' + e.message]); continue; }
      await new Promise(r => setTimeout(r, 350));
      if(/could not open/.test(document.getElementById('main').innerText)) out.push([id, 'could not open']);
      try{ closeModal(); }catch(e){}
    }
    return out;
  });
  check(!opened.length, `${T} all modules and old addresses open without "could not open"`, opened);

  // ---------- Floor Map / tables ----------
  const floor = await page.evaluate(async () => { go('tables'); await new Promise(r => setTimeout(r, 500)); return { cur, err: /could not open/.test(main.innerText), table: /Table/i.test(main.innerText) }; });
  check(floor.cur === 'bill' && !floor.err, `${T} "View Floor Map" / "Floor [T]" (go('tables')) opens the Billing Desk table plan`, floor);
  const mt = await page.evaluate(async () => { go('masters-tables', true); await new Promise(r => setTimeout(r, 1200)); const c = document.getElementById('ls-tables-card'); const r = c && c.getBoundingClientRect();
    return { card: !!c, inView: !!r && r.top >= -5 && r.top < innerHeight * 0.6, text: c ? c.innerText.slice(0, 60) : '' }; });
  check(mt.card && mt.inView && /Dining Tables/.test(mt.text), `${T} Masters → Dining Tables & Areas opens at the tables list`, mt);

  // ---------- shortcut keys on the dashboard ----------
  const keys = {};
  for(const [k, want] of [['c', 'cash'], ['0', 'lists'], ['f', 'masters-tables'], ['r', 'customers'], ['t', 'kitchen'], ['5', 'analytics']]){
    await page.evaluate(() => { try{ closeModal(); }catch(e){} go('gateway', true); document.activeElement && document.activeElement.blur && document.activeElement.blur(); });
    await sleep(300); await page.keyboard.press(k); await sleep(500);
    keys[k] = await page.evaluate(() => cur);
    if(keys[k] !== want) keys[k] += ' (want ' + want + ')';
  }
  await page.evaluate(() => { document.body.classList.remove('kitchen-mode'); go('gateway', true); });
  check(Object.values(keys).every(v => !/want/.test(v)), `${T} keys: C = Cash Counter, 0 = Categories, F = Dining Tables, R = Customers, T = Kitchen, 5 = Reports`, keys);

  // ---------- Cash Counter & Shifts ----------
  let cs = await page.evaluate(async () => { go('cash', true); await new Promise(r => setTimeout(r, 400));
    const tabs = [...main.querySelectorAll('.cash-tabs .cat')].map(b => b.textContent.trim());
    [...main.querySelectorAll('.cash-tabs .cat')][1].click(); await new Promise(r => setTimeout(r, 400));
    const side = document.querySelector('.nav-item.active');
    return { tabs, cur, shiftsTitle: /Cashier Shift/.test(main.innerText), tabs2: main.querySelectorAll('.cash-tabs .cat.on').length, active: side ? side.textContent.trim() : '' }; });
  check(cs.tabs.join() === 'Day Cash Count,Cashier Shifts' && cs.cur === 'sessions' && cs.shiftsTitle && cs.tabs2 === 1,
    `${T} Cash Counter & Shifts: one module, tabs "Day Cash Count" + "Cashier Shifts"`, cs);
  // a day note count, then a shift: the close box offers that count
  const sh = await page.evaluate(async () => {
    D.cash[today()] = { opening: 0, den: { 500: 2, 100: 3 } }; save();
    go('sessions', true); await new Promise(r => setTimeout(r, 300));
    openSessionModal(); await new Promise(r => setTimeout(r, 300));
    if($('#ses_open_cash')) $('#ses_open_cash').value = 200;
    startSession(); await new Promise(r => setTimeout(r, 400));
    const open = (D.sessions || []).find(x => x.status === 'open');
    if(open) closeSessionModal(open.id);
    await new Promise(r => setTimeout(r, 400));
    const b = [...document.querySelectorAll('button')].find(x => /Use today's note count/.test(x.textContent));
    if(b) b.click();
    return { open: !!open, btn: b ? b.textContent : '', val: $('#ses_close_cash') ? $('#ses_close_cash').value : null };
  });
  check(sh.open && /1,300|1300/.test(sh.btn) && +sh.val === 1300, `${T} closing a shift: "Use today's note count" fills the Cash Counter total (₹1,300)`, sh);
  await page.evaluate(() => { try{ closeModal(); }catch(e){} });
  cs = await page.evaluate(async () => { go('cash', true); await new Promise(r => setTimeout(r, 400)); return /Cashier shifts on this day: 1/.test(main.innerText); });
  check(cs, `${T} Day Cash Count shows the day's shifts and their difference`, cs);

  // ---------- Reports & Analytics: one home ----------
  const rp = await page.evaluate(async () => { go('analytics', true); await new Promise(r => setTimeout(r, 400));
    const tiles = [...main.querySelectorAll('.an-tile')].map(b => b.textContent);
    const has = t => tiles.some(x => x.includes(t));
    const r = { tally: has('Tally XML'), wa: has('WhatsApp Reports'), ca: has('Monthly Report') };
    [...main.querySelectorAll('.an-tile')].find(b => /Tally XML/.test(b.textContent)).click(); await new Promise(r => setTimeout(r, 400));
    r.reportsCur = cur; r.back = [...main.querySelectorAll('button')].some(b => /Reports & Analytics/.test(b.textContent));
    r.waTab = [...main.querySelectorAll('button')].some(b => b.textContent.trim() === 'WhatsApp Reports'); r.tallyBtn = /Tally XML Export/.test(main.innerText);
    go('wa-reports', true); await new Promise(r => setTimeout(r, 400)); r.waBack = [...main.querySelectorAll('button')].some(b => /Reports & Analytics/.test(b.textContent));
    r.side = (document.querySelector('.nav-item.active') || {}).textContent || '';
    return r; });
  check(rp.tally && rp.wa && rp.ca && rp.reportsCur === 'reports' && rp.back && !rp.waTab && rp.tallyBtn && rp.waBack && /Reports & Analytics/.test(rp.side),
    `${T} Reports & Analytics holds Tally / Excel / PDF export, WhatsApp Reports and the CA report (no duplicate WhatsApp tab; back button; menu stays on Reports)`, rp);
  const ck = await page.evaluate(async () => { ckOpen(); await new Promise(r => setTimeout(r, 200)); $('#ck_q').value = 'tally'; ckDraw(); const t = $('#ck_r').innerText; closeModal(); return t; });
  check(/Tally/.test(ck), `${T} Ctrl+K search still finds "Tally" export`, ck.slice(0, 120));

  // ---------- Zomato / Swiggy payouts in one place ----------
  const inc = await page.evaluate(async () => { go('income', true); await new Promise(r => setTimeout(r, 300));
    return { heads: [...document.querySelectorAll('#v_head option')].map(o => o.value).filter(Boolean), note: /Zomato\/Swiggy Settlement \(Y\)/.test(main.innerText) }; });
  check(!inc.heads.some(h => /Zomato|Swiggy/.test(h)) && inc.note, `${T} Other Income no longer takes Zomato / Swiggy Settlement (points to Settlement)`, inc);

  // ---------- staff allowed screens saved with the old names ----------
  for(const [st, want] of [['st1', 'cash'], ['st2', 'sessions']]){
    const r = await page.evaluate(async ([st, want]) => {
      const s = D.staff.find(x => x.id === st); activeUser = { name: s.name, role: 'cashier', access: 'cashier', staffId: st, time: Date.now() };
      // the sidebar shows Cash Counter & Shifts to this staff member (same rule drawSide uses)
      const inSide = screenOn('cash') && permHas('cash');
      go(want); await new Promise(r => setTimeout(r, 400));
      const askedPin = !!document.querySelector('#modal') && getComputedStyle(document.querySelector('#modal')).display !== 'none' && /Manager/i.test(document.querySelector('#modal').innerText);
      try{ closeModal(); }catch(e){}
      return { cur, askedPin, inSide };
    }, [st, want]);
    check(r.cur === want && !r.askedPin && r.inSide, `${T} staff allowed "${st === 'st1' ? 'sessions' : 'cash'}" (old setting) opens ${want} without Manager PIN and sees Cash Counter & Shifts`, r);
  }
  await as(page, OWNER);
  check(!errs.length && !dialogs.length, `${T} no page errors, no browser popups`, [...errs, ...dialogs].slice(0, 4));
  await page.context().close(); c.p.kill('SIGKILL');
}

(async () => {
  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  try{ for(const e of (process.env.ENGINES || 'json,sqlite').split(',')) await run(browser, e); }
  finally{ await browser.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); }
  console.log(failed ? `\nMODULE AUDIT: ${failed} FAILED` : '\nMODULE AUDIT: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); procs.forEach(p => { try{ p.kill(); }catch(x){} }); process.exit(1); });
