import os, tempfile, sys, types, unittest, base64, threading, http.client, json
from unittest.mock import Mock

tmp=tempfile.TemporaryDirectory()
os.environ["LOCALAPPDATA"]=tmp.name
fake=types.ModuleType("win32print")
fake.EnumPrinters=Mock(return_value=[(0,"","Receipt-80","")])
fake.GetDefaultPrinter=Mock(return_value="Receipt-80")
fake.OpenPrinter=Mock(return_value=1)
fake.StartDocPrinter=Mock(return_value=2)
fake.StartPagePrinter=Mock()
fake.WritePrinter=Mock(side_effect=lambda h,b:len(b))
fake.EndPagePrinter=Mock()
fake.EndDocPrinter=Mock()
fake.AbortPrinter=Mock()
fake.ClosePrinter=Mock()
sys.modules["win32print"]=fake
import agent

class AgentTests(unittest.TestCase):
    def test_detection(self):
        self.assertEqual(agent.printers(),["Receipt-80"])
    def test_duplicate_and_conflict(self):
        raw=base64.b64encode(b"receipt").decode()
        before=fake.WritePrinter.call_count
        self.assertEqual(agent.submit("test1","Receipt-80",raw),"submitted")
        self.assertEqual(agent.submit("test1","Receipt-80",raw),"submitted")
        self.assertEqual(fake.WritePrinter.call_count,before+1)
        with self.assertRaises(ValueError):
            agent.submit("test1","Receipt-80",base64.b64encode(b"other").decode())
    def test_invalid_printer(self):
        with self.assertRaises(ValueError):
            agent.submit("invalid","nonexistent","YQ==")
    def test_uncertain_no_automatic_reprint(self):
        before=fake.WritePrinter.call_count
        fake.WritePrinter.side_effect=OSError("simulated failure")
        try:
            self.assertEqual(agent.submit("test2","Receipt-80","YQ=="),"uncertain")
            self.assertEqual(agent.submit("test2","Receipt-80","YQ=="),"uncertain")
            self.assertEqual(fake.WritePrinter.call_count,before+1)
        finally:
            fake.WritePrinter.side_effect=lambda h,b:len(b)
    def test_http_security(self):
        server=agent.ThreadingHTTPServer(("127.0.0.1",0),agent.Handler)
        worker=threading.Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            def request(origin,key,host=agent.HOST,path="/printers"):
                c=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=3)
                c.request("GET",path,headers={"Host":host,"Origin":origin,"Authorization":"Bearer "+key})
                r=c.getresponse()
                status=r.status
                r.read()
                c.close()
                return status
            self.assertEqual(request(agent.ORIGIN,agent.KEY),200)
            self.assertEqual(request("https://evil.example",agent.KEY),403)
            self.assertEqual(request(agent.ORIGIN,"wrong"),403)
            self.assertEqual(request(agent.ORIGIN,agent.KEY,"evil.example"),403)
            self.assertEqual(request(agent.ORIGIN,agent.KEY,path="/jobs/no-such-job"),404)
        finally:
            server.shutdown()
            server.server_close()
            worker.join()
if __name__=="__main__":
    unittest.main()
