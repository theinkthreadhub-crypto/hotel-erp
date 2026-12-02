"""HoReCa One Windows print agent — development prototype."""
import base64, binascii, hashlib, json, os, secrets, sqlite3, threading, hmac
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import win32print
import argparse
from urllib.parse import urlsplit
import tkinter as tk
from tkinter import messagebox

ORIGIN = "https://hotel.setupro.in"
# Explicit preview origin is enabled only by the local operator at launch.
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
    return sorted({p[2] for p in win32print.EnumPrinters(6, None, 1)})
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
    def setup(self):
        super().setup()
        self.connection.settimeout(10)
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
        if self.path.startswith("/jobs/"):
            job = self.path.removeprefix("/jobs/")
            with sqlite3.connect(DB) as db:
                old = db.execute("SELECT state FROM jobs WHERE id=?", (job,)).fetchone()
            return self.reply(200 if old else 404, {"state":old[0] if old else "unknown"})
        if self.path != "/printers": return self.reply(404,{})
        try:
            names = printers()
            try: default = win32print.GetDefaultPrinter()
            except Exception: default = ""
            self.reply(200,{"printers":names,"default":default})
        except Exception:
            self.reply(503,{"error":"Windows spooler unavailable"})
    def do_POST(self):
        if not self.auth(): return self.reply(403,{"error":"Forbidden"})
        if self.path != "/print": return self.reply(404,{})
        try:
            size=int(self.headers.get("Content-Length","0"))
            if not 0<size<=1400000: raise ValueError("Invalid request size")
            if self.headers.get_content_type() != "application/json": raise ValueError("Invalid content type")
            obj=json.loads(self.rfile.read(size))
            state=submit(obj["id"],obj["printer"],obj["data"])
            self.reply(200 if state=="submitted" else 409,{"state":state,"error":"Check printer queue before retrying" if state!="submitted" else ""})
        except (ValueError,KeyError,TypeError,binascii.Error):
            self.reply(400,{"error":"Invalid print request"})
        except Exception:
            self.reply(500,{"error":"Print agent error; inspect Windows queue before retrying"})
def main():
    global ORIGIN
    parser=argparse.ArgumentParser()
    parser.add_argument("--origin",default=ORIGIN,help="Exact HTTPS origin for authorized preview testing")
    parser.add_argument("--minimized",action="store_true")
    args=parser.parse_args()
    u=urlsplit(args.origin)
    if u.scheme!="https" or not u.hostname or u.username or u.password or u.path or u.query or u.fragment or args.origin!="https://"+u.netloc:
        raise ValueError("An exact HTTPS origin is required")
    ORIGIN=args.origin
    root=tk.Tk()
    root.title("HoReCa One Print Agent")
    root.geometry("510x300")
    try: server=ThreadingHTTPServer(("127.0.0.1",18765),Handler)
    except OSError:
        messagebox.showerror("Print Agent","Agent already running or local port unavailable.")
        root.destroy()
        return
    threading.Thread(target=server.serve_forever,daemon=True).start()
    tk.Label(root,text="HoReCa One | Print Agent",font=("Segoe UI",18,"bold")).pack(pady=12)
    tk.Label(root,text="Running on this computer • keep minimized").pack()
    tk.Label(root,text="Authorized website: "+ORIGIN,wraplength=480).pack(pady=8)
    tk.Label(root,text="Pairing key — keep private").pack()
    key=tk.Entry(root,width=45,show="•")
    key.insert(0,KEY)
    key.configure(state="readonly")
    key.pack(pady=6)
    def copy():
        root.clipboard_clear()
        root.clipboard_append(KEY)
        status.set("Copied. Paste only into the authorized HoReCa website.")
    tk.Button(root,text="Copy pairing key",command=copy).pack()
    status=tk.StringVar()
    tk.Label(root,textvariable=status,wraplength=480).pack(pady=8)
    def refresh():
        try: status.set(str(len(printers()))+" Windows printer queues detected")
        except Exception: status.set("Windows print spooler unavailable")
    tk.Button(root,text="Refresh printers",command=refresh).pack()
    def close():
        if messagebox.askyesno("Stop Print Agent?","Printing will stop until the agent is reopened. Exit?"):
            server.shutdown()
            server.server_close()
            root.destroy()
    root.protocol("WM_DELETE_WINDOW",close)
    refresh()
    if args.minimized: root.iconify()
    root.mainloop()

if __name__=="__main__":
    main()
