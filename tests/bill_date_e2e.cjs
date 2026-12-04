/**
 * Bill for another day (owner request 02-12-2026): real counter on both engines, Chromium, synthetic hotel.
 *   - Manager picks yesterday + a reason → the next bills (30 min) are saved with yesterday's date, marked with who/why,
 *     and an Audit Log line; "Back to today" ends it
 *   - more than 30 days back is refused; a future date is refused unless Settings allows it
 *   - a cashier needs the Manager PIN (a wrong PIN changes nothing)
 *   - the bill shows in that day's Day Book
 *   node tests/bill_date_e2e.cjs
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info)}`); if(!ok) failed++; };

async function run(browser, engine){
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-bd-'));
  const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(DIR, 'setu-db.json'), JSON.stringify({ version: 3, savedAt: 1, data: {
    settings: { hotelId: 'BDATE1', name: 'Date Hotel', adminPin: '8642', tables: ['T-1'] },
    auth: { hotelId: 'BDATE1', password: 'Date#Test2026', isRegistered: true },
    staff: [{ id: 's1', name: 'Manager M', access: 'manager', pin: '2468' }, { id: 's2', name: 'Cashier C', access: 'cashier', pin: '3579' }],
    menu: [{ id: 'm1', name: 'Thali', price: 150, cat: 'Main' }], bills: [], kots: [], txns: [], cnotes: [], kaccha: {}, cash: {}, stock: [], audit: [], seq: { bill: 0, kot: 0 },
    subscription: { status: 'active', planName: 'QA', validUntil: until, usedKeys: [], lastSeen: Date.now() } } }));
  const PORT = await freePort(), U = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, SETU_CLOUD_URL: 'http://127.0.0.1:9', SETU_BACKUP: 'off' };
  if(engine === 'sqlite') env.SETU_STORAGE = 'sqlite'; else delete env.SETU_STORAGE;
  const proc = spawn(PY, ['app_main.py', '--server', '--port', String(PORT), '--data', DIR], { cwd: ROOT, stdio: 'ignore', env });
  try{
    for(let i = 0; i < 120; i++){ await sleep(250); try{ if((await fetch(U + '/api/ping')).ok) break; }catch(e){} }
    const key = fs.readFileSync(path.join(DIR, 'setu-launch.key'), 'utf8').trim();
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: 'block' })).newPage();
    const errs = [], dialogs = []; page.on('pageerror', e => errs.push(e.message)); page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
    await page.goto(`${U}/hotel_erp.html#launch=${key}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof pickBillDate === 'function' && typeof SRV === 'object' && SRV.on, null, { timeout: 30000 });
    await page.waitForTimeout(1500);
    const login = pin => page.evaluate(async pin => {
      const j = await (await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) })).json();
      SRV.token = j.token; lsSet(TOKEN_KEY, j.token);
      activeUser = { name: j.name, role: j.role === 'cashier' ? 'cashier' : 'admin', access: j.role === 'cashier' ? 'cashier' : 'manager', time: Date.now() };
      try{ finishLogin(); }catch(e){} if(isModal()) closeModal(); go('bill');
    }, pin);
    const choose = (d, why) => page.evaluate(async ([d, why]) => { pickBillDate(); $('#bd_date').value = d; $('#bd_why').value = why; setBillDate(); await new Promise(r => setTimeout(r, 300));
      const dlg = document.getElementById('ui-dlg'); const t = dlg && dlg.classList.contains('open') ? dlg.innerText : ''; const y = document.getElementById('ui-dlg-yes'); if(y && t) y.click(); return t; }, [d, why]);
    const bill = tag => page.evaluate(async tag => { if(isModal()) closeModal(); B = newB('', 'Takeaway'); B.table = 'Takeaway'; addItem('m1'); B.mode = 'Cash'; B.idemKey = 'idem_' + tag; finalizePakkaBill();
      await new Promise(r => setTimeout(r, 400)); const b = D.bills.find(x => x.idemKey === 'idem_' + tag); return b && { date: b.date, ch: b.dateChanged || null, no: b.no }; }, tag);
    const ymd = n => page.evaluate(n => addDays(today(), n), n);
    const yest = await ymd(-1), tom = await ymd(1), old = await ymd(-31), tday = await page.evaluate(() => today());

    await login('2468');
    let t = await choose(yest, 'power cut');
    const chip = await page.evaluate(() => document.getElementById('bill-date-btn')?.textContent.trim());
    check(!t && /Bill date/.test(chip || ''), `[${engine}] Manager sets yesterday; the billing screen shows "Bill date"`, chip);
    const b1 = await bill('a'), b2 = await bill('b');
    check(b1 && b1.date === yest && b1.ch && b1.ch.why === 'power cut' && b1.ch.by && b1.ch.from === tday, `[${engine}] the bill is dated yesterday and marked who / why`, b1);
    check(b2 && b2.date === yest, `[${engine}] the next bill (same session) is dated yesterday too`, b2 && b2.date);
    const au = await page.evaluate(() => (D.audit || []).filter(a => a.action === 'Bill Date Changed').length);
    check(au >= 1, `[${engine}] Audit Log has "Bill Date Changed"`, au);
    await page.evaluate(() => { billDateOff(); scrBill(); });
    const b3 = await bill('c');
    check(b3 && b3.date === tday && !b3.ch, `[${engine}] "Back to today": the next bill is today's`, b3);
    t = await choose(old, 'too old');
    check(/Choose a date/.test(t) && !(await page.evaluate(() => billDateOn())), `[${engine}] more than 30 days back is refused`, t.slice(0, 60));
    t = await choose(tom, 'advance');
    check(/Choose a date/.test(t) && !(await page.evaluate(() => billDateOn())), `[${engine}] a future date is refused by default`, t.slice(0, 60));
    await page.evaluate(() => { D.settings.futureBillDays = 2; save(); });
    t = await choose(tom, 'advance party');
    const b4 = await bill('d');
    check(!t && b4 && b4.date === tom, `[${engine}] with "Future-dated bills: 2 days" in Settings a bill for tomorrow is allowed`, b4 && b4.date);
    await page.evaluate(() => { billDateOff(); D.settings.futureBillDays = 0; save(); });
    // Saved on the counter with the chosen dates
    await page.evaluate(() => srvFlush(15000)); await sleep(2500);
    const tok = await page.evaluate(() => SRV.token);
    const saved = engine === 'sqlite'
      ? (await (await fetch(`${U}/api/q/bills?from=${yest}&to=${tom}&limit=50`, { headers: { 'X-Setu-Token': tok } })).json()).rows || []
      : (await (await fetch(U + '/api/db', { headers: { 'X-Setu-Token': tok } })).json()).data.bills;
    // match by bill id (the SQLite query lists id / no / date)
    const ids = await page.evaluate(() => Object.fromEntries(D.bills.filter(b => /^idem_[abcd]$/.test(b.idemKey || '')).map(b => [b.id, b.idemKey])));
    const sd = Object.fromEntries(saved.filter(b => ids[b.id]).map(b => [ids[b.id], b.date]));
    check(sd.idem_a === yest && sd.idem_b === yest && sd.idem_c === tday && sd.idem_d === tom, `[${engine}] saved on the counter with those dates`, sd);
    const dbk = await page.evaluate(y => daybookData(y, y).t.bills, yest);
    check(dbk === 2, `[${engine}] yesterday's Day Book shows the 2 late bills`, dbk);
    // Cashier: needs the Manager PIN; a wrong PIN changes nothing
    await login('3579');
    await page.evaluate(([d]) => { pickBillDate(); $('#bd_date').value = d; $('#bd_why').value = 'cashier try'; setBillDate(); }, [yest]);
    await sleep(300);
    const asked = await page.evaluate(() => !!document.getElementById('mgr_pin'));
    await page.evaluate(() => { $('#mgr_pin').value = '0000'; $('#mgr-form').requestSubmit(); }); await sleep(800);
    check(asked && !(await page.evaluate(() => billDateOn())), `[${engine}] a cashier is asked for the Manager PIN; a wrong PIN changes nothing`);
    await page.evaluate(() => { if(isModal()) closeModal(); });
    check(dialogs.length === 0 && errs.length === 0, `[${engine}] no browser popups, no page errors`, [...dialogs, ...errs].slice(0, 3));
    await page.context().close();
  }finally{ proc.kill('SIGKILL'); await sleep(300); fs.rmSync(DIR, { recursive: true, force: true }); }
}

(async () => {
  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  try{ for(const e of (process.env.ENGINES || 'json,sqlite').split(',')) await run(browser, e); }finally{ await browser.close(); }
  console.log(failed ? `\nBILL DATE: ${failed} FAILED` : '\nBILL DATE: ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
