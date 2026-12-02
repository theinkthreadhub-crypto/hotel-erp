"""HoReCa One Windows print agent — development prototype."""
import base64, binascii, hashlib, json, os, secrets, sqlite3, threading, hmac
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import win32print

ORIGIN = "https://hotel.setupro.in"
HOST = "127.0.0.1:18765"
ROOT = Path(os.environ["LOCALAPPDATA"]) / "HoReCaOne" / "PrintAgent"
ROOT.mkdir(parents=True, exist_ok=True)
KEYFILE = ROOT / "pairing.key"
if not KEYFILE.exists():
    with KEYFILE.open("x", encoding="ascii") as f:
        f.write(secrets.token_urlsafe(32))
KEY = KEYFILE.read_text(encoding="ascii").strip()
LOCK = threading.Lock()
DB = ROOT / "jobs.sqlite3"
with sqlite3.connect(DB) as db:
    db.execute("CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL)")
def printers():
    return sorted({p[2] for p in win32print.EnumPrinters(6)})
def submit(job, printer, data):
    if not isinstance(job,str) or not 1 <= len(job) <= 80 or printer not in printers():
        raise ValueError("Invalid job or unknown printer")
    raw = base64.b64decode(data, validate=True)
    if not raw or len(raw) > 1000000:
        raise ValueError("Invalid print size")
    digest = hashlib.sha256(printer.encode()+b"\0"+raw).hexdigest()
    with LOCK:
        with sqlite3.connect(DB) as db:
            old = db.execute("SELECT digest,state FROM jobs WHERE id=?", (job,)).fetchone()
            if old:
                if old[0] != digest: raise ValueError("Job ID conflict")
                return old[1]
            db.execute("INSERT INTO jobs VALUES(?,?,?)",(job,digest,"uncertain"))
        handle = None
        state = "uncertain"
        try:
            handle = win32print.OpenPrinter(printer)
            win32print.StartDocPrinter(handle,1,("HoReCa One receipt",None,"RAW"))
            try:
                win32print.StartPagePrinter(handle)
                if win32print.WritePrinter(handle,raw) != len(raw):
                    raise IOError("Partial spool write")
                win32print.EndPagePrinter(handle)
                win32print.EndDocPrinter(handle)
                state = "submitted"
            except Exception:
                try: win32print.AbortPrinter(handle)
                except Exception: pass
        except Exception:
            pass
        finally:
            if handle is not None: win32print.ClosePrinter(handle)
            with sqlite3.connect(DB) as db:
                db.execute("UPDATE jobs SET state=? WHERE id=?",(state,job))
        return state

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def allowed(self):
        return self.headers.get("Host") == HOST and self.headers.get("Origin") == ORIGIN
    def reply(self,code,body):
        data=json.dumps(body).encode()
        self.send_response(code)
        if self.allowed():
            self.send_header("Access-Control-Allow-Origin",ORIGIN)
            self.send_header("Vary","Origin")
        self.send_header("Content-Type","application/json")
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Length",str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def auth(self):
        return self.allowed() and hmac.compare_digest(self.headers.get("Authorization",""),"Bearer "+KEY)
    def do_OPTIONS(self):
        if not self.allowed(): return self.reply(403,{"error":"Forbidden"})
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin",ORIGIN)
        self.send_header("Access-Control-Allow-Methods","GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers","Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Private-Network","true")
        self.send_header("Vary","Origin")
        self.end_headers()
    def do_GET(self):
        if not self.auth(): return self.reply(403,{"error":"Pair agent first"})
        if self.path != "/printers": return self.reply(404,{})
        try:
            self.reply(200,{"printers":printers(),"default":win32print.GetDefaultPrinter()})
        except Exception:
            self.reply(200,{"printers":printers(),"default":""})
    def do_POST(self):
        if not self.auth(): return self.reply(403,{"error":"Forbidden"})
        if self.path != "/print": return self.reply(404,{})
        try:
            size=int(self.headers.get("Content-Length","0"))
            if not 0<size<=1400000: raise ValueError("Invalid request size")
            obj=json.loads(self.rfile.read(size))
            state=submit(obj["id"],obj["printer"],obj["data"])
            self.reply(200 if state=="submitted" else 409,{"state":state,"error":"Check printer queue before retrying" if state!="submitted" else ""})
        except (ValueError,KeyError,TypeError,binascii.Error):
            self.reply(400,{"error":"Invalid print request"})
        except Exception:
            self.reply(500,{"error":"Print agent error; inspect Windows queue before retrying"})
if __name__=="__main__":
    print("HoReCa One Print Agent — pairing key (keep private):",KEY)
    print("Running on",HOST)
    ThreadingHTTPServer(("127.0.0.1",18765),Handler).serve_forever()
