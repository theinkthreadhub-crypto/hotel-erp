import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../hotel_erp.html', import.meta.url), 'utf8');

function span(begin, end) {
  const a = html.indexOf(begin);
  const b = html.indexOf(end, a + begin.length);
  assert(a >= 0 && b > a, 'Missing span: ' + begin);
  return html.slice(a, b);
}
function line(start) {
  const a = html.indexOf(start);
  assert(a >= 0, 'Missing line: ' + start);
  return html.slice(a, html.indexOf('\n', a));
}

// Verify HTML markup / wiring exists across scrBills, scrKitchen, scrReports, originalDashboardView, scrAnalytics
assert(html.includes('onclick="viewBillModal(\'${b.id}\')"'), 'scrBills row should open viewBillModal');
assert(html.includes('<button class="btn sm" onclick="viewBillModal(\'${b.id}\')"'), 'scrBills should include View button');
assert(html.includes('onclick="viewKotModal(\'${k.id}\')"'), 'scrKitchen should include View KOT button');
assert(html.includes('onclick="rptRowClick(\'${rptTab}\',${ri})"'), 'scrReports rows should invoke rptRowClick');
assert(html.includes('onclick="anChannelBills('), 'scrAnalytics channel rows should invoke anChannelBills');
// CHG-0068: the order panel is the screen's height and scrolls inside (never clipped); Finalize stays pinned at its bottom
assert(html.includes('> .horeca-pos-checkout{position:static!important;height:auto!important;max-height:100%!important;min-height:0!important;overflow-y:auto!important;'), 'Checkout panel & Running Orders must not be clipped (scrolls inside)');
assert(html.includes('.horeca-pos-checkout .pos-actions{position:sticky!important;'), 'Save Order / Finalize must stay on screen');
assert(html.includes('onclick="dashSetup()" title="Customize Quick Actions"'), 'Quick Actions card should expose Customize button');
assert(html.includes('<button class="btn ok" autofocus onclick="printBill(\'${bill.id}\',\'bill\')">Print Customer Bill Only</button>'), 'billDone primary button should be Print Customer Bill Only');
assert(html.includes('onclick="billDoneWa(\'${bill.id}\',false)"') && /async function billDoneWa\([^)]*\)\{[^}]*return waSendCustomerPrompt\(id\);/.test(html), 'billDone should include Customer WhatsApp prompt when mobile not yet entered');
assert(html.indexOf('pos-kaccha-orders-tray') < html.indexOf('<!-- Checkout workspace -->'), 'Running Tables tray should appear inside left catalog panel (visible without scrolling checkout)');
assert(html.includes('ordered (KOT sent)'), 'drawCart should distinguish already-ordered KOT items from newly added items');

// Execute RasterPos + buildBillPos + billImageDataUrl + kotImageDataUrl + rptData + rptRowClick + viewBillModal in VM
const code = [
  line('const pad = n =>'), line('const today = () =>'), line('const nowTime = () =>'), line('const dmy = d =>'),
  line('const toPaise = n =>'), line('const divHU = (num, den) =>'), line('const r2 = n =>'), line('const linePaise = i =>'),
  line('const payParts = b =>'), line('const paidBy = (b, m) =>'), line('const modeText = b =>'),
  line('const billTitle = b =>'), line('const sacDefault = () =>'), line('const gstRate = () =>'),
  'const fq = n => String(+n || 0); const money = n => "₹" + (+n || 0).toFixed(2); const normPh = p => String(p || "").replace(/\\D/g, "").slice(-10);',
  'const sum = (list, f) => list.reduce((a, x) => a + (typeof f === "function" ? f(x) : +x[f] || 0), 0);',
  'const esc = s => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");',
  span('function calc(items, disc, rate){', 'function summary(d){'),
  span('/* ================= DIRECT PRINTING', 'async function testPrint(which){'),
  span('function billImageDataUrl(b){', '/* ================= BILL LIST WITH CHANNEL FILTERS'),
  'function rptBills(all){ return D.bills.filter(b => b.date >= rptFrom && b.date <= rptTo && (all || !b.cancelled)); }',
  span('function rptData(){', 'const RPT_TABS ='),
].join('\n') + '\n;globalThis.__v = {RasterPos, billImageDataUrl, kotImageDataUrl, viewBillModal, viewKotModal, rptData, rptRowClick};';

const modals = [];
const elements = {
  '#mbox': { classList: { add() {}, remove() {} }, scrollTop: 0 },
  '#rpt_m_body': { innerHTML: '' },
};
function makeCanvas() {
  const st = { width: 0, height: 0, opsLog: [] };
  const ctx = {
    font: '25px x', fillStyle: '', textBaseline: '', textAlign: '',
    measureText: t => ({ width: String(t).length * 10 }),
    fillRect(x, y, w, h) { st.opsLog.push(['rect', x, y, w, h]); },
    fillText(t, x, y) { st.opsLog.push(['text', t, x, y]); },
    translate() {}, save() {}, restore() {},
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
  };
  return Object.assign(st, {
    getContext: () => ctx,
    toDataURL: (mime) => 'data:' + (mime || 'image/png') + ';base64,FAKEPNG_' + st.width + 'x' + st.height + '_' + st.opsLog.filter(o => o[0] === 'text').length,
  });
}

