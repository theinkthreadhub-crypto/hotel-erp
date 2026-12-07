/**
 * Owner request 02-12-2026:
 *  1. Website: "PC Installer Download" link (Setu-POS-Setup.exe) instead of "Install PC App"; never shown in the desktop app.
 *  2. Sign in with the mobile number + password (the Hotel ID way keeps working); two hotels on one number → "which hotel?";
 *     the device remembers the hotel; staff use their PIN; offline set-up still by Hotel ID.
 *  3. Super Admin form: mobile required (duplicate → warning, "Create anyway"), Gmail optional, password min 4 (no other
 *     rule), "client sets own password at first sign-in" ON / OFF, Hotel ID made automatically.
 * Local Worker (wrangler dev), real counter on both engines, Chromium. Synthetic hotels only.
 *   node tests/mobile_login_e2e.cjs
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..'), CLOUD = path.join(ROOT, 'cloud');
const WRANGLER = path.join(CLOUD, 'node_modules', '.bin', 'wrangler');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const ADMIN_KEY = 'synthetic-local-only-' + Math.random().toString(16).slice(2, 10);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-mobile-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 300)}`); if(!ok) failed++; };
async function waitUp(url){ for(let i = 0; i < 160; i++){ try{ const r = await fetch(url); if(r.status < 500) return; }catch(e){} await sleep(500); } throw new Error('did not start: ' + url); }
async function post(base, p, body, headers = {}){ const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json().catch(() => ({}))]; }
const ADM = { 'X-Setu-Admin': ADMIN_KEY };
const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
const freshDb = () => ({ version: 3, savedAt: 1, data: { settings: { name: '', tables: ['T-1'] }, auth: {}, staff: [],
  menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }], bills: [], kots: [], txns: [], cnotes: [], kaccha: {}, cash: {}, stock: [], seq: { bill: 0, kot: 0 },
  subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now() } } });
const login = (WB, hotelId, password, extra = {}) => post(WB, '/api/hotel/login', { hotelId, username: 'owner', password, ...extra });
const mk = (WB, o) => post(WB, '/api/admin/create', { owner: 'Owner', businessType: 'restaurant', days: 30, paid: true, ...o }, ADM);

async function api(WB){
  // ---------- Super Admin create rules ----------
  let [s, j] = await mk(WB, { name: 'Short Pw', phone: '9811100001', password: '123', mustChange: false, checkPhone: true });
  check(s === 400 && /at least 4/.test(j.error || ''), 'password of 3 characters is refused (min 4)', [s, j.error]);
  [s, j] = await mk(WB, { name: 'Sharma Dhaba', phone: '9811100001', password: '1111', mustChange: false, checkPhone: true });
  const A = j;
  check(s === 200 && /^[A-Z]{2,5}\d{3,5}$/.test(j.code || '') && j.mustChange === false, 'password "1111" (4, simple) is accepted; Hotel ID made automatically', [s, j.code, j.error]);
  [s, j] = await mk(WB, { name: 'Sharma Cafe', phone: '9811100001', password: 'cafe99', mustChange: false, checkPhone: true });
  check(s === 409 && j.code === 'PHONE_IN_USE' && (j.hotels || []).some(h => h.code === A.code), 'same mobile again: warning PHONE_IN_USE with the hotel already on it (nothing made)', [s, j.code, j.hotels]);
  const [, list0] = await post(WB, '/api/admin/hotels', {}, ADM);
  check(!((list0.hotels || []).some(h => h.name === 'Sharma Cafe')), 'the refused hotel was not created', (list0.hotels || []).length);
  [s, j] = await mk(WB, { name: 'Sharma Cafe', phone: '9811100001', password: 'cafe99', mustChange: false, checkPhone: true, allowDuplicatePhone: true });
  const B = j;
  check(s === 200 && j.code && j.code !== A.code, '"Create anyway": a second hotel on the same mobile', [s, j.code]);
  [s, j] = await mk(WB, { name: 'Twin Pw', phone: '9811100001', password: '1111', mustChange: false, checkPhone: true, allowDuplicatePhone: true });
  const C = j;
  [s, j] = await mk(WB, { name: 'Gupta Bhojnalaya', phone: '9811100002', email: '', mustChange: true, checkPhone: true });
  const G = j;
  check(s === 200 && j.ownerPassword && j.mustChange === true, 'Gmail empty is fine; no password typed → one is generated, ON = change at first sign-in', [s, !!j.ownerPassword, j.mustChange]);
  [s, j] = await mk(WB, { name: 'Verma Rasoi', phone: '9811100003', password: 'verma1', checkPhone: true });
  const V = j;
  check(s === 200 && j.mustChange === true, 'toggle not sent: default ON (typed password is temporary)', [s, j.mustChange]);

  // ---------- sign-in ----------
  [s, j] = await login(WB, A.code, '1111');
  check(s === 200 && j.ok && j.hotelId === A.code, 'Hotel ID + password (4 characters) still signs in, no "too simple" block', [s, j.code || j.error]);
  [s, j] = await login(WB, '9811100001', 'cafe99');
  check(s === 200 && j.ok && j.hotelId === B.code && j.viaPhone, 'mobile + password: the one hotel on that number whose password matches opens', [s, j.hotelId, j.error]);
  [s, j] = await login(WB, '9811100001', '1111');
  const codes = (j.hotels || []).map(h => h.code).sort();
  check(s === 409 && j.code === 'CHOOSE_HOTEL' && codes.join() === [A.code, C.code].sort().join() && !j.token, 'mobile with two hotels on the same password: "which hotel?" list (only hotels that password opens, no token)', [s, j.code, codes]);
  [s, j] = await login(WB, '9811100001', '1111', { chooseHotel: C.code });
  check(s === 200 && j.ok && j.hotelId === C.code && j.token, 'chosen hotel opens', [s, j.hotelId]);
  [s, j] = await login(WB, '+91 98111 00001', 'cafe99');
  check(s === 200 && j.hotelId === B.code, '+91 / spaces in the number work', [s, j.hotelId]);
  [s, j] = await login(WB, '9811100001', 'wrong-pass');
  check(s === 401 && !j.token, 'mobile + wrong password: refused', [s, j.error]);
  [s, j] = await login(WB, '9811199999', '1111');
  check(s === 404 && j.code === 'PHONE_NOT_FOUND', 'unknown mobile: clear message', [s, j.code]);
  [s, j] = await login(WB, '9811100001', '1111', { chooseHotel: B.code });
  check(s === 401 && !j.token, 'choosing a hotel the password does not open: refused', [s]);
  // first sign-in with a temporary password, by mobile
  [s, j] = await login(WB, '9811100002', G.ownerPassword);
  check(s === 403 && j.code === 'MUST_CHANGE_PASSWORD' && j.hotelId === G.code, 'mobile + temporary password: asks for own password (Hotel ID returned)', [s, j.code, j.hotelId]);
  [s, j] = await post(WB, '/api/hotel/password', { hotelId: '9811100002', username: 'owner', password: G.ownerPassword, newPassword: '4321' });
  check(s === 200 && j.ok && j.hotelId === G.code, 'own password "4321" set by mobile (min 4, no other rule)', [s, j.error]);
  [s, j] = await login(WB, '9811100002', '4321');
  check(s === 200 && j.ok, 'mobile + new own password signs in', [s]);
  [s, j] = await post(WB, '/api/hotel/password', { hotelId: V.code, username: 'owner', password: 'verma1', newPassword: 'abc' });
  check(s === 400 && j.code === 'WEAK_NEW_PASSWORD', 'new password of 3 characters refused', [s, j.code]);
  // staff PIN never signs in as owner (with Hotel ID or mobile)
  const [, own] = await post(WB, '/api/login', { pin: 'cafe99' }, { 'X-Setu-Hotel': B.code });
  check(!!own.token, 'owner token for staff set-up', !!own.token);
  return { A, B, C, G, V };
}

async function counter(DIR, engine, cloudUrl){
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: cloudUrl, SETU_BACKUP: 'off' };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  const p = spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env }); procs.push(p);
  await waitUp(U + '/api/ping');
  return { U, p, key: fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim() };
}
async function newPage(browser, url, dialogs, ready){
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' })).newPage();
  page.errs = []; page.on('pageerror', e => page.errs.push(e.message)); page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(ready, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  return page;
}
// Types into the one sign-in card; pick = Hotel ID to choose when the "which hotel?" box opens
async function signIn(page, who, pass, opt = {}){
  await page.evaluate(([who, pass]) => { if($('#og-hotel-row').style.display !== 'none') $('#og_hotel').value = who; $('#gate2_pin').value = pass; handleGate2Submit(new Event('submit')); }, [who, pass]);
  let chooser = null;
  for(let i = 0; i < 40; i++){
    await sleep(500);
    const dlg = await page.evaluate(() => { const d = document.getElementById('ui-dlg'); if(!d || !d.classList.contains('open')) return null;
      return { title: (d.querySelector('#ui-dlg-t') || {}).textContent, picks: [...d.querySelectorAll('.ui-dlg-pick')].map(b => b.textContent) }; });
    if(dlg && dlg.picks.length && opt.pick){
      chooser = dlg;
      await page.evaluate(code => { [...document.querySelectorAll('#ui-dlg .ui-dlg-pick')].find(b => b.textContent.includes(code)).click(); }, opt.pick);
    } else if(dlg && opt.accept) await page.evaluate(() => document.getElementById('ui-dlg-yes').click());
    const st = await page.evaluate(() => ({ user: activeUser && activeUser.name, role: activeUser && activeUser.role, hotel: activeUser && activeUser.hotelId,
      err: getComputedStyle(document.getElementById('gate2_err')).display !== 'none' ? document.getElementById('gate2_err').textContent : '' }));
    if(st.user || st.err) return { ...st, chooser };
  }
  return { chooser };
}
const gate1 = page => page.evaluate(() => { try{ return JSON.parse(localStorage.getItem(GATE1_KEY) || 'null'); }catch(e){ return null; } });
const logout = page => page.evaluate(async () => { const p = logoutStaff(); await new Promise(r => setTimeout(r, 300)); const y = document.getElementById('ui-dlg-yes'); if(y) y.click(); await p; await new Promise(r => setTimeout(r, 500)); });
const hotelRowShown = page => page.evaluate(() => { const r = document.getElementById('og-hotel-row'); return !!r && r.style.display !== 'none' && r.offsetParent !== null; });

async function website(browser, WB, H){
  const dialogs = [];
  const ready = () => typeof SRV === 'object' && SRV.on && SRV.cloud && typeof handleGate2Submit === 'function';
  let page = await newPage(browser, `${WB}/hotel_erp.html`, dialogs, ready);
  const label = await page.evaluate(() => document.querySelector('#og-hotel-row label').textContent);
  check(/Hotel ID or Mobile number/.test(label), 'website sign-in box: "Hotel ID or Mobile number" + password / PIN', label);
  // mobile + password, one hotel matches
  let st = await signIn(page, '9811100001', 'cafe99');
  let g = await gate1(page);
  check(st.role === 'admin' && st.hotel === H.B.code && g && g.hotelId === H.B.code, 'website: mobile + password opens the hotel; device remembers its Hotel ID (not the number)', { st, g });
  const link = await page.evaluate(() => { const a = document.getElementById('pc-installer-link'); document.getElementById('top').classList.add('ssds-show-tools');
    const r = { text: a && a.textContent.trim(), href: a && a.href, shown: !!a && getComputedStyle(a).display !== 'none',
      old: [...document.querySelectorAll('#top button')].some(b => /Install PC App/.test(b.textContent)) };
    document.getElementById('top').classList.remove('ssds-show-tools'); return r; });
  check(link.text === 'PC Installer Download' && /\/download\/Setu-POS-Setup\.exe$/.test(link.href || '') && link.shown && !link.old,
    'website header: "PC Installer Download" link to Setu-POS-Setup.exe ("Install PC App" button gone)', link);
  // The installer file itself is added to the cloud at deploy time (not in a local checkout): checked live after a release
  if(fs.existsSync(path.join(CLOUD, 'public', 'download', 'Setu-POS-Setup.exe'))){
    const dl = await fetch(`${WB}/download/Setu-POS-Setup.exe`, { method: 'HEAD' });
    check(dl.status === 200, 'the installer address serves the file', dl.status);
  } else console.log('NOTE installer file not in this local checkout: /download/Setu-POS-Setup.exe is checked on the live site after deploy');
  // log out → same card, hotel remembered: password only
  await logout(page);
  check(!(await hotelRowShown(page)), 'after log out: hotel remembered, only password / PIN asked', await hotelRowShown(page));
  st = await signIn(page, '', 'cafe99');
  check(st.role === 'admin' && st.hotel === H.B.code, 'remembered hotel: password alone signs in again', st);
  await page.context().close();

  // two hotels on the number with the same password: "which hotel?" box
  page = await newPage(browser, `${WB}/hotel_erp.html`, dialogs, ready);
  st = await signIn(page, '9811100001', '1111', { pick: H.C.code });
  g = await gate1(page);
  check(st.chooser && st.chooser.picks.length === 2 && st.chooser.picks.some(t => t.includes(H.A.code)) && st.chooser.picks.some(t => t.includes(H.C.code)),
    'website: one number, two hotels → branded "Choose your hotel" box lists both', st.chooser);
  check(st.role === 'admin' && st.hotel === H.C.code && g && g.hotelId === H.C.code, 'the chosen hotel opens and is remembered', { hotel: st.hotel, g });
  await page.context().close();

  // first sign-in by mobile with a temporary password → own password card, then signs in
  page = await newPage(browser, `${WB}/hotel_erp.html`, dialogs, ready);
  await page.evaluate(() => { $('#og_hotel').value = '9811100003'; $('#gate2_pin').value = 'verma1'; handleGate2Submit(new Event('submit')); });
  let chg = false;
  for(let i = 0; i < 30 && !chg; i++){ await sleep(500); chg = await page.evaluate(() => { const b = document.getElementById('exist_change_box'); return !!b && b.style.display === 'block'; }); }
  const hidField = await page.evaluate(() => $('#exist_hotel_id').value);
  check(chg && hidField === H.V.code, 'website: mobile + temporary password → "choose your own password" for the right Hotel ID', { chg, hidField });
  await page.evaluate(() => { $('#exist_new_password').value = '7777'; $('#exist_new_password2').value = '7777'; handleUnifiedLogin(null); });
  let u = null;
  for(let i = 0; i < 30 && !u; i++){ await sleep(500); u = await page.evaluate(() => activeUser && activeUser.hotelId); }
  check(u === H.V.code, 'own password "7777" (4 characters) accepted, signed in', u);
  check(dialogs.length === 0 && page.errs.length === 0, 'website: no browser popups, no page errors', [...dialogs, ...page.errs].slice(0, 3));
  await page.context().close();
}

async function onCounter(browser, WB, engine, H){
  const dialogs = [];
  const ready = () => typeof handleGate2Submit === 'function' && typeof SRV === 'object' && SRV.on;
  const DIR = fs.mkdtempSync(path.join(TMP, engine + '-'));
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify(freshDb()));
  let c = await counter(DIR, engine, WB);
  let page = await newPage(browser, `${c.U}/hotel_erp.html#launch=${c.key}`, dialogs, ready);
  const link = await page.evaluate(() => { document.getElementById('top').classList.add('ssds-show-tools'); const a = document.getElementById('pc-installer-link'); updateUserUI(); return !!a && getComputedStyle(a).display !== 'none'; });
  check(!link, `[${engine}] desktop app / main counter: no "PC Installer Download" link`, link);
  let st = await signIn(page, '9811100002', '4321');
  check(st.role === 'admin' && st.hotel === H.G.code, `[${engine}] new counter PC: mobile + owner password signs in to the right Hotel ID`, st);
  let cl = null;
  for(let i = 0; i < 20; i++){ await sleep(1000); cl = await page.evaluate(async () => (await srvFetch('/api/cloud')).json()); if(cl.configured) break; }
  const db = await page.evaluate(async () => (await (await srvFetch('/api/db')).json()).data);
  check(cl.configured && cl.hotel === H.G.code && db.settings.hotelId === H.G.code && db.auth.phone === '9811100002', `[${engine}] the PC joins ${H.G.code} on the cloud and keeps the owner mobile`, { hotel: cl.hotel, hid: db.settings.hotelId, phone: db.auth.phone });
  await page.context().close(); c.p.kill('SIGKILL'); await sleep(800);
  // internet gone: the mobile number of this PC's own hotel still signs in (offline)
  c = await counter(DIR, engine, 'http://127.0.0.1:9');
  const [s1, j1] = await post(c.U, '/api/hotel/login', { hotelId: '9811100002', username: 'owner', password: '4321' });
  check(s1 === 200 && j1.offline && j1.hotelId === H.G.code, `[${engine}] no internet: mobile + password of this PC's hotel signs in offline`, [s1, j1.hotelId, j1.error]);
  const [s2] = await post(c.U, '/api/hotel/login', { hotelId: '9811100001', username: 'owner', password: '1111' });
  check(s2 === 503, `[${engine}] no internet: another hotel's mobile is not found locally`, s2);
  page = await newPage(browser, `${c.U}/hotel_erp.html#launch=${c.key}`, dialogs, ready);
  await page.evaluate(() => { ONE_GATE_EDIT = true; showLoginView('gate2'); });
  st = await signIn(page, '9811100002', '4321');
  check(st.role === 'admin' && st.hotel === H.G.code, `[${engine}] sign-in card offline: own mobile + password works`, st);
  await page.context().close(); c.p.kill('SIGKILL'); await sleep(800);
  // new PC without internet: offline set-up needs the Hotel ID, a mobile number gets a clear message
  const DIR2 = fs.mkdtempSync(path.join(TMP, engine + '-off-'));
  fs.writeFileSync(path.join(DIR2, 'setu-db.json'), JSON.stringify(freshDb()));
  c = await counter(DIR2, engine, 'http://127.0.0.1:9');
  page = await newPage(browser, `${c.U}/hotel_erp.html#launch=${c.key}`, dialogs, ready);
  st = await signIn(page, '9811100003', '7777');
  check(!st.user && /type the Hotel ID/.test(st.err || ''), `[${engine}] new PC offline + mobile: asks for the Hotel ID for offline set-up`, st);
  st = await signIn(page, H.V.code, '7777', { accept: true });
  check(st.role === 'admin' && st.hotel === H.V.code, `[${engine}] new PC offline + Hotel ID: offline set-up still works`, st);
  check(dialogs.length === 0 && page.errs.length === 0, `[${engine}] no browser popups, no page errors`, [...dialogs, ...page.errs].slice(0, 3));
  await page.context().close(); c.p.kill('SIGKILL');
}

async function superAdmin(browser, WB){
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto(`${WB}/admin`, { waitUntil: 'domcontentloaded' });
  await page.fill('#key', ADMIN_KEY); await page.click('#lf button.big');
  await page.waitForSelector('.hc, #main', { timeout: 20000 });
  await page.evaluate(() => show('add')); await page.waitForSelector('#af');
  const form = await page.evaluate(() => ({ email: [...document.querySelectorAll('#af label')].some(l => /Gmail \/ Email \(optional\)/.test(l.textContent)),
    phoneReq: document.querySelector('#af [name=phone]').required, pwMin: document.querySelector('#af [name=password]').minLength,
    must: !!document.querySelector('#a_must') && document.querySelector('#a_must').checked, mustLabel: /Client sets own password at first sign-in/.test(document.querySelector('#af').innerText),
    noHotelIdField: !document.querySelector('#af [name=code], #af [name=hotelId]') }));
  check(form.email && form.phoneReq && form.pwMin === 4 && form.must && form.mustLabel && form.noHotelIdField,
    'Super Admin form: mobile required, Gmail optional, password min 4, "Client sets own password" ON by default, no Hotel ID field (automatic)', form);
  const fill = async (name, phone, pw, mustOn) => {
    await page.fill('#af [name=name]', name); await page.fill('#af [name=owner]', 'Owner ' + name); await page.fill('#af [name=phone]', phone);
    await page.fill('#af [name=password]', pw); await page.setChecked('#a_must', mustOn); await page.click('#af button');
  };
  await fill('Form Hotel One', '9822200001', '2468', false);
  await page.waitForSelector('#logincard', { timeout: 15000 });
  const card = await page.evaluate(() => ({ code: $('#lc_code').textContent, phone: ($('#lc_phone') || {}).textContent, pw: $('#lc_pw').textContent, text: $('#logincard').innerText }));
  check(/^[A-Z]{2,5}\d{3,5}$/.test(card.code) && card.phone === '9822200001' && card.pw === '2468' && /The owner keeps this password/.test(card.text) && !/Temporary password/.test(card.text),
    'form (toggle OFF, password "2468"): Login Card with auto Hotel ID + mobile, password kept', card);
  let [s, j] = await login(WB, '9822200001', '2468');
  check(s === 200 && j.hotelId === card.code, 'that owner signs in by mobile at once (no change asked)', [s, j.code || j.error]);
  await page.evaluate(() => show('add')); await page.waitForSelector('#af');
  await fill('Form Hotel Two', '9822200001', '1357', true);
  await page.waitForSelector('#ask.on, #ask:not([hidden]) #abox h2', { timeout: 15000 }).catch(() => {});
  await sleep(800);
  const warn = await page.evaluate(() => (document.querySelector('#abox') || {}).innerText || '');
  check(/Mobile number already used/.test(warn) && warn.includes(card.code), 'same mobile in the form: warning box names the hotel already on it', warn.slice(0, 200));
  await page.click('#ask-ok');
  await page.waitForSelector('#logincard', { timeout: 15000 });
  const card2 = await page.evaluate(() => ({ code: $('#lc_code').textContent, text: $('#logincard').innerText }));
  check(card2.code && card2.code !== card.code && /Temporary password/.test(card2.text), '"Create anyway": second hotel on the number; toggle ON → temporary password', card2);
  [s, j] = await login(WB, card2.code, '1357');
  check(s === 403 && j.code === 'MUST_CHANGE_PASSWORD', 'toggle ON: owner must choose own password at first sign-in', [s, j.code]);
  await page.evaluate(() => show('add')); await page.waitForSelector('#af');
  await fill('Form Hotel Three', '9822200001', '9999', false);
  await sleep(1500);
  await page.click('#abox button.g');   // Cancel
  await sleep(800);
  const [, all] = await post(WB, '/api/admin/hotels', {}, ADM);
  check(!(all.hotels || []).some(h => h.name === 'Form Hotel Three'), 'warning → Cancel: no hotel made', (all.hotels || []).length);
  check(errs.length === 0, 'Super Admin: no page errors', errs.slice(0, 3));
  await page.context().close();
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
  try{
    const H = await api(WB);
    await website(browser, WB, H);
    for(const e of (process.env.ENGINES || 'json,sqlite').split(',')) await onCounter(browser, WB, e, H);
    await superAdmin(browser, WB);
  }
  finally{ await browser.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); }
  console.log(failed ? `\nMOBILE SIGN-IN: ${failed} FAILED` : '\nMOBILE SIGN-IN: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); procs.forEach(p => { try{ p.kill(); }catch(x){} }); process.exit(1); });
