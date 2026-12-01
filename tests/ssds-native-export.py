"""Native counter file delivery: actual local HTTP and disk writes, synthetic files only."""
import base64,json,os,pathlib,socket,subprocess,sys,tempfile,time,urllib.request,urllib.error
ROOT=pathlib.Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="ssds-export-") as tmp:
    root=pathlib.Path(tmp)
    home=root/"home"
    data=root/"data"
    (home/"Downloads").mkdir(parents=True)
    data.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
    base=f"http://127.0.0.1:{port}"
    env=dict(os.environ,HOME=str(home),SETU_CLOUD_URL="http://127.0.0.1:9",SETU_BACKUP="off",SETU_STORAGE="sqlite")
    def post(body,key=None):
        headers={"Content-Type":"application/json"}
        if key: headers["X-Setu-Launch"]=key
        req=urllib.request.Request(base+"/api/save-file",data=json.dumps(body).encode(),headers=headers)
        try:
            with urllib.request.urlopen(req,timeout=5) as res: return res.status,json.load(res)
        except urllib.error.HTTPError as e: return e.code,json.load(e)
    with (root/"server.log").open("w") as log:
        proc=subprocess.Popen([sys.executable,str(ROOT/"app_main.py"),"--server","--port",str(port),"--data",str(data)],cwd=ROOT,env=env,stdout=log,stderr=log)
        try:
            for _ in range(60):
                try:
                    with urllib.request.urlopen(base+"/api/ping",timeout=1) as response:
                        if json.load(response).get("setu"): break
                except (OSError,ValueError): pass
                if proc.poll() is not None: raise AssertionError("Counter exited")
                time.sleep(.25)
            else: raise AssertionError("Counter not ready")
            for asset in ("horeca-icon-dark.png","horeca-icon-trans.png","horeca-logo-dark.png","horeca-logo-full.png"):
                with urllib.request.urlopen(base+"/"+asset,timeout=5) as response:
                    assert response.status==200 and response.read()==(ROOT/asset).read_bytes(),asset
            print("PASS: all four original HoReCa assets served by real local counter")
            key=(data/"setu-launch.key").read_text().strip()
            csv="Item,Total\r\nTea,₹25\r\n"
            assert post({"name":"qa.csv","text":csv})[0]==403
            assert post({"name":"qa.csv","text":csv},"invalid-key")[0]==403
            assert not list((home/"Downloads").glob("Setu/*"))
            status,result=post({"name":"qa.csv","text":csv},key)
            assert status==200,status
            file=pathlib.Path(result["path"])
            assert file.parent==home/"Downloads"/"Setu" and file.read_bytes()==csv.encode()
            status,result=post({"name":"qa.csv","text":"second"},key)
            assert status==200
            second=pathlib.Path(result["path"])
            assert second.name=="qa (2).csv" and second.read_text()=="second" and file.read_bytes()==csv.encode()
            payload=b"%PDF-1.4\nsynthetic byte delivery only\n%%EOF\n"
            status,result=post({"name":"qa.pdf","b64":base64.b64encode(payload).decode()},key)
            assert status==200 and pathlib.Path(result["path"]).read_bytes()==payload
            print("PASS: real counter CSV Unicode, binary PDF bytes, duplicate filename protection, launch key enforcement. PDF payload is a byte-delivery sample, not a rendered PDF.")
        finally:
            proc.terminate()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: proc.kill();proc.wait()
