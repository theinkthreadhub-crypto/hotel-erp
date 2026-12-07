/**
 * Owner request 04-12-2026:
 *  1. Every screen fits a small PC screen: on the Billing Desk, "Finalize Bill" and "Save Order" are always on the screen
 *     (1366×768, 1280×720, 1024×600); the menu and the order panel scroll inside; no sideways page scroll.
 *  2. After "Finalize Bill" the options popup offers: Print Customer Bill Only, Print Bill + KOT, Print KOT Only,
 *     View Bill Image, Send to Owner (WhatsApp), Send to Customer WhatsApp, Print Bill + WhatsApp, New Bill.
 *     Customer WhatsApp works when no mobile number was typed on the bill (asks for it, keeps it on the bill).
 *     The popup fits a 1024×600 screen. With the Super Admin WhatsApp switch off, the customer WhatsApp buttons are hidden.
 * Real counter program (both storage engines), real page in Chromium, a stand-in WhatsApp helper. Synthetic hotel. Never production.
 *   node tests/final_bill_popup_fit_e2e.cjs
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'horeca-fbp-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const procs = []; let failed = 0;
const check = (ok, name, info) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 400)}`); if(!ok) failed++; };
async function waitUp(url){ for(let i = 0; i < 160; i++){ try{ const r = await fetch(url); if(r.status < 500) return; }catch(e){} await sleep(500); } throw new Error('did not start: ' + url); }

// Stand-in for the WhatsApp helper on the counter PC: records every number a message goes to
const waTo = [];
const fakeWa = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  res.setHeader('Content-Type', 'application/json');
  if(req.url === '/send'){ try{ const j = JSON.parse(b || '{}'); waTo.push(String(j.to || j.phone || j.number || '')); }catch(e){ waTo.push('?'); } return res.end(JSON.stringify({ status: 'submitted', id: 'fake_' + waTo.length })); }
  res.end(JSON.stringify({ state: 'open', me: '919800000001:1@s.whatsapp.net', ok: true }));
}); });

function db(){
  const until = new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10);
  return { version: 3, savedAt: 1, data: {
    settings: { name: 'Popup Hotel', hotelId: 'FBP001', tables: ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7', 'T-8', 'Parcel'], owner: '9811111111', afterBill: 'ask' },
    auth: { hotelId: 'FBP001', isRegistered: true }, staff: [],
    menu: Array.from({ length: 24 }, (_, i) => ({ id: 'm' + i, name: 'Dish ' + i, price: 100 + i, cat: ['Main', 'Bread', 'Drinks'][i % 3] })),
    bills: [], kots: [], txns: [], cnotes: [], cash: {}, sessions: [], stock: [], seq: { bill: 0, kot: 0 },
    kaccha: { 'T-3': { table: 'T-3', cart: [{ id: 'm1', name: 'Dish 1', price: 101, qty: 2 }], disc: 0, sent: { m1: 2 }, orderSessionId: 'ord_T3', createdAt: '12:00' } },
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
const OWNER = { name: 'Owner', role: 'admin', access: 'manager', hotelId: 'FBP001' };
async function open(browser, c, vp){
  const page = await (await browser.newContext({ viewport: vp, serviceWorkers: 'block' })).newPage();
  page.errs = []; page.on('pageerror', e => page.errs.push(e.message)); page.on('dialog', d => d.dismiss());
  await page.addInitScript(() => { window.print = () => { window.__printed = (window.__printed || 0) + 1; }; window.__opened = []; window.open = u => { window.__opened.push(String(u)); return null; }; });
  await page.goto(`${c.U}/hotel_erp.html#launch=${c.key}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof go === 'function' && SRV.on, null, { timeout: 30000 }); await sleep(1500);
  await page.evaluate(u => { activeUser = { ...u, time: Date.now() }; $('#login-screen').style.display = 'none'; if(isModal()) closeModal(); go('bill', true); }, OWNER);
  await sleep(600);
  return page;
}
const inView = (page, sel) => page.evaluate(s => { const e = document.querySelector(s); if(!e) return null; const r = e.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, visible: r.top >= 0 && r.bottom <= innerHeight && r.height > 0 && !!hit && (hit === e || e.contains(hit)) }; }, sel);
const popupLabels = page => page.evaluate(() => [...document.querySelectorAll('#modal.open .bd-opts button')].map(b => b.textContent.trim()));
async function finalize(page, phone){
  await page.evaluate(() => addItem(D.menu[0].id));
  await sleep(300);
  if(phone !== undefined) await page.evaluate(ph => { const i = document.querySelector('#cphone, #bill-phone, input[placeholder^="10-digit mobile"]'); if(i){ i.value = ph; i.dispatchEvent(new Event('input', { bubbles: true })); } }, phone);
  const before = await page.evaluate(() => D.bills.length);
  await page.click('#btn-finalize-bill');
  await page.waitForFunction(n => D.bills.length > n, before, { timeout: 15000 });
  // a payment-mode chooser may come first
  for(let i = 0; i < 10 && !(await page.evaluate(() => !!document.querySelector('#modal.open .bd-opts'))); i++){
    if(await page.evaluate(() => !!document.querySelector('#ui-dlg.open #ui-dlg-yes'))) await page.click('#ui-dlg.open #ui-dlg-yes');
    await sleep(300);
  }
  return page.evaluate(() => D.bills[D.bills.length - 1].id);
}

async function run(browser, engine){
  const c = await counter(engine), T = `[${engine}]`;

  // ---------- 1. small screens: Finalize always on the screen ----------
  for(const [w, h] of [[1366, 768], [1280, 720], [1024, 600]]){
    const p = await open(browser, c, { width: w, height: h });
    // a long order: 18 lines in the cart
    await p.evaluate(() => { D.menu.slice(0, 18).forEach(m => addItem(m.id)); });
    await sleep(400);
    const fin = await inView(p, '#btn-finalize-bill'), sv = await p.evaluate(() => { const b = [...document.querySelectorAll('.pos-actions button')].find(x => /Save Order/.test(x.textContent)); if(!b) return null; const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    check(fin && fin.visible, `${T} ${w}×${h}: "Finalize Bill" is on the screen with a long order`, fin);
    check(sv !== false, `${T} ${w}×${h}: "Save Order & Send KOT" is on the screen`, sv);
    const sx = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(sx <= 1, `${T} ${w}×${h}: no sideways page scroll`, sx);
    const doc = await p.evaluate(() => document.scrollingElement.scrollHeight - innerHeight);
    check(doc <= 2, `${T} ${w}×${h}: the Billing Desk is exactly the screen height (nothing below the bottom edge)`, doc);
    await p.evaluate(() => { D.kaccha = D.kaccha || {}; }); await p.context().close();
  }

  // ---------- 2. Final Bill options popup ----------
  const page = await open(browser, c, { width: 1024, height: 600 });
  await page.evaluate(() => { cart = []; typeof drawCart === 'function' && drawCart(); });
  const b1 = await finalize(page);
  const labels = await popupLabels(page);
  const want = ['Print Customer Bill Only', 'Print Bill + KOT', 'Print KOT Only', 'View Bill Image', 'Send to Owner (WhatsApp)', 'Send to Customer WhatsApp', 'Print Bill + WhatsApp', 'New Bill / Select Table (Esc)'];
  check(want.every(x => labels.includes(x)) && labels.length === want.length, `${T} popup offers the 8 options`, labels);
  const box = await page.evaluate(() => { const r = $('#modal.open .box').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, sh: $('#modal.open .box').scrollHeight, ch: $('#modal.open .box').clientHeight }; });
  check(box.top >= 0 && box.bottom <= box.vh && box.sh <= box.ch + 1, `${T} 1024×600: whole popup on the screen, no scrolling needed`, box);
  check(await page.evaluate(() => document.activeElement && document.activeElement.textContent.trim() === 'Print Customer Bill Only'), `${T} "Print Customer Bill Only" is the default (Enter)`);

  // Send to Customer WhatsApp with no mobile number on the bill
  check(await page.evaluate(id => !String(getBill(id).phone || '').replace(/\D/g, ''), b1), `${T} bill made without a mobile number`);
  const n0 = waTo.length;
  await page.locator('#modal.open .bd-opts button', { hasText: 'Send to Customer WhatsApp' }).click();
  await page.waitForSelector('#ui-dlg.open #ui-dlg-in', { timeout: 10000 });
  const pv = await page.inputValue('#ui-dlg.open #ui-dlg-in');
  check(pv === '', `${T} asks for the customer's number (empty box, not "[object Object]")`, pv);
  await page.fill('#ui-dlg.open #ui-dlg-in', '9876500001'); await page.click('#ui-dlg.open #ui-dlg-yes');
  await page.waitForFunction(n => window.__waDone !== undefined || true, n0); await sleep(2500);
  const s1 = await page.evaluate(id => ({ phone: getBill(id).phone, msgs: (D.waMessages || []).filter(m => m.billId === id).map(m => m.status) }), b1);
  check(s1.phone === '9876500001' && s1.msgs.length >= 1 && waTo.slice(n0).some(t => /9876500001/.test(t)), `${T} customer WhatsApp sent to the typed number; number kept on the bill`, { s1, to: waTo.slice(n0) });

  // Send to Owner
  const n1 = waTo.length;
  if(!(await page.evaluate(() => !!document.querySelector('#modal.open .bd-opts')))) await page.evaluate(id => billDone(getBill(id), D.settings, 'T-1'), b1);
  const o0 = await page.evaluate(() => window.__opened.length);
  await page.locator('#modal.open .bd-opts button', { hasText: 'Send to Owner (WhatsApp)' }).click(); await sleep(2000);
  // linked WhatsApp sends from the counter; otherwise WhatsApp opens with the bill for the owner's number
  const ow = { sent: waTo.slice(n1), opened: await page.evaluate(n => window.__opened.slice(n), o0) };
  check(ow.sent.some(t => /9811111111/.test(t)) || ow.opened.some(u => /wa\.me\/919811111111\?text=.*Bill/i.test(decodeURIComponent(u).replace(/\s+/g, " "))), `${T} "Send to Owner" goes to the owner's number with the bill`, ow);

  // Print + WhatsApp on a new bill with no number
  await page.evaluate(() => { if(isModal()) closeModal(); });
  const b2 = await finalize(page);
  const p0 = await page.evaluate(id => getBill(id).prints || 0, b2), n2 = waTo.length;
  await page.locator('#modal.open .bd-opts button', { hasText: 'Print Bill + WhatsApp' }).click();
  await page.waitForSelector('#ui-dlg.open #ui-dlg-in', { timeout: 10000 });
  await page.fill('#ui-dlg.open #ui-dlg-in', '9876500002'); await page.click('#ui-dlg.open #ui-dlg-yes'); await sleep(2500);
  const s2 = await page.evaluate(id => ({ prints: getBill(id).prints || 0, phone: getBill(id).phone }), b2);
  check(s2.prints === p0 + 1 && s2.phone === '9876500002' && waTo.slice(n2).some(t => /9876500002/.test(t)), `${T} "Print Bill + WhatsApp": printed once and sent`, { p0, s2, to: waTo.slice(n2) });

  // Print Customer Bill Only / Bill + KOT / KOT only
  if(!(await page.evaluate(() => !!document.querySelector('#modal.open .bd-opts')))) await page.evaluate(id => billDone(getBill(id), D.settings, 'T-1'), b2);
  await page.locator('#modal.open .bd-opts button', { hasText: 'Print KOT Only' }).click(); await sleep(400);
  check(await page.evaluate(id => (getBill(id).prints || 0), b2) === s2.prints, `${T} "Print KOT Only" does not count a customer copy`);
  await page.locator('#modal.open .bd-opts button', { hasText: 'View Bill Image' }).click(); await sleep(800);
  check(await page.evaluate(() => !!document.querySelector('#modal.open img[src^="data:image/png"]')), `${T} "View Bill Image" shows the bill as an image`);

  // Super Admin switch off: no customer WhatsApp buttons
  await page.evaluate(() => { closeModal(); D.saas.features.whatsapp = false; });
  const b3 = await finalize(page);
  const off = await popupLabels(page);
  check(!off.includes('Send to Customer WhatsApp') && !off.includes('Print Bill + WhatsApp') && off.includes('Print Customer Bill Only'), `${T} WhatsApp switched off by Super Admin: customer WhatsApp buttons hidden`, off);
  await page.evaluate(() => { closeModal(); D.saas.features.whatsapp = true; });

  // "Send to WhatsApp" beside Finalize: settles, sends to the customer (asks the number), no print, no options popup
  await page.evaluate(() => { if(isModal()) closeModal(); D.settings.afterBill = 'print'; scrBill(); });
  check(await page.evaluate(() => { const f = $('#btn-finalize-bill'), w = $('#btn-finalize-wa'); if(!f || !w) return false; const a = f.getBoundingClientRect(), b = w.getBoundingClientRect(); return Math.abs(a.top - b.top) < 4 && b.left >= a.right - 1 && b.bottom <= innerHeight; }), `${T} "Send to WhatsApp" sits beside Finalize, on the screen`);
  await page.evaluate(() => addItem(D.menu[1].id)); await sleep(200);
  const nw = await page.evaluate(() => D.bills.length), n4 = waTo.length;
  await page.click('#btn-finalize-wa');
  await page.waitForFunction(n => D.bills.length > n, nw, { timeout: 15000 });
  await page.waitForSelector('#ui-dlg.open #ui-dlg-in', { timeout: 10000 });
  await page.fill('#ui-dlg.open #ui-dlg-in', '9876500004'); await page.click('#ui-dlg.open #ui-dlg-yes'); await sleep(2500);
  const s4 = await page.evaluate(() => { const b = D.bills[D.bills.length - 1]; return { phone: b.phone, prints: b.prints || 0, popup: !!document.querySelector('#modal.open .bd-opts'), cart: B.cart.length }; });
  check(s4.phone === '9876500004' && s4.prints === 0 && !s4.popup && s4.cart === 0 && waTo.slice(n4).some(t => /9876500004/.test(t)), `${T} "Send to WhatsApp": bill settled and sent, not printed, no popup`, { s4, to: waTo.slice(n4) });
  await page.evaluate(() => { D.saas.features.whatsapp = false; scrBill(); });
  check(await page.evaluate(() => !$('#btn-finalize-wa')), `${T} WhatsApp switched off by Super Admin: no "Send to WhatsApp" button`);
  await page.evaluate(() => { D.saas.features.whatsapp = true; scrBill(); });

  // Settings "Only save — no print": no popup
  await page.evaluate(() => { D.settings.afterBill = 'none'; });
  await page.evaluate(() => { if(isModal()) closeModal(); });
  await page.evaluate(() => addItem(D.menu[0].id)); await sleep(200);
  const nb = await page.evaluate(() => D.bills.length); await page.click('#btn-finalize-bill');
  await page.waitForFunction(n => D.bills.length > n, nb, { timeout: 15000 }); await sleep(600);
  check(!(await page.evaluate(() => !!document.querySelector('#modal.open .bd-opts'))), `${T} Settings "Only save — no print": no popup`);
  check(page.errs.length === 0, `${T} no page errors`, page.errs.slice(0, 3));
  await page.context().close();
}

let WAURL = '';
(async () => {
  await new Promise(r => fakeWa.listen(0, '127.0.0.1', r)); WAURL = `http://127.0.0.1:${fakeWa.address().port}`;
  const browser = await chromium.launch();
  try{ for(const engine of ['json', 'sqlite']) await run(browser, engine); }
  catch(e){ console.log('FAIL crashed:', e.stack || e); failed++; }
  finally{ await browser.close(); procs.forEach(p => { try{ p.kill(); }catch(e){} }); fakeWa.close(); }
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
  process.exit(failed ? 1 : 0);
})();
