// Staging-only pure QR invoice planner. Not imported by the production worker.
// Quantities are integer thousandths; monetary amounts are integer paise.
// Caller must supply canonical server-side bill/cart, hotel-scoped complete order snapshots,
// durable prior allocations and authenticated payment evidence, under a single transaction.
// Do not call with raw browser input. Persist allocations and closure atomically.
export function planQrInvoice({bill,cart,orders,allocations=[],completeSessionIds=[],tenders=[]}){
  // All inputs must originate from authenticated, authoritative storage, inside one transaction.
  const fail=code=>({ok:false,code});
  const id=v=>typeof v==='string'&&v.length>0&&v.length<=160;
  const qty=v=>Number.isSafeInteger(v)&&v>0;
  const key=(a,b)=>JSON.stringify([a,b]);
  const add=(m,k,n)=>{const total=(m.get(k)||0)+n;if(!Number.isSafeInteger(total))throw new Error('QUANTITY_OVERFLOW');m.set(k,total);};
  if(!bill||!id(bill.id)||!id(bill.table)||bill.cancelled||!Array.isArray(bill.items)||!Array.isArray(cart)||!Array.isArray(orders)||!Array.isArray(allocations)||!Array.isArray(completeSessionIds)||!Array.isArray(tenders))return fail('INVALID_INPUT');
  const all=new Map(), ordered=new Map(), current=new Map(), claimed=new Map(), used=new Map(), paid=new Map(), replay=new Map(), rows=new Set(), touched=new Set();
  function collect(lines,map){
    for(const l of lines){
      if(!l||typeof l!=='object')throw new Error('INVALID_LINE');
      if(l.src!=='qr'&&!l.qr_order_id)continue;
      if(l.src!=='qr'||!id(l.qr_order_id)||!id(l.mid)||!qty(l.qtyMilli))throw new Error('INVALID_PROVENANCE');
      add(map,key(l.qr_order_id,l.mid),l.qtyMilli);
    }
  }
  try{
    collect(bill.items,claimed);
    if(!claimed.size){
      if(allocations.some(a=>a?.billId===bill.id))return fail('BILL_PROVENANCE_CONFLICT');
      return {ok:true,allocations:[],closeSessionIds:[],replay:false};
    }
    for(const o of orders){
      if(!o||!id(o.id)||!id(o.sessionId)||!id(o.table)||!['pending','accepted','done','rejected'].includes(o.status)||!Array.isArray(o.items)||all.has(o.id))return fail('INVALID_ORDER');
      all.set(o.id,o);
      for(const l of o.items){
        if(!l||!id(l.mid)||!qty(l.qtyMilli))return fail('INVALID_ORDER_LINE');
        add(ordered,key(o.id,l.mid),l.qtyMilli);
      }
    }
    for(const a of allocations){
      if(!a||!id(a.billId)||!id(a.orderId)||!id(a.mid)||!qty(a.qtyMilli)||typeof a.paid!=='boolean')return fail('INVALID_LEDGER');
      const row=JSON.stringify([a.billId,a.orderId,a.mid]), k=key(a.orderId,a.mid);
      if(rows.has(row)||!ordered.has(k))return fail('INVALID_LEDGER');
      rows.add(row);add(used,k,a.qtyMilli);
      if(used.get(k)>ordered.get(k))return fail('INVALID_LEDGER');
      if(a.paid)add(paid,k,a.qtyMilli);
      if(a.billId===bill.id)replay.set(k,a.qtyMilli);
    }
    if(replay.size){
      if(replay.size!==claimed.size||[...claimed].some(([k,v])=>replay.get(k)!==v))return fail('BILL_PROVENANCE_CONFLICT');
      if([...claimed].some(([k])=>all.get(JSON.parse(k)[0])?.table!==bill.table))return fail('WRONG_TABLE');
      return {ok:true,allocations:[],closeSessionIds:[],replay:true};
    }
    collect(cart,current);
    for(const [k,n] of claimed){
      const [orderId]=JSON.parse(k),o=all.get(orderId);
      if(!o||o.table!==bill.table)return fail('WRONG_TABLE_OR_ORDER');
      if(!['accepted','done'].includes(o.status))return fail('ORDER_NOT_ACCEPTED');
      if(n>(current.get(k)||0)||n+(used.get(k)||0)>(ordered.get(k)||0))return fail('QUANTITY_CONFLICT');
      touched.add(o.sessionId);
    }
    // Invoice allocation and payment evidence are deliberately separate.
    // Explicit policy: operator-confirmed cash/card; provider-verified UPI/card.
    // Credit, unknown tenders, missing evidence and invalid sums never count as paid.
    const validTender=t=>t&&qty(t.amountPaise)&&(
      (['Cash','Card'].includes(t.mode)&&t.evidence==='operator-confirmed')||
      (['UPI','Card'].includes(t.mode)&&t.evidence==='provider-verified'));
    const tenderTotal=tenders.reduce((s,t)=>s+(Number.isSafeInteger(t?.amountPaise)?t.amountPaise:0),0);
    const modeMatches=bill.mode==='Split'?tenders.length>=2:
      tenders.length===1&&bill.mode===tenders[0]?.mode;
    const fullPaid=modeMatches&&Number.isSafeInteger(bill.totalPaise)&&bill.totalPaise>0&&
      Number.isSafeInteger(tenderTotal)&&tenderTotal===bill.totalPaise&&
      tenders.length>0&&tenders.every(validTender);
    const newRows=[];
    for(const [k,n] of claimed){
      const [orderId,mid]=JSON.parse(k);
      newRows.push({billId:bill.id,orderId,mid,qtyMilli:n,paid:fullPaid});
      if(fullPaid)add(paid,k,n);
    }
    const complete=new Set(completeSessionIds), close=[];
    if(fullPaid)for(const sessionId of touched){
      if(!complete.has(sessionId))continue;
      const sessionOrders=orders.filter(o=>o.sessionId===sessionId);
      if(sessionOrders.every(o=>o.table===bill.table&&(
        o.status==='rejected'||(['accepted','done'].includes(o.status)&&o.items.length>0&&o.items.every(l=>paid.get(key(o.id,l.mid))===ordered.get(key(o.id,l.mid))))
      )))close.push(sessionId);
    }
    return {ok:true,allocations:newRows,closeSessionIds:close.sort(),replay:false};
  }catch(e){return fail(e instanceof Error?e.message:'INVALID_INPUT');}
}
