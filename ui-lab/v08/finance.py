"""V0.8 review finance commands. All money is integer paise; no external payments."""
import json, datetime, re, hashlib
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

class CommandError(ValueError):
 def __init__(self,message,status=400):
  super().__init__(message);self.status=status

def require(ok,msg,status=400):
 if not ok: raise CommandError(msg,status)
def integer(v,lo=0,hi=100000000000):
 require(type(v) is int and lo<=v<=hi,"Invalid integer amount or quantity")
 return v
def money(v):
 try:
  d=Decimal(str(v))
  require(d.is_finite() and 0<=d<=1000000000,"Invalid monetary value")
  return int((d*100).quantize(Decimal("1"),rounding=ROUND_HALF_UP))
 except (InvalidOperation,ValueError,OverflowError):raise CommandError("Invalid monetary value")
def init(c):
 c.execute("""CREATE TABLE IF NOT EXISTS finance_events(
 property TEXT NOT NULL, request_id TEXT NOT NULL, kind TEXT NOT NULL,
 fingerprint TEXT NOT NULL, bill_id TEXT NOT NULL, event_json TEXT NOT NULL,
 created TEXT NOT NULL, PRIMARY KEY(property,request_id))""")
def protect_snapshot(old,new):
 require(new.get("bills",[])==old.get("bills",[]),"Invoice register is server managed",409)
