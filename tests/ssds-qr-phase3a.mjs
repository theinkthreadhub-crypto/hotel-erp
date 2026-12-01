// Tests execute the shipped QR functions in an isolated VM. No real requests or printers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../hotel_erp.html',import.meta.url),'utf8');
function span(a,b){const i=html.indexOf(a),j=html.indexOf(b,i+a.length);assert(i>=0&&j>i,a);return html.slice(i,j)}
const nodes=new Map(), requests=[], messages=[], timers=[];
function element(tag){return {tag,children:[],textContent:'',innerHTML:'',isConnected:true,style:{removeProperty(){}},setAttribute(){},appendChild(n){this.children.push(n);if(n.id)nodes.set(n.id,n)},remove(){nodes.delete(this.id)}}}
const body=element('body'),print=element('div'),settings=element('div');
nodes.set('print',print);nodes.set('qr-direct',settings);
let modalOpen=false,panels=0,chimes=0,prints=0,failTable=false,renderFail=false,grant=true;
const config={on:true,auto:false,tables:{'T-1':{token:'abc',on:true},'T-2':{token:'def',on:false}},base:'https://synthetic.invalid/q/test/'};
const pending=[{order_id:'g_1',table:'T-1',items:[{name:'<Paneer>',qty:2,price:50}],guest_name:'<Guest>',status:'pending',created_at:1}];
const ctx=vm.createContext({SRV:{on:true,local:true,engine:'sqlite',nativeQr:true,readOnly:false},
activeUser:{name:'Owner',role:'admin'},D:{settings:{tables:['T-1','T-2','T-3'],name:'Synthetic hotel'},qrDone:[]},
document:{body,createElement:element,getElementById:id=>nodes.get(id)},$:(q)=>nodes.get(q.slice(1)),
setTimeout:(f,n)=>{timers.push([f,n]);return timers.length},clearTimeout:()=>{},
screenOn:()=>grant,isManager:()=>true,userPerms:()=>[],isModal:()=>modalOpen,qrPanel:()=>panels++,qrPill:()=>{},playOrderChime:()=>chimes++,toast:s=>messages.push(s),
confirm:()=>true,save:()=>{},esc:s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),
qrSvg:s=>renderFail?'':'<svg>'+s+'</svg>',appPrint:()=>prints++,
srvFetch:async(path,opts={})=>{requests.push([path,opts.body&&JSON.parse(opts.body)]);if(path.startsWith('/api/q/inbound-qr'))return {ok:true,json:async()=>({rows:pending})};if(path==='/api/qr/state')return {ok:true,json:async()=>structuredClone(config)};if(path==='/api/qr/table'){if(failTable)return {ok:false,status:500,json:async()=>({error:'synthetic failure'})};let v=JSON.parse(opts.body);config.tables[v.table]={token:'newcode',on:true};return {ok:true,json:async()=>({ok:true})}}if(path==='/api/qr/settings'){Object.assign(config,JSON.parse(opts.body));return {ok:true,json:async()=>({ok:true})}}throw Error(path)}
});
vm.runInContext(span('let QRS = null, QR_ERR','const QR_CALL ='),ctx);
vm.runInContext(span('const qrTables =','/* ================= WEBSITE BILLING'),ctx);
await vm.runInContext('qrPoll()',ctx);
assert.equal(chimes,1);assert.equal(panels,0);
let alert=nodes.get('ssds-qr-alert');assert(alert);assert(alert.children.some(n=>n.textContent.includes('<Guest>')&&n.textContent.includes('<Paneer>')));
assert(!alert.innerHTML,'Guest content must be text, not HTML');
modalOpen=true;alert.children.find(n=>n.textContent==='View orders').onclick();assert.equal(panels,0);assert(nodes.has('ssds-qr-alert'));
modalOpen=false;alert.children.find(n=>n.textContent==='View orders').onclick();assert.equal(panels,1);assert(!nodes.has('ssds-qr-alert'));
await vm.runInContext('qrPoll()',ctx);assert.equal(chimes,1,'No repeated alert for same ID');
grant=false;assert.equal(vm.runInContext("ssdsQrNotify([{tbl:'T-1',items:[]}])",ctx),false);grant=true;
await vm.runInContext('drawQrDirect()',ctx);assert(settings.innerHTML.includes('QR Control Center'));
await vm.runInContext('qrPoll()',ctx);assert.equal(vm.runInContext('QRS.tables',ctx),undefined,'Native inbox stays distinct');
assert.equal(vm.runInContext("T_ON('T-1')",ctx),true);assert.equal(vm.runInContext("T_ON('T-2')",ctx),false);
vm.runInContext("qrPrint(['T-1','T-1','T-2'])",ctx);assert.equal((print.innerHTML.match(/<svg>/g)||[]).length,1);timers.filter(x=>x[1]===80).at(-1)[0]();assert.equal(prints,1);
renderFail=true;let n=timers.length;vm.runInContext("qrPrint(['T-1'])",ctx);assert.equal(timers.length,n);assert(messages.at(-1).includes('rendering failed'));renderFail=false;
config.on=false;await vm.runInContext('drawQrDirect()',ctx);n=timers.length;vm.runInContext("qrPrint(['T-1'])",ctx);assert.equal(timers.length,n);assert(messages.at(-1).includes('Enable QR ordering'));
failTable=true;await vm.runInContext('qrMakeAll()',ctx);assert(messages.some(x=>x.includes('QR setup incomplete')));assert.equal(config.on,false);
failTable=false;await vm.runInContext('qrMakeAll()',ctx);assert.equal(config.on,true);assert(config.tables['T-3']);assert.equal(config.tables['T-2'].on,false);
console.log('PASS SSDS QR: text-safe popup, duplicate suppression, modal preservation, permissions, native queue/config isolation, one-job bulk print, failure handling and QR switching.');
