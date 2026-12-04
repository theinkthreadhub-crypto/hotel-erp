/**
 * Smart QR: the counter asks the cloud often while the restaurant is busy and much less when it is idle, and a new
 * guest order still reaches it (real counter on both engines, local Worker behind a request counter, Chromium).
 * SETU_PACE_SCALE=0.01 makes "busy" 9 s and "quiet" 36 s instead of 15 / 60 minutes (test only).
 *   node tests/smart_qr_pace_e2e.cjs
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..'), CLOUD = path.join(ROOT, 'cloud');
const WRANGLER = path.join(CLOUD, 'node_modules', '.bin', 'wrangler');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const ADMIN_KEY = 'synthetic-local-only-' + Math.random().toString(16).slice(2, 10);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-pace-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info)}`); if(!ok) failed++; };
async function waitUp(url){ for(let i = 0; i < 160; i++){ try{ const r = await fetch(url); if(r.status < 500) return; }catch(e){} await sleep(500); } throw new Error('did not start: ' + url); }
async function post(base, p, body, headers = {}){ const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json().catch(() => ({}))]; }
const ADM = { 'X-Setu-Admin': ADMIN_KEY };
// Counts every request the counter sends to the cloud
let count = 0; const paths = {};
function counter(target){
  return http.createServer((req, res) => {
    count++; const k = req.method + ' ' + req.url.split('?')[0]; paths[k] = (paths[k] || 0) + 1;
    const u = new URL(target);
    const p = http.request({ host: u.hostname, port: u.port, path: req.url, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    p.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(p);
  });
}
async function perMinute(ms){ const c0 = count; await sleep(ms); return Math.round((count - c0) * 60000 / ms); }

async function runEngine(browser, WB, PB, engine){
  const [, h] = await post(WB, '/api/admin/create', { name: 'Pace ' + engine, owner: 'Owner', phone: '9876500095', businessType: 'restaurant', days: 30, paid: true, password: 'Pace#Test2026', mustChange: false }, ADM);
  const SYNC = { 'X-Setu-Hotel': h.code, 'X-Setu-Sync': h.syncKey, 'X-Setu-Caps': 'secure1' };
  const DIR = fs.mkdtempSync(path.join(TMP, engine + '-'));
  const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify({ version: 3, savedAt: 1, data: {
    settings: { hotelId: h.code, name: 'Pace Hotel', adminPin: '8642', tables: ['T-1', 'T-2'] },
    auth: { hotelId: h.code, password: 'Pace#Test2026', isRegistered: true }, staff: [{ id: 's1', name: 'Manager', access: 'manager', pin: '2468' }],
    menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }], bills: [], kots: [], txns: [], cnotes: [], kaccha: {}, cash: {}, stock: [], seq: { bill: 0, kot: 0 },
    subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now() } } }));
  fs.writeFileSync(path.join(DIR, 'setu-cloud.json'), JSON.stringify({ url: PB, hotel: h.code, key: h.syncKey, enabled: true }));
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: PB, SETU_BACKUP: 'off', SETU_PACE_SCALE: '0.01' };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  procs.push(spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env }));
  await waitUp(U + '/api/ping');
  let s, j;
  for(let i = 0; i < 40; i++){ [s, j] = await post(WB, '/api/qr/settings', { on: true }, SYNC); if(s === 200) break; await sleep(500); }
  [s, j] = await post(WB, '/api/qr/table', { table: 'T-1', action: 'new' }, SYNC); const tok = j.tables['T-1'].token;
  const key = fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim();
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' })).newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message)); page.on('dialog', d => d.dismiss());
  await page.goto(`${U}/hotel_erp.html#launch=${key}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof qrPoll === 'function' && typeof SRV === 'object' && SRV.on, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.evaluate(async () => {
    const j = await (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '2468' }) })).json();
    SRV.token = j.token; lsSet(TOKEN_KEY, j.token); activeUser = { name: j.name, role: 'admin', access: 'manager', time: Date.now() };
    try{ finishLogin(); }catch(e){} if(isModal()) closeModal();
    // test scale for the page too: busy 9 s, quiet 36 s
    qrPace = fast => { if(qrBusy()) QR_ACT = Date.now(); const age = Date.now() - Math.max(QR_ACT, SRV.lastSave || 0); return age < 9000 ? fast : age < 36000 ? 10000 : 30000; };
    qrPoll();
  });
  await sleep(3000);
  const busy = await perMinute(20000);
  await sleep(50000);   // nothing happens: quiet, then idle
  const idle = await perMinute(40000);
  if(process.env.PATHS) console.log(JSON.stringify(paths));
  // Before the fix a Super Admin hotel with a counter (JSON) and every SQLite counter with a module off saved to the
  // cloud and back without pause: 13,000–14,000 requests a minute
  check(busy < 300, `[${engine}] no endless save loop with the cloud (requests a minute while busy)`, { busyPerMin: busy, paths: Object.keys(paths).length });
  check(idle * 2 <= busy, `[${engine}] idle counter asks the cloud at most half as often as a busy one`, { busyPerMin: busy, idlePerMin: idle });
  // A guest order while idle still arrives (within the idle pace), and makes it busy again
  const t0 = Date.now();
  [s, j] = await post(WB, '/api/guest/order', { t: tok, id: 'pace' + Date.now().toString(36), items: [{ mid: 'm1', qty: 1 }] }, { 'X-Setu-Hotel': h.code });
  let secs = null;
  for(let i = 0; i < 160; i++){ const seen = await page.evaluate(id => (typeof QRS === 'object' && QRS && (QRS.orders || []).some(o => o.id === id)) || (typeof QR_SEEN !== 'undefined' && QR_SEEN.has(id)), j.id); if(seen){ secs = (Date.now() - t0) / 1000; break; } await sleep(250); }
  check(secs !== null && secs <= 40, `[${engine}] a guest order during idle still reaches the counter (idle pace)`, { seconds: secs });
  await sleep(4000);
  const again = await perMinute(15000);
  check(again > idle, `[${engine}] after the order the counter is fast again`, { idlePerMin: idle, afterOrderPerMin: again });
  // Busy: a second order arrives within seconds
  const t1 = Date.now();
  [s, j] = await post(WB, '/api/guest/order', { t: tok, id: 'pace2' + Date.now().toString(36), items: [{ mid: 'm1', qty: 1 }] }, { 'X-Setu-Hotel': h.code });
  let secs2 = null;
  for(let i = 0; i < 80; i++){ const seen = await page.evaluate(id => (typeof QRS === 'object' && QRS && (QRS.orders || []).some(o => o.id === id)) || (typeof QR_SEEN !== 'undefined' && QR_SEEN.has(id)), j.id); if(seen){ secs2 = (Date.now() - t1) / 1000; break; } await sleep(250); }
  check(secs2 !== null && secs2 <= 8, `[${engine}] when busy a guest order shows within 8 seconds`, { seconds: secs2 });
  check(errs.length === 0, `[${engine}] no page errors`, errs.slice(0, 3));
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
  const proxy = counter(WB); await new Promise(r => proxy.listen(0, '127.0.0.1', r)); const PB = `http://127.0.0.1:${proxy.address().port}`;
  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  try{ for(const e of (process.env.ENGINES || 'json,sqlite').split(',')) await runEngine(browser, WB, PB, e); }
  finally{ await browser.close(); proxy.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); }
  console.log(failed ? `\nSMART QR PACE: ${failed} FAILED` : '\nSMART QR PACE: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); procs.forEach(p => { try{ p.kill(); }catch(x){} }); process.exit(1); });
