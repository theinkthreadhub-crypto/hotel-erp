"""Isolated native review window. Never starts the original production server."""
import functools, http.server, os, pathlib, sys, threading, urllib.request
ROOT=pathlib.Path(getattr(sys,"_MEIPASS",pathlib.Path(__file__).resolve().parent))/"review-dist"
PORT=18764
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self,*a,**k): super().__init__(*a,directory=str(ROOT),**k)
    def do_POST(self): self.send_error(405)
    def log_message(self,*args): pass
    def end_headers(self):
        self.send_header("Cache-Control","no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        super().end_headers()
def main():
    if not (ROOT/"original.html").is_file(): raise RuntimeError("Review files missing")
    server=http.server.ThreadingHTTPServer(("127.0.0.1",PORT),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url=f"http://127.0.0.1:{PORT}/original.html"
    try:
        if "--smoke" in sys.argv:
            with urllib.request.urlopen(url,timeout=5) as r:
                assert r.status==200 and b"lab-review-login" in r.read()
            return
        import webview
        profile=pathlib.Path(os.environ.get("LOCALAPPDATA",str(pathlib.Path.home())))/"HoReCaOneUILab"/"WebView"
        profile.mkdir(parents=True,exist_ok=True)
        webview.create_window("HoReCa One — Experimental Review",url,width=1366,height=860,min_size=(800,600))
        webview.start(gui="edgechromium",private_mode=False,storage_path=str(profile))
    finally: server.shutdown(); server.server_close()
if __name__=="__main__": main()
