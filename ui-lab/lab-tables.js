/* HoReCa One UI Lab — separate Table Plan screen (Lab design) in front of the original Billing Desk.
   Navigation/layout only: running orders, KOT, billing, GST and payments stay in the original
   functions (switchTable, scrBill, setBillingChannel, calc). Nothing in D is written here. */
(function(){
  if (typeof MENU === 'undefined' || typeof SCREENS === 'undefined') return;
  let labSelTable = null;

  // Menu entry just above Billing Desk; no hotkey letter (all 26 are taken).
  if (!MENU.some(m => m[2] === 'tables')) {
    const at = MENU.findIndex(m => m[2] === 'bill');
    MENU.splice(at < 0 ? 0 : at, 0, ['', 'Table Plan', 'tables', 'Sales']);
  }
  if (typeof MENU_ICONS !== 'undefined' && !MENU_ICONS.tables) {
    MENU_ICONS.tables = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
  }

  // Sidebar starts with every group collapsed; the group of the open screen is always shown
  // (original drawSide rule). The owner's own open/close clicks are remembered afterwards.
  try {
    if (localStorage.getItem('setu_side_closed') === null && typeof MENU_GROUPS !== 'undefined') {
      localStorage.setItem('setu_side_closed', JSON.stringify(MENU_GROUPS));
    }
  } catch (e) {}

  function labTables(){
    const set = (D.settings && D.settings.tables) || ['T-1','T-2','T-3','T-4','T-5','T-6','T-7','T-8','T-9','T-10'];
    const qr = (typeof QRS !== 'undefined' && QRS && Array.isArray(QRS.orders)) ? QRS.orders.filter(o => o.status === 'pending').map(o => o.tbl) : [];
    return [...new Set([...set, ...Object.keys(D.kaccha || {}), ...qr])]
      .filter(t => t && !/^(parcel|takeaway|zomato|swiggy)$/i.test(String(t)));
  }
  function labTableState(t){
    const q = typeof tableQrOrder === 'function' ? tableQrOrder(t) : null;
    if (q && q.status === 'pending') return 'QR order';
    return D.kaccha && D.kaccha[t] ? 'Running' : 'Available';
  }
  const tot = t => { const k = D.kaccha && D.kaccha[t]; return k ? calc(k.cart, k.disc, gstRate()).total : 0; };
  const cls = s => s === 'Running' ? 'running' : s === 'QR order' ? 'qr' : 'free';

  function scrTablePlan(){
    const list = labTables();
    if (!labSelTable || !list.includes(labSelTable)) labSelTable = list.find(t => labTableState(t) !== 'Available') || list[0];
    const running = list.filter(t => labTableState(t) === 'Running');
    const t = labSelTable, st = t ? labTableState(t) : '', k = t && D.kaccha ? D.kaccha[t] : null;
    const lines = k ? k.cart.map(i => `<div class="lab-tp-line"><span>${esc(String(i.qty))} × ${esc(i.name)}</span><span>${money(i.price * i.qty)}</span></div>`).join('') : '';
    main.innerHTML = `
      <div class="lab-tp-bar">
        <div><h1>Table Plan</h1><p>Choose a table to open its bill · ${list.length} tables</p></div>
        <div class="lab-tp-actions">
          <button class="btn g" onclick="labOrder('Takeaway')">Parcel order</button>
          <button class="btn g" onclick="labOrder('Zomato')">Zomato</button>
          <button class="btn g" onclick="labOrder('Swiggy')">Swiggy</button>
        </div>
      </div>
      <div class="lab-tp-metrics">
        <div><small>Tables</small><b>${list.length}</b></div>
        <div><small>Running</small><b>${running.length}</b></div>
        <div><small>Available</small><b>${list.filter(x => labTableState(x) === 'Available').length}</b></div>
        <div><small>Running total</small><b>${money(running.reduce((a, x) => a + tot(x), 0))}</b></div>
      </div>
      <div class="lab-tp-split">
        <section class="card lab-tp-panel">
          <div class="lab-tp-head"><h2>Dining area</h2>
            <span class="lab-tp-legend"><i class="free"></i>Available <i class="running"></i>Running <i class="qr"></i>QR order</span></div>
          <div class="lab-tp-tiles">${list.map(x => { const s = labTableState(x); return `
            <button type="button" class="lab-tp-tile ${cls(s)} ${x === t ? 'sel' : ''}" data-t="${esc(x)}" onclick="labPickTable(this.dataset.t)" ondblclick="labOpenTable(this.dataset.t)">
              <b>${esc(x)}</b><small>${s === 'Running' ? money(tot(x)) : '&nbsp;'}</small><span class="lab-tp-st ${cls(s)}">${s}</span>
            </button>`; }).join('') || '<p class="muted">No tables yet. Add them in Dining Tables &amp; Areas.</p>'}</div>
        </section>
        <section class="card lab-tp-panel">
          <div class="lab-tp-head"><h2>Selected table</h2></div>
          ${t ? `<div class="lab-tp-sel">
            <h1>${esc(t)}</h1><span class="lab-tp-st ${cls(st)}">${st}</span>
            ${k ? `<div class="lab-tp-lines">${lines}</div><div class="lab-tp-line lab-tp-total"><span>Total</span><span>${money(tot(t))}</span></div>` : '<p class="muted">No running order on this table.</p>'}
            <button class="btn" style="width:100%;margin-top:12px" data-t="${esc(t)}" onclick="labOpenTable(this.dataset.t)">${k ? 'Open bill' : 'Start new bill'}</button>
          </div>` : ''}
        </section>
      </div>`;
  }
  window.labPickTable = x => { labSelTable = x; scrTablePlan(); };
  window.labOpenTable = x => { go('bill'); if (cur === 'bill') switchTable(x); };
  window.labOrder = ch => { go('bill'); if (cur === 'bill') setBillingChannel(ch); };
  SCREENS.tables = scrTablePlan;

  // Billing Desk: the horizontal table strip moves to the Table Plan; add a way back.
  const origBill = scrBill;
  scrBill = function(){
    const r = origBill.apply(this, arguments);
    const title = document.querySelector('#main .horeca-pos-title > div');
    if (title && !document.getElementById('lab-back-tables')) {
      const b = document.createElement('button');
      b.id = 'lab-back-tables'; b.type = 'button'; b.className = 'btn g sm';
      b.textContent = '← Table Plan';
      b.onclick = () => go('tables');
      title.prepend(b);
    }
    return r;
  };
  SCREENS.bill = scrBill;

  // After a dine-in bill is settled, "New Bill / Select Table" returns to the Table Plan.
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('#mbox button');
    if (!b || !/^New Bill \/ Select Table/.test(b.innerText.trim()) || B.channel !== 'Dine-In') return;
    e.preventDefault(); e.stopImmediatePropagation();
    closeModal(); go('tables');
  }, true);
})();
