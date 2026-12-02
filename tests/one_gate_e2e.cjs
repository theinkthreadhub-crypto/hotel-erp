/**
 * One sign-in (owner request 02-12-2026): Hotel ID + owner password / PIN on one screen, the same after log out; a new
 * Main Counter without internet can be set up for a Hotel ID made in Super Admin and joins it when the internet comes.
 * Also BUG-0046: an owner sign-in on a counter that already holds the hotel never replaces its data with the cloud copy.
 * Real counter on both engines, local Worker, Chromium, synthetic hotels only.
 *   node tests/one_gate_e2e.cjs
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..'), CLOUD = path.join(ROOT, 'cloud');
const WRANGLER = path.join(CLOUD, 'node_modules', '.bin', 'wrangler');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const ADMIN_KEY = 'synthetic-local-only-' + Math.random().toString(16).slice(2, 10);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-onegate-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 300)}`); if(!ok) failed++; };
async function waitUp(url){ for(let i = 0; i < 160; i++){ try{ const r = await fetch(url); if(r.status < 500) return; }catch(e){} await sleep(500); } throw new Error('did not start: ' + url); }
async function post(base, p, body, headers = {}){ const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json().catch(() => ({}))]; }
const ADM = { 'X-Setu-Admin': ADMIN_KEY };
const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
// A new Main Counter: licence and a menu, no hotel yet
const freshDb = () => ({ version: 3, savedAt: 1, data: { settings: { name: '', tables: ['T-1'] }, auth: {}, staff: [],
  menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }], bills: [], kots: [], txns: [], cnotes: [], kaccha: {}, cash: {}, stock: [], seq: { bill: 0, kot: 0 },
  subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now() } } });

async function counter(DIR, engine, cloudUrl){
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: cloudUrl, SETU_BACKUP: 'off' };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  const p = spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env }); procs.push(p);
  await waitUp(U + '/api/ping');
  return { U, p, key: fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim() };
}
async function openPage(browser, c, dialogs){
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' })).newPage();
  page.errs = []; page.on('pageerror', e => page.errs.push(e.message)); page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(`${c.U}/hotel_erp.html#launch=${c.key}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof handleGate2Submit === 'function' && typeof SRV === 'object' && SRV.on, null, { timeout: 30000 });
  await page.waitForTimeout(2000);
  return page;
}
const screen = page => page.evaluate(() => {
  const vis = id => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none' && e.offsetParent !== null; };
  return { login: getComputedStyle(document.getElementById('login-screen')).display !== 'none', card: vis('login-view-gate2'), gate1: vis('login-view-gate1'), welcome: vis('login-view-welcome'),
    hotelField: vis('og-hotel-row'), tabs: [...document.querySelectorAll('.role-tabs')].some(e => e.offsetParent !== null), text: (document.getElementById('login-view-gate2') || {}).innerText || '' };
});
async function signIn(page, hotel, pass, acceptConfirm){
  await page.evaluate(([hotel, pass]) => { if($('#og-hotel-row').style.display !== 'none') $('#og_hotel').value = hotel; $('#gate2_pin').value = pass; handleGate2Submit(new Event('submit')); }, [hotel, pass]);
  for(let i = 0; i < 40; i++){
    await sleep(500);
    if(acceptConfirm) await page.evaluate(() => { const d = document.getElementById('ui-dlg'); if(d && d.classList.contains('open')) document.getElementById('ui-dlg-yes').click(); });
    const st = await page.evaluate(() => ({ user: activeUser && activeUser.name, role: activeUser && activeUser.role, err: getComputedStyle(document.getElementById('gate2_err')).display !== 'none' ? document.getElementById('gate2_err').textContent : '',
      dbg: (document.getElementById('exist_pull_err') || {}).textContent || '', dlg: (document.getElementById('ui-dlg') || {}).className || '', local: SRV.local, on: SRV.on, g2: $('#login-view-gate2').style.display, ex: $('#login-view-welcome').style.display }));
    if(st.user || st.err) return st;
  }
  return {};
}
const logout = page => page.evaluate(async () => { const p = logoutStaff(); await new Promise(r => setTimeout(r, 300)); document.getElementById('ui-dlg-yes').click(); await p; await new Promise(r => setTimeout(r, 500)); });
const makeBill = (page, tag) => page.evaluate(async tag => { if(isModal()) closeModal(); go('bill'); await new Promise(r => setTimeout(r, 400));
  B = newB('', 'Takeaway'); B.table = 'Takeaway'; addItem('m1'); B.mode = 'Cash'; B.idemKey = 'idem_' + tag; finalizePakkaBill(); await new Promise(r => setTimeout(r, 600)); return D.bills.length; }, tag);

async function run(browser, WB, engine){
  const [, h] = await post(WB, '/api/admin/create', { name: 'One Gate ' + engine, owner: 'Owner', phone: '9876500111', businessType: 'restaurant', days: 30, paid: true, password: 'Gate#One2026', mustChange: false }, ADM);
  const [, h2] = await post(WB, '/api/admin/create', { name: 'Other Hotel ' + engine, owner: 'Owner', phone: '9876500112', businessType: 'restaurant', days: 30, paid: true, password: 'Gate#Two2026', mustChange: false }, ADM);
  const dialogs = [];
  // ---------- 1. New counter with internet: one screen, Hotel ID + owner password ----------
  const DIR = fs.mkdtempSync(path.join(TMP, engine + '-a-'));
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify(freshDb()));
  let c = await counter(DIR, engine, WB);
  let page = await openPage(browser, c, dialogs);
  let sc = await screen(page);
  check(sc.login && sc.card && !sc.gate1 && !sc.welcome && sc.hotelField && !sc.tabs && !/Hotel Master Settings|GATE 2/.test(sc.text),
    `[${engine}] one sign-in screen: Hotel ID + password / PIN (no Gate 1 / Gate 2, no role tabs)`, sc);
  let st = await signIn(page, h.code, 'Gate#One2026');
  check(st.user && st.role === 'admin', `[${engine}] Hotel ID + owner password signs in (new PC, internet on)`, st);
  await sleep(4000);
  let cl = await page.evaluate(async () => (await srvFetch('/api/cloud')).json());
  check(cl.configured && cl.hotel === h.code, `[${engine}] this PC joined that Hotel ID on the cloud (no new hotel made)`, { hotel: cl.hotel, configured: cl.configured });
  // Staff with a PIN, a bill
  await page.evaluate(() => { D.staff = [{ id: 'c1', name: 'Cashier Ram', access: 'cashier', pin: '5826' }]; save(); }); await sleep(1500);
  const n1 = await makeBill(page, engine + '1');
  await page.evaluate(() => srvFlush(15000)); await sleep(6000);
  // Log out: the same screen, Hotel ID remembered (only password / PIN)
  await logout(page);
  sc = await screen(page);
  check(sc.login && sc.card && !sc.hotelField && !sc.gate1, `[${engine}] log out shows the same screen; the Hotel ID is remembered`, sc);
  st = await signIn(page, '', '5826');
  check(st.user === 'Cashier Ram' && st.role === 'cashier', `[${engine}] a cashier signs in with the PIN only (role from the PIN)`, st);
  await logout(page);
  // BUG-0046: the owner signs in again on this PC; its data stays (no restore from the cloud), sync key unchanged
  const before = await page.evaluate(() => D.bills.length);
  st = await signIn(page, '', 'Gate#One2026');
  const [s1] = await post(c.U, '/api/hotel/login', { hotelId: h.code, username: 'owner', password: 'Gate#One2026' });
  await sleep(6000);
  const after = await page.evaluate(async () => { await srvInitData(); return D.bills.length; });
  const ver = await fetch(WB + '/api/version', { headers: { 'X-Setu-Hotel': h.code, 'X-Setu-Sync': h.syncKey } });
  check(st.role === 'admin' && s1 === 200 && after === before && before === n1 && ver.status === 200, `[${engine}] owner sign-in again keeps this PC's bills and the cloud sync key`, { before, after, syncKey: ver.status });
  // A PC with this hotel's data never takes over another hotel
  const [s2, j2] = await post(c.U, '/api/hotel/login', { hotelId: h2.code, username: 'owner', password: 'Gate#Two2026' });
  check(s2 === 409 && j2.code === 'OTHER_HOTEL', `[${engine}] signing in to another Hotel ID on this PC is refused (data not mixed)`, [s2, j2.error]);
  check(page.errs.length === 0, `[${engine}] no page errors (1)`, page.errs.slice(0, 3));
  await page.context().close(); c.p.kill('SIGKILL'); await sleep(500);

  // ---------- 2. New counter WITHOUT internet: offline setup, joins the same Hotel ID later ----------
  const [, h3] = await post(WB, '/api/admin/create', { name: 'Offline Start ' + engine, owner: 'Owner', phone: '9876500113', businessType: 'restaurant', days: 30, paid: true, password: 'Off#Line2026', mustChange: false }, ADM);
  const DIR2 = fs.mkdtempSync(path.join(TMP, engine + '-b-'));
  fs.writeFileSync(path.join(DIR2, 'setu-db.json'), JSON.stringify(freshDb()));
  c = await counter(DIR2, engine, 'http://127.0.0.1:9');   // no internet
  page = await openPage(browser, c, dialogs);
  st = await signIn(page, h3.code, 'Off#Line2026', true);
  check(st.user && st.role === 'admin', `[${engine}] no internet: "Set up offline" with the Hotel ID + owner password starts billing`, st);
  const n2 = await makeBill(page, engine + 'off');
  let hid = await page.evaluate(async () => { const j = await (await srvFetch('/api/db')).json(); return [j.data.settings.hotelId, j.data.settings.pendingCloudLink]; });
  check(hid[0] === h3.code && hid[1] === h3.code && n2 >= 1, `[${engine}] the PC keeps Hotel ID ${h3.code} and waits to join it`, hid);
  await page.context().close(); c.p.kill('SIGKILL'); await sleep(500);
  // Internet comes back (same PC): no new hotel by itself; the owner signs in once → joins Hotel ID h3, bills go up
  c = await counter(DIR2, engine, WB);
  page = await openPage(browser, c, dialogs);
  await sleep(4000);
  cl = await page.evaluate(async () => (await srvFetch('/api/cloud')).json());
  // (this test PC has no licence key, so the auto-join stops at "nolicense"; with a licence it says "pendinglogin")
  check(!cl.configured && cl.auto && ['pendinglogin', 'nolicense'].includes(cl.auto.state) && cl.auto.state !== 'joined', `[${engine}] before the owner signs in, the PC does not make a new hotel (waits for Hotel ID)`, { configured: cl.configured, auto: cl.auto });
  st = await signIn(page, '', 'Off#Line2026');
  let joined = null;
  for(let i = 0; i < 30; i++){ await sleep(1500); joined = await page.evaluate(async () => (await srvFetch('/api/cloud')).json()); if(joined.configured && joined.ok === true) break; }
  check(st.role === 'admin' && joined.configured && joined.hotel === h3.code, `[${engine}] owner sign-in with internet joins Hotel ID ${h3.code} on the cloud`, { hotel: joined.hotel, ok: joined.ok });
  await page.evaluate(() => srvFlush(15000)); await sleep(8000);
  const [, own] = await post(WB, '/api/login', { pin: 'Off#Line2026' }, { 'X-Setu-Hotel': h3.code });
  let cloudBills = 0;
  for(let i = 0; i < 20; i++){
    const db = await (await fetch(WB + '/api/db', { headers: { 'X-Setu-Hotel': h3.code, 'X-Setu-Token': own.token } })).json();
    cloudBills = ((db.data || {}).bills || []).filter(b => /^idem_.*off$/.test(b.idemKey || '')).length + ((db.webBills || []).length ? 0 : 0);
    if(engine === 'sqlite'){ const ss = await (await fetch(WB + '/api/sync/state', { headers: { 'X-Setu-Hotel': h3.code, 'X-Setu-Sync': h.syncKey } })).json().catch(() => ({})); }
    if(cloudBills >= 1) break; await sleep(2000);
  }
  check(cloudBills >= 1, `[${engine}] the bill made offline is on the cloud of Hotel ID ${h3.code}`, { cloudBills });
  check(dialogs.length === 0 && page.errs.length === 0, `[${engine}] no browser popups, no page errors`, [...dialogs, ...page.errs].slice(0, 3));
  await page.context().close(); c.p.kill('SIGKILL');
}

(async () => {
  if(!fs.existsSync(WRANGLER)){
    if(process.env.SETU_REQUIRE_WRANGLER === '1') throw new Error('SETU_REQUIRE_WRANGLER=1 but wrangler is missing');
    console.log('SKIPPED (not passed): cloud/node_modules missing'); return;
  }
  execFileSync('node', ['scripts/copy-assets.mjs'], { cwd: CLOUD, stdio: 'ignore' });
  const wport = await freePort(), WB = `http://127.0.0.1:${wport}`;
  procs.push(spawn(WRANGLER, ['dev', '--local', '--port', String(wport), '--ip', '127.0.0.1', '--log-level', 'error', '--persist-to', path.join(TMP, 'state'), '--var', `ADMIN_KEY:${ADMIN_KEY}`], { cwd: CLOUD, stdio: 'ignore' }));
  await waitUp(WB + '/api/ping');
  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  try{ for(const e of (process.env.ENGINES || 'json,sqlite').split(',')) await run(browser, WB, e); }
  finally{ await browser.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); }
  console.log(failed ? `\nONE SIGN-IN: ${failed} FAILED` : '\nONE SIGN-IN: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); procs.forEach(p => { try{ p.kill(); }catch(x){} }); process.exit(1); });
