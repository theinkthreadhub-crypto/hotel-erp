import { planQrInvoice } from '../cloud/src/qr_invoice_plan.js';
function runTests(plan){
  const equal=(a,b)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error(JSON.stringify({expected:b,actual:a}));};
  const line=(o='q1',n=2000,m='tea')=>({src:'qr',qr_order_id:o,mid:m,qtyMilli:n});
  const order=(o='q1',s='s1',status='done',table='T1',n=2000)=>({id:o,sessionId:s,status,table,items:[{mid:'tea',qtyMilli:n}]});
  const make=()=>({bill:{id:'b1',table:'T1',items:[line()],totalPaise:10000,mode:'Cash'},cart:[line()],orders:[order()],completeSessionIds:['s1'],tenders:[{mode:'Cash',amountPaise:10000,evidence:'operator-confirmed'}]});
  const cases=[
    ['full cash invoice',x=>equal(plan(x).closeSessionIds,['s1'])],
    ['separate guest same table',x=>{x.orders.push(order('q2','s2'));x.completeSessionIds.push('s2');equal(plan(x).closeSessionIds,['s1']);}],
    ['pending order blocks session',x=>{x.orders.push(order('q2','s1','pending'));equal(plan(x).closeSessionIds,[]);}],
    ['accepted outstanding order blocks session',x=>{x.orders.push(order('q2'));equal(plan(x).closeSessionIds,[]);}],
    ['partial quantity',x=>{x.bill.items=[line('q1',1000)];const p=plan(x);equal(p.allocations[0].qtyMilli,1000);equal(p.closeSessionIds,[]);}],
    ['two invoices pay remaining quantity',x=>{x.bill.items=[line('q1',1000)];x.allocations=[{billId:'old',orderId:'q1',mid:'tea',qtyMilli:1000,paid:true}];equal(plan(x).closeSessionIds,['s1']);}],
    ['unpaid prior allocation blocks closure',x=>{x.bill.items=[line('q1',1000)];x.allocations=[{billId:'old',orderId:'q1',mid:'tea',qtyMilli:1000,paid:false}];equal(plan(x).closeSessionIds,[]);}],
    ['credit invoice links but stays open',x=>{x.bill.mode='Credit';x.tenders=[{mode:'Credit',amountPaise:10000,evidence:'operator-confirmed'}];const p=plan(x);equal(p.allocations[0].paid,false);equal(p.closeSessionIds,[]);}],
    ['unverified UPI stays open',x=>{x.bill.mode='UPI';x.tenders=[{mode:'UPI',amountPaise:10000,evidence:'operator-confirmed'}];equal(plan(x).closeSessionIds,[]);}],
    ['verified UPI closes',x=>{x.bill.mode='UPI';x.tenders=[{mode:'UPI',amountPaise:10000,evidence:'provider-verified'}];equal(plan(x).closeSessionIds,['s1']);}],
    ['valid split',x=>{x.bill.mode='Split';x.tenders=[{mode:'Cash',amountPaise:4000,evidence:'operator-confirmed'},{mode:'Card',amountPaise:6000,evidence:'provider-verified'}];equal(plan(x).closeSessionIds,['s1']);}],
    ['partial payment or mismatch',x=>{x.tenders[0].amountPaise=9999;equal(plan(x).closeSessionIds,[]);}],
    ['foreign table rejected',x=>{x.orders[0].table='T2';equal(plan(x).code,'WRONG_TABLE_OR_ORDER');}],
    ['unknown order rejected',x=>{x.orders=[];equal(plan(x).code,'WRONG_TABLE_OR_ORDER');}],
    ['unaccepted order rejected',x=>{x.orders[0].status='pending';equal(plan(x).code,'ORDER_NOT_ACCEPTED');}],
    ['missing cart provenance rejected',x=>{x.cart=[];equal(plan(x).code,'QUANTITY_CONFLICT');}],
    ['over-allocation rejected',x=>{x.bill.items=[line('q1',3000)];x.cart=x.bill.items;equal(plan(x).code,'QUANTITY_CONFLICT');}],
    ['idempotent replay',x=>{x.allocations=plan(x).allocations;x.cart=[];equal(plan(x),{ok:true,allocations:[],closeSessionIds:[],replay:true});}],
    ['conflicting replay rejected',x=>{x.allocations=plan(x).allocations;x.bill.items=[line('q1',1000)];equal(plan(x).code,'BILL_PROVENANCE_CONFLICT');}],
    ['legacy bill unchanged',x=>{x.bill.items=[{mid:'tea',qtyMilli:2000}];equal(plan(x),{ok:true,allocations:[],closeSessionIds:[],replay:false});}],
    ['incomplete session snapshot stays open',x=>{x.completeSessionIds=[];equal(plan(x).closeSessionIds,[]);}],
    ['cancelled bill rejected',x=>{x.bill.cancelled=true;equal(plan(x).code,'INVALID_INPUT');}],
    ['rejected guest order does not block',x=>{x.orders.push(order('q2','s1','rejected'));equal(plan(x).closeSessionIds,['s1']);}],
    ['duplicate allocation record rejected',x=>{const a={billId:'old',orderId:'q1',mid:'tea',qtyMilli:1000,paid:true};x.allocations=[a,a];equal(plan(x).code,'INVALID_LEDGER');}],
    ['wrong tender mode stays open',x=>{x.bill.mode='Credit';equal(plan(x).closeSessionIds,[]);}],
    ['replay cannot strip QR tags',x=>{x.allocations=plan(x).allocations;x.bill.items=[];equal(plan(x).code,'BILL_PROVENANCE_CONFLICT');}],
    ['malformed tagged line fails closed',x=>{delete x.bill.items[0].qr_order_id;equal(plan(x).code,'INVALID_PROVENANCE');}]
  ];
  for(const [name,fn] of cases){try{fn(make());}catch(e){throw Error(name+': '+e.message);}}
  return cases.map(([name])=>name);
}
const passed=runTests(planQrInvoice);
for(const name of passed) console.log('PASS '+name);
console.log(passed.length+' cases passed');
