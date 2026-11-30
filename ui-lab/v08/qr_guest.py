"""QR guest sessions for the private review environment."""
import json, time, re, secrets, hashlib
from finance import require, money
def init(c):
 c.execute("""CREATE TABLE IF NOT EXISTS qr_guests(
 token_hash TEXT PRIMARY KEY, property TEXT NOT NULL, table_id TEXT NOT NULL,
 name TEXT NOT NULL, phone TEXT NOT NULL, created REAL NOT NULL,
 status TEXT NOT NULL DEFAULT 'Open', bill_id TEXT, order_key TEXT NOT NULL)""")
 c.execute("""CREATE TABLE IF NOT EXISTS qr_guest_orders(
 order_id TEXT PRIMARY KEY, guest_hash TEXT NOT NULL, ticket_id TEXT,
 items_json TEXT NOT NULL, eta REAL)""")
 c.execute("""CREATE TABLE IF NOT EXISTS qr_settings(
 property TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
 minutes INTEGER NOT NULL DEFAULT 20)""")
def config(c,p):
 r=c.execute("SELECT * FROM qr_settings WHERE property=?",(p,)).fetchone()
 return {"enabled":bool(r["enabled"]) if r else True,"minutes":r["minutes"] if r else 20}
def tokenhash(token):
 require(isinstance(token,str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{32,100}",token)),"Customer session required",403)
 return hashlib.sha256(token.encode()).hexdigest()
def guest(c,p,t,token):
 h=tokenhash(token)
 r=c.execute("SELECT * FROM qr_guests WHERE token_hash=? AND property=? AND table_id=?",(h,p,t)).fetchone()
 require(r is not None,"Customer session not found",403)
 return r
def start(c,r,t,v):
 require(config(c,r["id"])["enabled"],"QR ordering is switched off",403)
 require(isinstance(v.get("name"),str) and isinstance(v.get("phone"),str),"Customer name and mobile are required")
 name=v["name"].strip();phone=v["phone"].strip()
 require(2<=len(name)<=80 and any(x.isalpha() for x in name),"Enter customer name")
 require(bool(re.fullmatch(r"[6-9][0-9]{9}",phone)),"Enter a valid 10-digit Indian mobile number")
 token=v.get("token");h=tokenhash(token)
 existing=c.execute("SELECT * FROM qr_guests WHERE token_hash=?",(h,)).fetchone()
 if existing:
  require(existing["property"]==r["id"] and existing["table_id"]==t and existing["name"]==name and existing["phone"]==phone and existing["status"]=="Open","Session cannot be reused",409)
  return {"token":token}
 if t!="TAKEAWAY":
  occupied=c.execute("SELECT 1 FROM qr_guests WHERE property=? AND table_id=? AND status='Open'",(r["id"],t)).fetchone()
  require(not occupied,"A customer session is active at this table. Ask the counter for assistance.",409)
 key=t if t!="TAKEAWAY" else "QG-"+secrets.token_hex(8)
 c.execute("INSERT INTO qr_guests VALUES(?,?,?,?,?,?, 'Open',NULL,?)",(h,r["id"],t,name,phone,time.time(),key))
 return {"token":token}
def bind_order(c,g,oid,items,menu):
 snapshot=[{"id":id,"name":menu[id]["name"],"qty":q,"price":money(menu[id]["price"])} for id,q in items.items()]
 c.execute("INSERT INTO qr_guest_orders VALUES(?,?,NULL,?,NULL)",(oid,g["token_hash"],json.dumps(snapshot,ensure_ascii=False)))
def history(c,r,d,g):
 tickets={x["id"]:x for x in d.get("tickets",[])}
 rows=c.execute("""SELECT o.id,o.status,o.created,go.items_json,go.ticket_id,go.eta
 FROM qr_guest_orders go JOIN qr_orders o ON o.id=go.order_id
 WHERE go.guest_hash=? AND o.property=? ORDER BY o.created,o.id""",(g["token_hash"],r["id"])).fetchall()
 orders=[]
 for x in rows:
  status=x["status"];ticket=tickets.get(x["ticket_id"])
  if status=="Accepted" and ticket:status="Accepted" if ticket["status"]=="Pending" else ticket["status"]
  orders.append({"id":x["id"],"status":status,"created":x["created"],"items":json.loads(x["items_json"]),"eta":x["eta"]})
 bill=next((b for b in d.get("bills",[]) if b["id"]==g["bill_id"]),None)
 return {"status":g["status"],"orders":orders,"enabled":config(c,r["id"])["enabled"],"bill":({"id":bill["id"],"total":bill["total"],"status":bill["status"],"balance":bill.get("credit_due",bill["total"] if bill["status"]=="Credit" else 0)} if bill else None)}
def order_guest(c,oid,p):
 return c.execute("""SELECT g.* FROM qr_guest_orders go JOIN qr_guests g ON g.token_hash=go.guest_hash WHERE go.order_id=? AND g.property=?""",(oid,p)).fetchone()
def accept(c,oid,ticket,p):
 c.execute("UPDATE qr_guest_orders SET ticket_id=?,eta=? WHERE order_id=?",(ticket,time.time()+config(c,p)["minutes"]*60,oid))
def settle(c,p,key,bill):
 if not key:return
 pending=c.execute("""SELECT 1 FROM qr_orders o JOIN qr_guest_orders go ON go.order_id=o.id JOIN qr_guests g ON g.token_hash=go.guest_hash WHERE g.property=? AND g.order_key=? AND g.status='Open' AND o.status='Pending'""",(p,key)).fetchone()
 require(not pending,"Accept or reject pending QR orders before settlement",409)
 state="Paid" if bill["status"]=="Paid" else "Credit" if bill["status"]=="Credit" else "Transferred"
 c.execute("UPDATE qr_guests SET status=?,bill_id=? WHERE property=? AND order_key=? AND status='Open'",(state,bill["id"],p,key))
