"""Run against a temporary SQLite database, no production services."""
import unittest, tempfile, threading, json, os
from pathlib import Path
from urllib.request import build_opener, HTTPCookieProcessor, Request
from urllib.error import HTTPError
from http.cookiejar import CookieJar
from urllib.parse import urlsplit
import server

class ReviewAPI(unittest.TestCase):
 @classmethod
 def setUpClass(cls):
  cls.tmp=tempfile.TemporaryDirectory()
  server.DB=Path(cls.tmp.name)/"test.sqlite3"
  server.SESS.clear()
  server.init()
  cls.http=server.ThreadingHTTPServer(("127.0.0.1",0),server.Handler)
  server.PORT=cls.http.server_port
  server.os.environ["HORECA_LAN_IP"]="127.0.0.1"
  cls.base="http://127.0.0.1:"+str(server.PORT)
  cls.thread=threading.Thread(target=cls.http.serve_forever,daemon=True)
  cls.thread.start()
 @classmethod
 def tearDownClass(cls):
  cls.http.shutdown();cls.http.server_close();cls.thread.join();cls.tmp.cleanup()
  server.SESS.clear()
 def client(self):
  return build_opener(HTTPCookieProcessor(CookieJar()))
 def call(self,c,path,data=None,status=200,headers=None,raw=False):
  req=Request(self.base+path,data=None if data is None else json.dumps(data).encode(),headers={"Content-Type":"application/json",**(headers or {})})
  try:
   with c.open(req,timeout=10) as r: code,body=r.status,r.read()
  except HTTPError as e: code,body=e.code,e.read()
  self.assertEqual(code,status,(path,body))
  return body if raw else json.loads(body)
 def login(self,prop="HRC-1002",username="owner",password="Review@2026"):
  c=self.client();self.call(c,"/api/login",{"property":prop,"username":username,"password":password});return c
 def test_complete_flow(self):
  anon=self.client()
  self.call(anon,"/api/properties",status=403)
  self.call(anon,"/api/login",{"property":"HRC-1002","username":"owner","password":"bad"},403)
  a=self.login()
  self.call(a,"/api/properties",status=403)
  s=self.call(a,"/api/session")
  self.assertEqual(s["property"]["plan"],"Restaurant")
  state={"menu":[{"id":"test","name":"Test tea","category":"Tea","price":50}],"tables":[{"id":"T-1"},{"id":"T-2"}],"settings":{"gst":5},"marker":"tenant A"}
  rev=self.call(a,"/api/save",{"state":state,"rev":s["rev"]})["rev"]
  self.call(a,"/api/save",{"state":state,"rev":rev-1},409)
  self.call(a,"/api/save",{"state":state,"rev":rev},403,headers={"Origin":"http://untrusted.invalid"})
  qr=self.call(a,"/api/qr?t=T-1")["url"]
  query=urlsplit(qr).query
  self.assertIn(b"<svg",self.call(a,"/api/qr-image?t=T-1",raw=True))
  self.assertEqual(self.call(anon,"/api/menu?"+query)["menu"][0]["id"],"test")
  from urllib.parse import parse_qs
  params={k:v[0] for k,v in parse_qs(query).items()}
  guest={**params,"token":"synthetic-session-token-"+"a"*32,"name":"Test Guest","phone":"6"+"0"*9}
  self.call(anon,"/api/guest-start",{**guest,"name":""},400)
  self.call(anon,"/api/guest-start",{**guest,"phone":"123"},400)
  self.call(anon,"/api/guest-start",guest)
  stranger={**guest,"token":"synthetic-session-token-"+"b"*32}
  self.call(anon,"/api/guest-start",stranger,409)
  self.call(anon,"/api/guest-history",stranger,403)
  self.assertIn(b"<h2>T-2</h2>",self.call(a,"/api/qr-print",raw=True))
  self.assertNotIn(b"<h2>T-2</h2>",self.call(a,"/api/qr-print?tables=T-1",raw=True))
  self.call(anon,"/api/order",{**guest,"items":{"test":-1}},400)
  qrbody={**guest,"items":{"test":2},"request_id":"qr-regression-000001"}
  self.call(a,"/api/qr-config",{"enabled":False,"minutes":15})
  self.call(anon,"/api/order",qrbody,403)
  self.assertFalse(self.call(anon,"/api/guest-history",guest)["enabled"])
  self.call(a,"/api/qr-config",{"enabled":True,"minutes":15})
  oid=self.call(anon,"/api/order",qrbody)["id"]
  replay=self.call(anon,"/api/order",qrbody)
  self.assertEqual(replay["id"],oid)
  self.assertTrue(replay["replayed"])
  self.call(anon,"/api/order",{**qrbody,"items":{"test":3}},409)
  self.assertEqual(len(self.call(a,"/api/qr-orders")),1)
  self.assertEqual(self.call(a,"/api/qr-orders")[0]["id"],oid)
  b=self.login("HRC-1004")
  sb=self.call(b,"/api/session")
  self.assertNotEqual(sb["state"],state)
  self.assertEqual(self.call(b,"/api/qr-orders"),[])
  self.call(b,"/api/accept-qr",{"id":oid,"rev":sb["rev"]},409)
  hotel=self.login("HRC-1001")
  self.call(hotel,"/api/qr-orders",status=403)
  self.call(a,"/api/save",{"state":state,"rev":rev,"accept":oid},409)
  accepted=self.call(a,"/api/accept-qr",{"id":oid,"rev":rev})
  rev=accepted["rev"]
  self.call(a,"/api/accept-qr",{"id":oid,"rev":rev},409)
  self.assertEqual(accepted["state"]["orders"]["T-1"]["cart"],{"test":2})
  self.assertEqual(len(accepted["state"]["tickets"]),1)
  self.assertEqual(accepted["state"]["tickets"][0]["items"],{"test":2})
  self.assertEqual(self.call(a,"/api/qr-orders")[0]["status"],"Accepted")
  self.assertEqual(self.call(self.login(),"/api/session")["state"],accepted["state"])
  hist=self.call(anon,"/api/guest-history",guest)
  self.assertIsNotNone(hist["orders"][0]["eta"])
  changed=accepted["state"];changed["tickets"][0]["status"]="Preparing"
  rev=self.call(a,"/api/save",{"rev":rev,"state":changed})["rev"]
  self.assertEqual(self.call(anon,"/api/guest-history",guest)["orders"][0]["status"],"Preparing")
  second=self.call(anon,"/api/order",{**qrbody,"items":{"test":1},"request_id":"qr-regression-000002"})["id"]
  bill={"kind":"checkout","request_id":"qr-bill-regression-01","rev":rev,"cart":{"test":2},"discount":0,"amount":10500,"channel":"Dine-in","order_key":"T-1","payment":"Cash"}
  self.call(a,"/api/finance",bill,409)
  again=self.call(a,"/api/accept-qr",{"id":second,"rev":rev});rev=again["rev"]
  self.assertEqual(again["state"]["orders"]["T-1"]["cart"],{"test":3})
  bill={**bill,"request_id":"qr-bill-regression-02","rev":rev,"cart":{"test":3},"discount":1500,"discount_type":"PERCENT","discount_value":1000,"amount":14175,"payment":"Split","pays":[{"mode":"Cash","amt":7500},{"mode":"UPI","amt":6675}]}
  self.call(a,"/api/finance",{**bill,"discount":0},409)
  self.call(a,"/api/finance",{**bill,"discount_value":10001},400)
  self.call(a,"/api/finance",{**bill,"pays":[{"mode":"Cash","amt":1},{"mode":"UPI","amt":1}]},400)
  done=self.call(a,"/api/finance",bill)
  self.assertEqual(done["state"]["bills"][0]["pays"],bill["pays"])
  self.assertEqual(done["state"]["bills"][0]["discount_type"],"PERCENT")
  self.assertEqual(done["state"]["bills"][0]["disc"],1500)
  hist=self.call(anon,"/api/guest-history",guest)
  self.assertEqual(hist["status"],"Paid");self.assertEqual(len(hist["orders"]),2)
  self.call(anon,"/api/order",{**qrbody,"request_id":"qr-regression-000003"},403)
  self.call(anon,"/api/guest-start",stranger)
  self.assertEqual(self.call(anon,"/api/guest-history",stranger)["orders"],[])
  admin=self.login("SUPER","admin","AdminReview@2026")
  invite=self.call(admin,"/api/create",{"name":"Synthetic test","plan":"Hotel","expiry":"2035-12-31","username":"owner"})
  activation={"property":invite["id"],"code":invite["code"],"password":"TestPassword123"}
  self.call(anon,"/api/activate",activation)
  self.call(anon,"/api/activate",activation,403)
  customer=self.login(invite["id"],"owner","TestPassword123")
  self.assertEqual(self.call(customer,"/api/session")["property"]["plan"],"Hotel")
  self.call(admin,"/api/update",{"id":invite["id"],"name":"Synthetic test","plan":"Hotel","expiry":"2035-12-31","status":"Suspended"})
  self.assertIsNone(self.call(customer,"/api/session")["role"])
  self.call(customer,"/api/save",{"state":state,"rev":0},403)
  self.call(a,"/api/logout",{})
  self.assertIsNone(self.call(a,"/api/session")["role"])

 def test_finance_commands(self):
  a=self.login("HRC-1003")
  s=self.call(a,"/api/session")
  state={"menu":[{"id":"tea","name":"Tea","category":"Drinks","price":50}],"tables":[],"orders":{},"bills":[],"settings":{"gst":5},"serial":1001,"audit":[]}
  rev=self.call(a,"/api/save",{"state":state,"rev":s["rev"]})["rev"]
  bill={"kind":"checkout","request_id":"finance-regression-001","rev":rev,"cart":{"tea":3},"discount":1000,"amount":14700,"channel":"Takeaway","payment":"Cash","customer":"Walk-in","order_key":""}
  self.call(a,"/api/finance",{**bill,"amount":1},409)
  self.call(a,"/api/finance",{**bill,"cart":{"tea":-1}},400)
  self.call(a,"/api/finance",{**bill,"channel":"Dine-in"},403)
  result=self.call(a,"/api/finance",bill)
  invoice=result["state"]["bills"][0]
  self.assertEqual((invoice["sub"],invoice["disc"],invoice["tax"],invoice["total"]),(15000,1000,700,14700))
  replay=self.call(a,"/api/finance",bill)
  self.assertTrue(replay["replayed"])
  self.assertEqual(replay["bill_id"],result["bill_id"])
  self.assertEqual(len(replay["state"]["bills"]),1)
  self.call(a,"/api/finance",{**bill,"amount":2},409)
  self.call(a,"/api/finance",{**bill,"request_id":"finance-regression-002"},409)
  tampered={**result["state"],"bills":[]}
  self.call(a,"/api/save",{"state":tampered,"rev":result["rev"]},409)
  cancel={"kind":"cancel","request_id":"finance-regression-003","rev":result["rev"],"bill_id":result["bill_id"],"reason":"Synthetic mistake"}
  b=self.login("HRC-1001")
  self.call(b,"/api/finance",cancel,409)
  cancelled=self.call(a,"/api/finance",cancel)
  self.assertEqual(cancelled["state"]["bills"][0]["status"],"Cancelled")
  self.assertTrue(self.call(a,"/api/finance",cancel)["replayed"])
  self.call(a,"/api/finance",{**cancel,"request_id":"finance-regression-004","rev":cancelled["rev"]},409)
  with server.conn() as c:
   events=c.execute("SELECT kind FROM finance_events WHERE property=? ORDER BY rowid",("HRC-1003",)).fetchall()
   self.assertEqual([x["kind"] for x in events],["checkout","cancel"])

 def test_room_settlement(self):
  a=self.login("HRC-1004")
  s=self.call(a,"/api/session")
  state={"menu":[],"tables":[],"orders":{},"bills":[],"serial":1001,"rooms":[{"id":"101","status":"Occupied","arrival":"2026-11-30","departure":"2026-12-02","rate":2200,"charges":25000,"guest":"Test Guest"}]}
  rev=self.call(a,"/api/save",{"state":state,"rev":s["rev"]})["rev"]
  body={"kind":"room_checkout","request_id":"room-regression-0001","rev":rev,"room_id":"101","amount":465000,"payment":"UPI"}
  self.call(a,"/api/finance",{**body,"amount":1},409)
  self.assertEqual(self.call(a,"/api/session")["state"]["rooms"][0]["status"],"Occupied")
  result=self.call(a,"/api/finance",body)
  self.assertEqual(result["state"]["rooms"][0]["status"],"Cleaning")
  self.assertEqual(result["state"]["bills"][0]["total"],465000)
  self.assertTrue(self.call(a,"/api/finance",body)["replayed"])
  self.call(a,"/api/finance",{**body,"request_id":"room-regression-0002","rev":result["rev"]},409)
  self.assertEqual(len(self.call(a,"/api/session")["state"]["bills"]),1)

if __name__=="__main__":unittest.main()