def execute(c,r,v):
 kind=v.get("kind");request=v.get("request_id")
 require(isinstance(request,str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{16,100}",request)),"Invalid request ID")
 require(kind in ("checkout","cancel","room_checkout"),"Unknown financial command")
 body={k:x for k,x in v.items() if k!="rev"}
 fingerprint=hashlib.sha256(json.dumps(body,sort_keys=True,separators=(",",":"),ensure_ascii=False).encode()).hexdigest()
 prior=c.execute("SELECT * FROM finance_events WHERE property=? AND request_id=?",(r["id"],request)).fetchone()
 if prior:
  require(prior["fingerprint"]==fingerprint,"Request ID reused with different data",409)
  return {"state":json.loads(r["state"]),"rev":r["rev"],"bill_id":prior["bill_id"],"replayed":True}
 require(v.get("rev")==r["rev"],"Another change was saved. Reload before editing.",409)
 require(bool(r["state"]),"Initialize workspace first",409)
 d=json.loads(r["state"]);bills=d.setdefault("bills",[]);plan=r["plan"]
 ts=datetime.datetime.now().isoformat(timespec="seconds")
 day=datetime.date.today().isoformat()
 if kind=="cancel":
  bill=next((x for x in bills if x["id"]==v.get("bill_id")),None)
  require(bill is not None,"Bill not found",404)
  require(bill["status"] in ("Paid","Credit") and bill.get("channel")!="Hotel","Use dedicated hotel / room-charge reversal; not yet implemented",409)
  previous=bill["status"];bill["status"]="Cancelled"
  event={"bill_id":bill["id"],"previous_status":previous,"total":bill["total"],"reason":str(v.get("reason",""))[:200]}
  require(bool(event["reason"].strip()),"Cancellation reason required")
 else:
  payment=v.get("payment")
  require(payment in ("Cash","UPI","Card","Credit","Room charge","Split"),"Unsupported payment method")
  customer=str(v.get("customer","Walk-in"))[:150]
  if kind=="checkout":
   require(plan in ("Restaurant","Café","Complete"),"Food billing is not included",403)
   channel=v.get("channel")
   require(channel in ("Dine-in","Takeaway","Online","Room service"),"Unsupported channel")
   require(not(plan=="Café" and channel=="Dine-in") and not(channel=="Room service" and plan!="Complete"),"Channel not included",403)
   cart=v.get("cart");require(isinstance(cart,dict) and 0<len(cart)<=200,"Empty or oversized cart")
   menu={x["id"]:x for x in d.get("menu",[])}
   items=[]
   for id,q in cart.items():
    require(id in menu,"Menu item unavailable")
    p=menu[id];items.append({"id":id,"name":p["name"],"category":p["category"],"qty":integer(q,1,999),"price":money(p["price"])})
   sub=sum(x["qty"]*x["price"] for x in items);integer(sub,1)
   disc=integer(v.get("discount",0),0,sub)
   discount_type=v.get("discount_type","INR")
   require(discount_type in ("INR","PERCENT"),"Invalid discount type")
   discount_value=integer(v.get("discount_value",disc),0,10000 if discount_type=="PERCENT" else 100000000000)
   expected=min(sub,discount_value) if discount_type=="INR" else int((Decimal(sub)*discount_value/10000).quantize(Decimal("1"),rounding=ROUND_HALF_UP))
   require(disc==expected,"Discount changed; review the bill",409)
   rate=Decimal(str(d.get("settings",{}).get("gst",0)))
   require(rate.is_finite() and 0<=rate<=28,"Invalid configured review tax rate")
   tax=int((Decimal(sub-disc)*rate/100).quantize(Decimal("1"),rounding=ROUND_HALF_UP));total=sub-disc+tax
   order_key=v.get("order_key","")
   if channel=="Dine-in":
    require(order_key in [t["id"] for t in d.get("tables",[])],"Select a valid table")
   orders=d.setdefault("orders",{})
   if order_key:
    existing=orders.get(order_key)
    if existing:
     require(existing.get("channel")==channel,"Running order channel mismatch",409)
     require(existing.get("cart")==cart,"Save updated order before payment",409)
    elif channel!="Dine-in":raise CommandError("Running order no longer exists",409)
   if payment=="Room charge":
    require(plan=="Complete","Room charges require combined plan",403)
    room=next((x for x in d.get("rooms",[]) if x["id"]==customer and x["status"]=="Occupied"),None)
    require(room is not None,"Occupied room required")
    room["charges"]=integer(room.get("charges",0))+total
   if order_key:orders.pop(order_key,None)
  else:
   require(plan in ("Hotel","Complete"),"Hotel checkout not included",403)
   require(payment in ("Cash","UPI","Card"),"Unsupported hotel payment")
   room=next((x for x in d.get("rooms",[]) if x["id"]==v.get("room_id") and x["status"]=="Occupied"),None)
   require(room is not None,"Occupied room required",409)
   nights=(datetime.date.fromisoformat(room["departure"])-datetime.date.fromisoformat(room["arrival"])).days
   require(1<=nights<=365,"Invalid stay dates")
   total=nights*money(room["rate"])+integer(room.get("charges",0));integer(total,1)
   customer=room["guest"];channel="Hotel";sub=total;disc=tax=0;discount_type="INR";discount_value=0
   items=[{"name":"Room stay & extras","category":"Hotel","qty":1,"price":total}]
   room["status"]="Cleaning"
  require(integer(v.get("amount"))==total,"Amount changed; review the bill",409)
  if payment=="Split":
   require(kind=="checkout","Split not supported for room checkout")
   raw=v.get("pays");require(isinstance(raw,list) and 2<=len(raw)<=4,"Choose at least two payment modes")
   pays=[];seen=set()
   for part in raw:
    require(isinstance(part,dict),"Invalid payment part")
    mode=part.get("mode");require(mode in ("Cash","UPI","Card","Credit") and mode not in seen,"Invalid or duplicate payment mode")
    seen.add(mode);pays.append({"mode":mode,"amt":integer(part.get("amt"),1,total)})
   require(sum(x["amt"] for x in pays)==total,"Split payment must equal the bill total")
  else:pays=[{"mode":payment,"amt":total}]
  credit_due=sum(x["amt"] for x in pays if x["mode"]=="Credit")
  serial=max(integer(d.get("serial",1001),1),1001)
  ids={b["id"] for b in bills}
  while "INV-"+str(serial) in ids:serial+=1
  d["serial"]=serial+1
  bill={"id":"INV-"+str(serial),"date":day,"channel":channel,"payment":payment,"customer":customer,"items":items,"sub":sub,"disc":disc,"discount_type":discount_type,"discount_value":discount_value,"tax":tax,"total":total,"pays":pays,"credit_due":credit_due,"status":"Credit" if credit_due else "Room charge" if payment=="Room charge" else "Paid"}
  bills.insert(0,bill);event=bill.copy()
 d.setdefault("audit",[]).insert(0,{"time":ts,"user":"Owner","event":kind+" "+bill["id"]})
 c.execute("INSERT INTO finance_events VALUES(?,?,?,?,?,?,?)",(r["id"],request,kind,fingerprint,bill["id"],json.dumps(event,ensure_ascii=False),ts))
 c.execute("UPDATE properties SET state=?,rev=rev+1 WHERE id=?",(json.dumps(d,ensure_ascii=False),r["id"]))
 return {"state":d,"rev":r["rev"]+1,"bill_id":bill["id"],"replayed":False}
