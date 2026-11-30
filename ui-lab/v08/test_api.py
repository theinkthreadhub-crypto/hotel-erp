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
  state={"menu":[{"id":"test","name":"Test tea","category":"Tea","price":50}],"tables":[{"id":"T-1"}],"marker":"tenant A"}
  rev=self.call(a,"/api/save",{"state":state,"rev":s["rev"]})["rev"]
  self.call(a,"/api/save",{"state":state,"rev":rev-1},409)
  self.call(a,"/api/save",{"state":state,"rev":rev},403,headers={"Origin":"http://untrusted.invalid"})
  qr=self.call(a,"/api/qr?t=T-1")["url"]
  query=urlsplit(qr).query
  self.assertIn(b"<svg",self.call(a,"/api/qr-image?t=T-1",raw=True))
  self.assertEqual(self.call(anon,"/api/menu?"+query)["menu"][0]["id"],"test")
  from urllib.parse import parse_qs
  params={k:v[0] for k,v in parse_qs(query).items()}
  self.call(anon,"/api/order",{**params,"items":{"test":-1}},400)
  oid=self.call(anon,"/api/order",{**params,"items":{"test":2}})["id"]
  self.assertEqual(self.call(a,"/api/qr-orders")[0]["id"],oid)
  b=self.login("HRC-1004")
  sb=self.call(b,"/api/session")
  self.assertNotEqual(sb["state"],state)
  self.assertEqual(self.call(b,"/api/qr-orders"),[])
  self.call(b,"/api/save",{"state":state,"rev":sb["rev"],"accept":oid},409)
  hotel=self.login("HRC-1001")
  self.call(hotel,"/api/qr-orders",status=403)
  rev=self.call(a,"/api/save",{"state":state,"rev":rev,"accept":oid})["rev"]
  self.call(a,"/api/save",{"state":state,"rev":rev,"accept":oid},409)
  self.assertEqual(self.call(a,"/api/qr-orders")[0]["status"],"Accepted")
  self.assertEqual(self.call(self.login(),"/api/session")["state"],state)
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

if __name__=="__main__":unittest.main()
