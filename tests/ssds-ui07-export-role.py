"""UI-07 export byte generation and client-side role regression, isolated browser fixtures only."""
import csv
import functools
import http.server
import io
import json
import os
import pathlib
import threading
from playwright.sync_api import sync_playwright

ROOT=pathlib.Path(os.environ["SSDS_REVIEW_ROOT"])
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"

def audit(browser,name):
    context=browser.new_context(viewport={"width":1440,"height":900},accept_downloads=True,service_workers="block")
    errors=[]; outbound=[]
    def guard(route):
        if route.request.url.startswith((base+"/","data:","blob:")): route.continue_()
        else: outbound.append(route.request.url.split("?")[0]); route.abort()
    context.route("**/*",guard)
    page=context.new_page()
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.on("dialog",lambda d:d.dismiss())
    try:
        page.goto(base+"/"+name+".html")
        page.locator("#exist_password").fill("Review@2026")
        page.locator("#btn-exist-pull").click()
        page.locator("#lab-review-banner").wait_for(state="visible")
        page.evaluate("""()=>{
          const day=today(),m=D.menu[0];
          const bill={id:'audit1',no:1,date:day,time:'12:00',table:'T-1',channel:'Dine-In',mode:'Cash',sub:100,disc:0,taxable:100,tax:5,round:0,total:105,items:[{mid:m.id,name:m.name,qty:1,price:100}],cancelled:false};
          D.bills=[bill,{...bill,id:'audit2',no:2,mode:'Split',pays:[{mode:'Cash',amt:60},{mode:'UPI',amt:45}]},{...bill,id:'audit3',no:3,mode:'Credit',cust:'Synthetic Guest'},{...bill,id:'audit4',no:4,cancelled:true}];
          go('analytics'); AN.from=day; AN.to=day;
        }""")
        # Capture bytes at the existing file-delivery boundary. The isolated browser fixture did not emit download events even on the original baseline.
        page.evaluate("()=>{window.auditFiles=[];saveFile=async(name,text,type)=>{window.auditFiles.push({name,type,text:typeof text==='string'?text:Array.from(text)})}}")
        ids=page.evaluate("AN_REPORTS.map(r=>r.id)")
        results={}
        pdf_ids={"sales-daily","payment-methods","bill-register"}
        for rid in ids:
            page.evaluate("(id)=>anOpen(id)",rid)
            expected=page.evaluate("""()=>{const r=anResult(),total=r.total&&!r.filtered?[r.total]:[];return [r.cols.map(c=>c.h+(c.t==='m'?' (₹)':''))].concat(r.rows.concat(total).map(row=>row.map((c,i)=>anCell(c,(r.cols[i]||{}).t))))}""")
            data={}
            for kind in ("csv","xls"):
                page.evaluate("window.auditFiles=[]")
                page.locator("button[onclick=\"anExport('"+kind+"')\"]").click()
                page.wait_for_function("window.auditFiles.length===1")
                file=page.evaluate("window.auditFiles[0]")
                raw=file["text"].encode("utf-8")
                assert file["name"].endswith(".csv"),(name,rid,kind,file["name"])
                rows=list(csv.reader(io.StringIO(raw.decode("utf-8-sig"))))
                body=rows if kind=="csv" else rows[5:]
                assert body==expected,(name,rid,kind,"export rows differ from current report")
                if kind=="xls": assert raw.startswith(b"\xef\xbb\xbf"),(name,rid,"missing Excel BOM")
                data[kind]=body
            if rid in pdf_ids:
                page.evaluate("window.auditFiles=[]")
                page.locator("button[onclick=\"anExport('pdf')\"]").click()
                page.wait_for_function("window.auditFiles.length===1")
                raw=bytes(page.evaluate("window.auditFiles[0].text"))
                assert raw.startswith(b"%PDF-") and b"%%EOF" in raw[-1024:],(name,rid,"invalid PDF envelope")
                data["pdf"]="valid PDF envelope"
            results[rid]=data
        # Test the existing UI gates, not a substitute for server authentication.
        role=page.evaluate("""()=>{
          const admin=activeUser;
          activeUser={name:'Synthetic Cashier',role:'staff',access:'cashier'};
          AN.mgrOk=''; const managed=AN_REPORTS.filter(r=>r.mgr).map(r=>r.id);
          const restricted=managed.map(id=>{anOpen(id);return {id,blocked:main.innerText.includes('Only a Manager / Owner')&&!main.querySelector("button[onclick=\\"anExport('csv')\\"]")};});
          go('bill');go('settings');
          const cashierBlocked=cur!=='settings'&&!!document.querySelector('#mgr-form');
          closeModal();
          activeUser={name:'Synthetic Captain',role:'staff',access:'captain'};
          go('bill');const captainRedirect=cur==='captain';
          activeUser=admin;AN.mgrOk='';closeModal();
          return {restricted,cashierBlocked,captainRedirect};
        }""")
        assert role["restricted"] and all(x["blocked"] for x in role["restricted"]),(name,role)
        assert role["cashierBlocked"] and role["captainRedirect"],(name,role)
        assert not errors and not outbound,(name,errors,outbound)
        return {"exports":results,"role":role,"count":len(ids),"pdf_count":sum("pdf" in x for x in results.values())}
    finally:
        context.close()

try:
    with sync_playwright() as p:
        browser=p.chromium.launch()
        original=audit(browser,"baseline")
        candidate=audit(browser,"candidate")
        browser.close()
    assert original==candidate,"Export or client-side role parity differs"
    summary={"report_csv":candidate["count"],"report_excel_compatible_csv":candidate["count"],"pdf_samples":candidate["pdf_count"],"manager_reports_blocked":len(candidate["role"]["restricted"]),"cashier_settings_approval":True,"captain_billing_redirect":True,"scope":"original export button execution and generated file bytes at delivery boundary; not actual download, native/cloud authentication or PDF visual validation"}
    (ROOT/"ui07-export-role.json").write_text(json.dumps({"summary":summary,"results":candidate},indent=2,ensure_ascii=False),encoding="utf-8")
    print(json.dumps(summary,indent=2))
finally:
    server.shutdown()