const sandbox = {
  console, Math, JSON, String, Number, Array, Object, Set, Uint8Array, Uint8ClampedArray, Promise,
  setTimeout: fn => { if (typeof fn === 'function') fn(); return 0; },
  clearTimeout: () => {},
  D: {
    settings: { name: 'HoReCa Test Hotel', gstin: '09AAAAA0000A1Z5', width: 80, footer: 'Thank you' },
    saas: { billing: {} },
    menu: [{ id: 'm1', name: 'Aloo Palak', cat: 'Main', price: 70 }, { id: 'm2', name: 'Paneer Tikka', cat: 'Starters', price: 180 }],
    txns: [],
    kots: [{ id: 'k1', no: 239, date: '2026-12-03', time: '09:45', table: 'T-3', channel: 'Dine-In', items: [{ name: 'Aloo Palak', qty: 1 }] }],
    bills: [
      { id: 'b1', no: 231, date: '2026-12-03', time: '09:45', channel: 'Dine-In', table: 'T-3', cust: 'Rahul', phone: '9876543210', items: [{ mid: 'm1', name: 'Aloo Palak', qty: 1, price: 70 }], sub: 70, disc: 0, taxable: 66.67, tax: 3.33, gstRate: 5, incl: true, round: 0, total: 70, mode: 'Credit', prints: 1 },
      { id: 'b2', no: 232, date: '2026-12-03', time: '10:15', channel: 'Takeaway', table: 'Takeaway', cust: 'Aman', items: [{ mid: 'm2', name: 'Paneer Tikka', qty: 2, price: 180 }], sub: 360, disc: 20, taxable: 323.81, tax: 16.19, gstRate: 5, incl: true, round: 0, total: 340, mode: 'UPI', prints: 1 },
    ],
  },
  rptFrom: '2026-01-01',
  rptTo: '2026-12-03',
  window: {},
  billCfg: () => sandbox.D.saas.billing,
  ptsBalAt: () => 0,
  cnOfBill: () => [],
  waSendButtonHTML: () => '<button>WhatsApp</button>',
  saveFile: async () => {},
  fileStem: () => 'horeca',
  toast: m => { throw new Error('Unexpected toast: ' + m); },
  modal: (title, body) => modals.push({ title, body }),
  $: sel => elements[sel] || { style: {}, classList: { add() {}, remove() {} } },
  esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  document: { createElement: () => makeCanvas(), body: { appendChild() {} } },
  getBill: id => sandbox.D.bills.find(b => b.id === id),
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const V = sandbox.__v;

// 1. Test billImageDataUrl generates PNG data URL without throwing
const billPng = V.billImageDataUrl(sandbox.D.bills[0]);
assert(billPng.startsWith('data:image/png;base64,FAKEPNG_576x'), 'Expected 80mm PNG data URL, got ' + billPng);
console.log('PASS billImageDataUrl generates PNG receipt image:', billPng);

// 2. Test kotImageDataUrl generates PNG data URL
const kotPng = V.kotImageDataUrl(sandbox.D.kots[0]);
assert(kotPng.startsWith('data:image/png;base64,FAKEPNG_576x'), 'Expected KOT PNG data URL, got ' + kotPng);
console.log('PASS kotImageDataUrl generates PNG KOT image:', kotPng);

// 3. Test viewBillModal renders both itemized breakdown and image preview + Download Image button
V.viewBillModal('b2');
const lastBillModal = modals[modals.length - 1];
assert(lastBillModal.title.includes('Bill #232'), 'Modal title must show Bill #232');
assert(lastBillModal.body.includes('Paneer Tikka'), 'Modal body must list item Paneer Tikka');
assert(lastBillModal.body.includes(billPng.slice(0, 22)), 'Modal body must embed PNG <img> preview');
assert(lastBillModal.body.includes('Download Image (PNG)'), 'Modal body must offer Download Image (PNG)');
console.log('PASS viewBillModal displays full items + receipt PNG image');

// 4. Test Reports -> Channel drill-down for Dine-In & Takeaway
const chRpt = V.rptData().channel();
sandbox.window._rptLast = chRpt;
assert.equal(chRpt.rows.length, 2, 'Expected Dine-In and Takeaway rows');
const dineIdx = chRpt.keys.indexOf('Dine-In');
const takeIdx = chRpt.keys.indexOf('Takeaway');
assert(dineIdx >= 0 && takeIdx >= 0, 'Channel keys must include Dine-In and Takeaway');

V.rptRowClick('channel', dineIdx);
const dineModal = modals[modals.length - 1];
assert(dineModal.title.includes('Dine-In Bills (1 bills'), 'Clicking Dine-In opens Dine-In bills modal: ' + dineModal.title);
assert(dineModal.body.includes('Aloo Palak') && !dineModal.body.includes('Paneer Tikka'), 'Dine-In modal shows only Dine-In bills');

V.rptRowClick('channel', takeIdx);
const takeModal = modals[modals.length - 1];
assert(takeModal.title.includes('Takeaway Bills (1 bills'), 'Clicking Takeaway opens Takeaway bills modal: ' + takeModal.title);
assert(takeModal.body.includes('Paneer Tikka') && !takeModal.body.includes('Aloo Palak'), 'Takeaway modal shows only Takeaway bills');
console.log('PASS Reports -> Channel clicking Dine-In and Takeaway opens respective bills modal');

// 5. Test Reports -> Bill-wise row click opens viewBillModal
const billsRpt = V.rptData().bills();
sandbox.window._rptLast = billsRpt;
V.rptRowClick('bills', 0);
const drillBillModal = modals[modals.length - 1];
assert(drillBillModal.title.includes('Bill #231') && drillBillModal.body.includes('Aloo Palak'), 'Clicking Bill-wise row opens full bill modal');
console.log('PASS Reports -> Bill-wise row click opens viewBillModal');
