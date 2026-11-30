"""Private V0.8 experimental review server; never publish or use real customer data."""
import os, json, sqlite3, secrets, hashlib, hmac, datetime, time, threading, socket, webbrowser, sys, io, re
from pathlib import Path
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs, quote
import qrcode
import finance
import qr_guest
from html import escape
from qrcode.image.svg import SvgPathImage

ROOT=Path(__file__).resolve().parent
DB=Path(os.environ.get('HORECA_TEST_DB',ROOT/'review.sqlite3'))
PORT=int(os.environ.get('HORECA_TEST_PORT','8765'))
LOCK=threading.RLock()
SESS={}
def now(): return datetime.date.today().isoformat()
@contextmanager
def conn():
 c=sqlite3.connect(DB,timeout=10);c.row_factory=sqlite3.Row
 try:
  with c:yield c
 finally:c.close()
def hashpw(p,s=None):
 s=s or secrets.token_hex(16)
 return s+'$'+hashlib.pbkdf2_hmac('sha256',p.encode(),bytes.fromhex(s),180000).hex()
def checkpw(p,h): return bool(h and hmac.compare_digest(hashpw(p,h.split('$')[0]),h))
def init():
 with conn() as c:
  c.executescript('''CREATE TABLE IF NOT EXISTS properties(id TEXT PRIMARY KEY,name TEXT,plan TEXT,expiry TEXT,status TEXT,username TEXT,pw TEXT,invite TEXT,invite_until REAL,qrkey TEXT,state TEXT,rev INTEGER DEFAULT 0); CREATE TABLE IF NOT EXISTS qr_orders(id TEXT PRIMARY KEY,property TEXT,table_id TEXT,items TEXT,note TEXT,created TEXT,status TEXT);''')
  finance.init(c)
  qr_guest.init(c)
  c.execute('CREATE TABLE IF NOT EXISTS qr_requests(property TEXT, table_id TEXT, request_id TEXT, fingerprint TEXT NOT NULL, order_id TEXT NOT NULL, PRIMARY KEY(property,table_id,request_id))')
  for id,name,plan in [('HRC-1001','Grand Demo Hotel','Hotel'),('HRC-1002','Urban Dining','Restaurant'),('HRC-1003','Demo Coffee House','Café'),('HRC-1004','Grand Demo Hospitality','Complete')]:
   c.execute('INSERT OR IGNORE INTO properties VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(id,name,plan,'2035-12-31','Active','owner',hashpw('Review@2026'),None,0,secrets.token_urlsafe(24),None,0))
def public(r): return {k:r[k] for k in ['id','name','plan','expiry','status','username']}
def active(r): return r and r['status']=='Active' and r['expiry']>=now()
def lanip():
 if os.environ.get('HORECA_LAN_IP'): return os.environ['HORECA_LAN_IP']
 try:
  with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as s: s.connect(('192.0.2.1',80)); return s.getsockname()[0]
 except OSError: return '127.0.0.1'
class Handler(BaseHTTPRequestHandler):
 def send(self,obj,code=200,kind='application/json; charset=utf-8',cookie=None):
  b=json.dumps(obj,ensure_ascii=False).encode() if isinstance(obj,(dict,list)) else obj.encode() if isinstance(obj,str) else obj
  self.send_response(code);self.send_header('Content-Type',kind);self.send_header('Content-Length',str(len(b)));self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Referrer-Policy','no-referrer');self.send_header('X-Frame-Options','DENY');self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  if cookie is not None:self.send_header('Set-Cookie',f'hrc_session={cookie}; HttpOnly; SameSite=Strict; Path=/')
  self.end_headers();self.wfile.write(b)
 def err(self,msg,code=400):return self.send({'error':msg},code)
 def sess(self):
  m=re.search(r'(?:^|;\s*)hrc_session=([^;]+)',self.headers.get('Cookie','')); s=SESS.get(m.group(1)) if m else None
  return s if s and s[2]>time.time() else None
 def local(self): return self.client_address[0] in ('127.0.0.1','::1') and self.headers.get('Host','').split(':')[0] in ('127.0.0.1','localhost')
 def body(self):
  n=int(self.headers.get('Content-Length','0'))
  if n<0 or n>4_000_000:raise ValueError('Invalid request size')
  v=json.loads(self.rfile.read(n) or b'{}')
  if not isinstance(v,dict):raise ValueError('Expected JSON object')
  return v
 def route(self):return urlsplit(self.path).path
 def query(self):return {k:v[0] for k,v in parse_qs(urlsplit(self.path).query).items()}
 def owner(self,c):
  s=self.sess();r=c.execute('SELECT * FROM properties WHERE id=?',(s[1],)).fetchone() if s and s[0]=='owner' else None
  return r if active(r) else None
 def admin(self):s=self.sess();return s and s[0]=='admin'
 def qrlookup(self,c,k,t):
  r=c.execute('SELECT * FROM properties WHERE qrkey=?',(k,)).fetchone()
  if not active(r) or r['plan']=='Hotel' or not r['state']:return None,None
  d=json.loads(r['state']);valid=['TAKEAWAY'] if r['plan']=='Café' else ['TAKEAWAY']+[x['id'] for x in d.get('tables',[])]
  return (r,d) if t in valid else (None,None)
 def do_GET(self):
  p=self.route();q=self.query()
  try:
   with LOCK,conn() as c:
    if p=='/menu': return self.send((ROOT/'menu.html').read_bytes(),kind='text/html; charset=utf-8')
    if p=='/api/menu':
     r,d=self.qrlookup(c,q.get('k',''),q.get('t',''))
     if not r:return self.err('QR is unavailable or expired',404)
     return self.send({'name':r['name'],'table':q['t'],'menu':[{'id':x['id'],'name':x['name'],'category':x['category'],'price':x['price']} for x in d['menu']],'enabled':qr_guest.config(c,r['id'])['enabled']})
    if not self.local():return self.err('ERP and admin access are local-PC only. Use the QR menu link.',403)
    if p=='/':return self.send((ROOT/'index.html').read_bytes(),kind='text/html; charset=utf-8')
    if p=='/api/session':
     if self.admin():return self.send({'role':'admin'})
     r=self.owner(c);return self.send({'role':'owner','property':public(r),'state':json.loads(r['state']) if r['state'] else None,'rev':r['rev']}) if r else self.send({'role':None})
    if p=='/api/properties':
     if not self.admin():return self.err('Admin required',403)
     return self.send([public(r) for r in c.execute('SELECT * FROM properties ORDER BY id')])
    r=self.owner(c)
    if not r:return self.err('Sign in required or subscription inactive',403)
    if p in ('/api/qr-orders','/api/qr-config','/api/qr-print','/api/qr','/api/qr-image') and r['plan']=='Hotel':return self.err('QR not permitted',403)
    if p=='/api/qr-config':return self.send(qr_guest.config(c,r['id']))
    if p=='/api/qr-orders':return self.send([dict(x)|{'items':json.loads(x['items'])} for x in c.execute("""SELECT o.*,g.name AS customer,g.phone AS phone,g.order_key AS order_key FROM qr_orders o LEFT JOIN qr_guest_orders go ON go.order_id=o.id LEFT JOIN qr_guests g ON g.token_hash=go.guest_hash WHERE o.property=? ORDER BY o.created DESC,o.id DESC""",(r['id'],))])
    if p=='/api/qr-print':
     d=json.loads(r['state'] or '{}');locations=['TAKEAWAY'] if r['plan']=='Café' else [x['id'] for x in d.get('tables',[])]+['TAKEAWAY']
     if q.get('tables'):
      requested=q['tables'].split(',');locations=[x for x in locations if x in requested]
     if not locations:return self.err('Select QR locations')
     cards=[]
     for t in locations:
      url=f'http://{lanip()}:{PORT}/menu?k={quote(r["qrkey"])}&t={quote(t)}'
      out=io.BytesIO();qrcode.make(url,image_factory=SvgPathImage,box_size=8,border=4).save(out)
      import base64
      cards.append('<article><strong>'+escape(r['name'])+'</strong><h2>'+escape(t)+'</h2><img alt="QR" src="data:image/svg+xml;base64,'+base64.b64encode(out.getvalue()).decode()+'"><p>Scan to order · Connect to our Wi-Fi</p></article>')
     return self.send('<!doctype html><meta charset="utf-8"><title>Print table QR cards</title><style>body{font:14px Segoe UI,Arial;color:#20262e;margin:15px}main{display:grid;grid-template-columns:repeat(2,1fr);gap:10mm}article{border:1px solid #20262e;text-align:center;break-inside:avoid;padding:6mm}h2{margin:4px;color:#ad4712}img{width:48mm;height:48mm}button{padding:10px;margin-bottom:12px}@page{size:A4;margin:10mm}@media print{button{display:none}body{margin:0}}</style><button onclick="window.print()">Print all selected QR cards</button><main>'+''.join(cards)+'</main>',kind='text/html; charset=utf-8')
    if p in ['/api/qr','/api/qr-image']:
     t=q.get('t',''); rr,d=self.qrlookup(c,r['qrkey'],t)
     if not rr:return self.err('Table not available',404)
     url=f'http://{lanip()}:{PORT}/menu?k={quote(r["qrkey"])}&t={quote(t)}'
     if p=='/api/qr':return self.send({'url':url})
     out=io.BytesIO();qrcode.make(url,image_factory=SvgPathImage,box_size=8,border=4).save(out);return self.send(out.getvalue(),kind='image/svg+xml')
    return self.err('Not found',404)
  except Exception:
   self.err('Local server error',500)
 def do_POST(self):
  p=self.route()
  try:
   origin=self.headers.get('Origin'); host=self.headers.get('Host','')
   if origin and origin!='http://'+host:return self.err('Cross-origin request denied',403)
   if self.headers.get('Content-Type','').split(';')[0]!='application/json':return self.err('JSON required',415)
   v=self.body()
   with LOCK,conn() as c:
    if p in ('/api/guest-start','/api/guest-history'):
     r,d=self.qrlookup(c,v.get('k',''),v.get('t',''))
     if not r:return self.err('QR unavailable',404)
     if p=='/api/guest-start':
      result=qr_guest.start(c,r,v['t'],v);c.commit();return self.send(result)
     g=qr_guest.guest(c,r['id'],v['t'],v.get('token'))
     return self.send(qr_guest.history(c,r,d,g))
    if p=='/api/order':
     r,d=self.qrlookup(c,v.get('k',''),v.get('t',''))
     if not r:return self.err('QR unavailable',404)
     g=qr_guest.guest(c,r['id'],v['t'],v.get('token'))
     if not isinstance(v.get('items'),dict):return self.err('Invalid items')
     valid={x['id'] for x in d['menu']}; items=v['items']
     if not items or len(items)>40 or any(k not in valid or type(q)!=int or not 1<=q<=30 for k,q in items.items()):return self.err('Invalid order quantities or menu item')
     request=v.get('request_id');note=str(v.get('note',''))[:200]
     if not isinstance(request,str) or not re.fullmatch(r'[A-Za-z0-9_-]{16,100}',request):return self.err('Invalid request ID')
     fingerprint=hashlib.sha256(json.dumps({'items':items,'note':note,'guest':g['token_hash']},sort_keys=True,ensure_ascii=False).encode()).hexdigest()
     previous=c.execute('SELECT * FROM qr_requests WHERE property=? AND table_id=? AND request_id=?',(r['id'],v['t'],request)).fetchone()
     if previous:
      if previous['fingerprint']!=fingerprint:return self.err('Request ID reused with different items',409)
      return self.send({'id':previous['order_id'],'replayed':True})
     if g['status']!='Open' or not qr_guest.config(c,r['id'])['enabled']:return self.err('Ordering is closed for this session',403)
     id='QR-'+secrets.token_hex(5).upper()
     c.execute('INSERT INTO qr_orders VALUES(?,?,?,?,?,?,?)',(id,r['id'],v['t'],json.dumps(items),note,datetime.datetime.now().isoformat(timespec='seconds'),'Pending'))
     qr_guest.bind_order(c,g,id,items,{x['id']:x for x in d['menu']})
     c.execute('INSERT INTO qr_requests VALUES(?,?,?,?,?)',(r['id'],v['t'],request,fingerprint,id));c.commit()
     return self.send({'id':id,'replayed':False})
    if not self.local():return self.err('Local PC only',403)
    if p=='/api/login':
     if v.get('property')=='SUPER' and v.get('username')=='admin' and v.get('password')=='AdminReview@2026':role,id='admin','SUPER'
     else:
      r=c.execute('SELECT * FROM properties WHERE id=?',(str(v.get('property','')).upper(),)).fetchone()
      if not active(r) or v.get('username')!=r['username'] or not checkpw(str(v.get('password','')),r['pw']):return self.err('Incorrect credentials or inactive subscription',403)
      role,id='owner',r['id']
     old=re.search(r'(?:^|;\s*)hrc_session=([^;]+)',self.headers.get('Cookie',''))
     if old:SESS.pop(old.group(1),None)
     token=secrets.token_urlsafe(32);SESS[token]=(role,id,time.time()+8*3600);return self.send({'role':role},cookie=token)
    if p=='/api/logout':
     m=re.search(r'(?:^|;\s*)hrc_session=([^;]+)',self.headers.get('Cookie',''));SESS.pop(m.group(1),None) if m else None;return self.send({'ok':True},cookie='')
    if p=='/api/activate':
     r=c.execute('SELECT * FROM properties WHERE id=?',(str(v.get('property','')).upper(),)).fetchone();pw=str(v.get('password',''))
     if not r or r['status']!='Invited' or r['expiry']<now() or not r['invite'] or r['invite_until']<time.time() or not hmac.compare_digest(r['invite'],str(v.get('code',''))):return self.err('Invalid or expired invitation',403)
     if len(pw)<10 or len(pw)>128:return self.err('Use 10–128 characters')
     c.execute('UPDATE properties SET pw=?,status="Active",invite=NULL,invite_until=0 WHERE id=?',(hashpw(pw),r['id']));c.commit();return self.send({'ok':True})
    if p in ['/api/create','/api/update']:
     if not self.admin():return self.err('Admin required',403)
     plan=v.get('plan');expiry=v.get('expiry','');name=str(v.get('name','')).strip()[:100]
     if plan not in ['Hotel','Restaurant','Café','Complete'] or not name:return self.err('Name and valid plan required')
     datetime.date.fromisoformat(expiry)
     if p=='/api/create':
      id='HRC-'+secrets.token_hex(3).upper();code=secrets.token_urlsafe(12);username=str(v.get('username','owner')).strip()[:60] or 'owner';c.execute('INSERT INTO properties VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(id,name,plan,expiry,'Invited',username,None,code,time.time()+86400,secrets.token_urlsafe(24),None,0));return self.send({'id':id,'username':username,'code':code})
     r=c.execute('SELECT * FROM properties WHERE id=?',(v.get('id'),)).fetchone()
     if not r:return self.err('Property not found',404)
     status=v.get('status');allowed=['Invited','Suspended'] if not r['pw'] else ['Active','Suspended']
     if status not in allowed:return self.err('Invalid status')
     c.execute('UPDATE properties SET name=?,plan=?,expiry=?,status=?,rev=rev+1 WHERE id=?',(name,plan,expiry,status,r['id']));return self.send({'ok':True})
    r=self.owner(c)
    if not r:return self.err('Sign in required or subscription inactive',403)
    if p=='/api/qr-config':
     if r['plan']=='Hotel':return self.err('QR not permitted',403)
     if type(v.get('enabled')) is not bool:return self.err('Invalid setting')
     minutes=finance.integer(v.get('minutes'),1,180)
     c.execute('INSERT INTO qr_settings VALUES(?,?,?) ON CONFLICT(property) DO UPDATE SET enabled=excluded.enabled,minutes=excluded.minutes',(r['id'],int(v['enabled']),minutes));c.commit()
     return self.send(qr_guest.config(c,r['id']))
    if p=='/api/guest-release':
     if r['plan']=='Hotel':return self.err('QR not permitted',403)
     t=v.get('table')
     g=c.execute("SELECT * FROM qr_guests WHERE property=? AND table_id=? AND status='Open'",(r['id'],t)).fetchone()
     if not g:return self.err('No open guest session',404)
     if c.execute("SELECT 1 FROM qr_guest_orders go JOIN qr_orders o ON o.id=go.order_id WHERE go.guest_hash=? AND o.status IN ('Pending','Accepted')",(g['token_hash'],)).fetchone():return self.err('Settle or reject orders first',409)
     c.execute("UPDATE qr_guests SET status='Closed' WHERE token_hash=?",(g['token_hash'],));c.commit();return self.send({'ok':True})
    if p=='/api/accept-qr':
     if r['plan']=='Hotel':return self.err('QR not permitted',403)
     if v.get('rev')!=r['rev']:return self.err('Another change was saved. Reload before editing.',409)
     o=c.execute('SELECT * FROM qr_orders WHERE id=? AND property=? AND status="Pending"',(v.get('id'),r['id'])).fetchone()
     if not o:return self.err('Order already processed or unavailable',409)
     rr,d=self.qrlookup(c,r['qrkey'],o['table_id'])
     if not rr:return self.err('Table no longer available',409)
     incoming=json.loads(o['items']);menu={x['id'] for x in d['menu']}
     if not set(incoming)<=menu:return self.err('Menu changed; review or reject order',409)
     g=qr_guest.order_guest(c,o['id'],r['id'])
     key=g['order_key'] if g else ('O-'+o['id'] if o['table_id']=='TAKEAWAY' else o['table_id'])
     orders=d.setdefault('orders',{});old=orders.get(key,{});combined=dict(old.get('cart',{}))
     for item,qty in incoming.items():
      combined[item]=finance.integer(combined.get(item,0)+qty,1,999)
     channel='Takeaway' if o['table_id']=='TAKEAWAY' else 'Dine-in'
     orders[key]={'cart':combined,'discount':old.get('discount',0),'discount_type':old.get('discount_type','INR'),'channel':channel}
     serial=finance.integer(d.get('serial',1001),1)
     tickets=d.setdefault('tickets',[]);existing={x['id'] for x in tickets}
     while 'K-'+str(serial) in existing:serial+=1
     tickets.insert(0,{'id':'K-'+str(serial),'key':key,'items':incoming,'status':'Pending','time':datetime.datetime.now().isoformat(timespec='seconds')})
     qr_guest.accept(c,o['id'],'K-'+str(serial),r['id'])
     d['serial']=serial+1
     d.setdefault('audit',[]).insert(0,{'time':datetime.datetime.now().isoformat(timespec='seconds'),'user':'Owner','event':'Accepted '+o['id']+' · KOT created'})
     c.execute('UPDATE qr_orders SET status="Accepted" WHERE id=? AND property=?',(o['id'],r['id']))
     c.execute('UPDATE properties SET state=?,rev=rev+1 WHERE id=?',(json.dumps(d,ensure_ascii=False),r['id']))
     c.commit();return self.send({'state':d,'rev':r['rev']+1,'key':key})
    if p=='/api/finance':
     result=finance.execute(c,r,v)
     if v.get('kind')=='checkout' and not result['replayed']:
      bill=next(b for b in result['state']['bills'] if b['id']==result['bill_id']);qr_guest.settle(c,r['id'],v.get('order_key'),bill)
     c.commit();return self.send(result)
    if p=='/api/save':
     if v.get('rev')!=r['rev']:return self.err('Another change was saved. Reload before editing.',409)
     d=v.get('state')
     if not isinstance(d,dict) or not isinstance(d.get('menu'),list) or not isinstance(d.get('tables'),list):return self.err('Invalid workspace data')
     finance.protect_snapshot(json.loads(r['state']) if r['state'] else {},d)
     if v.get('accept'):
      return self.err('Use the dedicated QR acceptance endpoint',409)
     c.execute('UPDATE properties SET state=?,rev=rev+1 WHERE id=?',(json.dumps(d,ensure_ascii=False),r['id']));c.commit();return self.send({'rev':r['rev']+1})
    if p=='/api/reject':
     if r['plan']=='Hotel':return self.err('QR not permitted',403)
     c.execute('UPDATE qr_orders SET status="Rejected" WHERE id=? AND property=? AND status="Pending"',(v.get('id'),r['id']));return self.send({'ok':True})
    return self.err('Not found',404)
  except finance.CommandError as e:self.err(str(e),e.status)
  except (ValueError,TypeError,KeyError):self.err('Invalid request')
  except Exception:self.err('Local server error',500)
if __name__=='__main__':
 init();server=ThreadingHTTPServer(('0.0.0.0',PORT),Handler);print(f'HoReCa One test: http://127.0.0.1:{PORT} | Phone QR network: {lanip()}:{PORT}\nPrivate Wi-Fi only. Press Ctrl+C to stop.',flush=True)
 if '--no-browser' not in sys.argv:threading.Timer(.6,lambda:webbrowser.open(f'http://127.0.0.1:{PORT}')).start()
 try:server.serve_forever()
 except KeyboardInterrupt:server.server_close()
