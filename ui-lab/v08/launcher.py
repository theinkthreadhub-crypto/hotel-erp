"""Isolated Windows review launcher; never uses production database paths."""
import os, sys, threading, webbrowser
from pathlib import Path
from urllib.request import urlopen
data=Path(os.environ.get("LOCALAPPDATA",str(Path.home())))/"HoReCaOneV08Review"/"Data"
data.mkdir(parents=True,exist_ok=True)
os.environ.setdefault("HORECA_TEST_DB",str(data/"review.sqlite3"))
import server
def main():
    smoke="--smoke" in sys.argv
    server.init()
    http=server.ThreadingHTTPServer(("127.0.0.1" if smoke else "0.0.0.0",0 if smoke else server.PORT),server.Handler)
    if smoke:
        thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
        try:
            with urlopen(f"http://127.0.0.1:{http.server_port}/",timeout=10) as response:
                assert b"HoReCa One" in response.read()
            with server.conn() as c:
                assert c.execute("SELECT count(*) FROM properties").fetchone()[0]>=4
        finally:
            http.shutdown();http.server_close();thread.join()
        return
    url=f"http://127.0.0.1:{server.PORT}"
    print("HoReCa One V0.8.1 experimental review only")
    print("Open",url,"in Chrome or Edge; keep this window running.")
    print("Private Wi-Fi only; do not forward ports. Press Ctrl+C to stop.")
    threading.Timer(1,lambda:webbrowser.open(url)).start()
    try:http.serve_forever()
    except KeyboardInterrupt:pass
    finally:http.server_close()
if __name__=="__main__":main()
