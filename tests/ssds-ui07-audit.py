"""UI-07: isolated original-vs-current route and report inventory.

This is a read-only coverage gate, not certification of every button or export.
The existing review fixture blocks live authentication and external services.
"""
import collections
import functools
import http.server
import json
import os
import pathlib
import threading
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(os.environ["SSDS_REVIEW_ROOT"])
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
origin = f"http://127.0.0.1:{server.server_port}"

def audit(browser, name, seed_data=None):
    context = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
    errors, outbound = [], []
    def guard(route):
        if route.request.url.startswith((origin + "/", "data:", "blob:")):
            route.continue_()
        else:
            outbound.append(route.request.url.split("?")[0])
            route.abort()
    context.route("**/*", guard)
    page = context.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.dismiss())
    try:
        page.goto(origin + "/" + name + ".html")
        page.locator("#exist_password").fill("Review@2026")
        page.locator("#btn-exist-pull").click()
        page.locator("#lab-review-banner").wait_for(state="visible")
        if seed_data is not None:
            page.evaluate("(snapshot)=>{D=JSON.parse(snapshot);}", seed_data)
        # Share the exact same synthetic dataset, including dates and generated IDs.
        snapshot = page.evaluate("JSON.stringify(D)")
        inventory = page.evaluate("""()=>({
          routes:MENU.map(m=>({id:m[2],definition:m.slice(0,3)})),
          reports:AN_REPORTS.map(r=>({id:r.id,title:r.title,category:r.cat,manager:!!r.mgr,filters:r.filters||[]})),
          pending:typeof AN_PENDING!=='undefined'?AN_PENDING:[]
        })""")
        routes = []
        for entry in inventory["routes"]:
            result = page.evaluate("""(id)=>{
              try {
                go(id);
                const root=document.querySelector('#main');
                const text=(root?.innerText||'').trim();
                const controls=Array.from(root?.querySelectorAll('button,a[href],input,select,textarea,[role=button],[onclick]')||[]).map(e=>({
                  tag:e.tagName.toLowerCase(),id:e.id||'',label:(e.getAttribute('aria-label')||e.getAttribute('title')||e.innerText||e.getAttribute('placeholder')||'').trim().slice(0,120),
                  handler:e.getAttribute('onclick')||e.getAttribute('onchange')||'',disabled:!!e.disabled,visible:!!e.getClientRects().length
                }));
                return {id,actual:cur,rendered:cur===id&&!!text&&!text.includes('This screen could not open'),controls};
              } catch(e) { return {id,rendered:false,error:String(e),controls:[]}; }
            }""", entry["id"])
            routes.append(result)
        # Exercise the actual original and redesigned table-strip controls.
        page.evaluate("D=JSON.parse("+json.dumps(snapshot)+");go('bill');B=newB('T-1','Dine-In');scrBill()")
        tables = page.evaluate(r"""()=>Array.from(document.querySelectorAll('.tbl-chip')).map(e=>({
          table:e.dataset.table||((e.getAttribute('onclick')||'').match(/^switchTable\('([^']+)'\)$/)||[])[1]||''
        })).filter(x=>x.table).map(x=>x.table)""")
        table_actions=[]
        if name=="candidate":
            page.locator("#ssds-quick-tables").click()
            page.locator(".pos-tables-single-line").wait_for(state="visible")
        for table in tables:
            locator=page.locator(".tbl-chip").filter(has_text=table)
            if name=="candidate":
                locator=page.locator(".tbl-chip[data-table="+json.dumps(table)+"]")
            else:
                locator=page.locator(".tbl-chip[onclick="+json.dumps("switchTable('"+table+"')")+"]")
            locator.first.click()
            table_actions.append({"table":table,"selected":page.evaluate("B.table"),"channel":page.evaluate("B.channel")})
        reports = page.evaluate("""(snapshot)=>{
          const initial=JSON.parse(snapshot);
          const todayValue=today();
          return AN_REPORTS.map(r=>{
            try{
              D=JSON.parse(JSON.stringify(initial));
              AN.from='2000-01-01';AN.to=todayValue;AN.f={};
              const out=r.build();
              if(!out||!Array.isArray(out.cols)||!Array.isArray(out.rows))throw Error('Invalid report output shape');
              return {id:r.id,built:true,cols:out.cols.map(c=>({h:c.h,t:c.t})),rows:out.rows,total:out.total??null};
            }catch(e){return {id:r.id,built:false,error:String(e)};}
          });
        }""", snapshot)
        populated = page.evaluate("""(snapshot)=>{
          D=JSON.parse(snapshot);
          const day=today(), m=D.menu[0];
          D.bills=[
            {id:'audit-cash',no:1,date:day,time:'12:00',table:'T-1',channel:'Dine-In',mode:'Cash',sub:100,disc:0,taxable:100,tax:5,round:0,total:105,items:[{mid:m.id,name:m.name,qty:1,price:100}],cancelled:false},
            {id:'audit-split',no:2,date:day,time:'13:00',table:'T-2',channel:'Dine-In',mode:'Split',sub:200,disc:0,taxable:200,tax:10,round:0,total:210,pays:[{mode:'Cash',amt:60},{mode:'UPI',amt:150}],items:[{mid:m.id,name:m.name,qty:2,price:100}],cancelled:false},
            {id:'audit-credit',no:3,date:day,time:'14:00',table:'T-3',channel:'Dine-In',mode:'Credit',cust:'Synthetic Guest',sub:100,disc:0,taxable:100,tax:5,round:0,total:105,items:[{mid:m.id,name:m.name,qty:1,price:100}],cancelled:false},
            {id:'audit-cancelled',no:4,date:day,time:'15:00',table:'T-4',channel:'Dine-In',mode:'Cash',sub:100,disc:0,taxable:100,tax:5,round:0,total:105,items:[{mid:m.id,name:m.name,qty:1,price:100}],cancelled:true}
          ];
          const data=JSON.stringify(D);
          return AN_REPORTS.map(r=>{
            try{
              D=JSON.parse(data);AN.from=day;AN.to=day;AN.f={};
              const out=r.build();
              if(!out||!Array.isArray(out.cols)||!Array.isArray(out.rows))throw Error('Invalid report output shape');
              return {id:r.id,built:true,cols:out.cols.map(c=>({h:c.h,t:c.t})),rows:out.rows,total:out.total??null};
            }catch(e){return {id:r.id,built:false,error:String(e)};}
          });
        }""", snapshot)
        return {"inventory":inventory,"routes":routes,"reports":reports,"populated_reports":populated,"table_actions":table_actions,"page_errors":errors,"outbound":outbound}, snapshot
    finally:
        context.close()

def index(rows):
    return {r["id"]:r for r in rows}

def handlers(route):
    return collections.Counter(c["handler"] for c in route["controls"] if c["handler"])

try:
    with sync_playwright() as p:
        browser=p.chromium.launch()
        baseline, snapshot = audit(browser, "baseline")
        candidate, _ = audit(browser, "candidate", snapshot)
        browser.close()
    failures, review = [], []
    for kind in ("routes", "reports"):
        a, b = index(baseline["inventory"][kind]), index(candidate["inventory"][kind])
        if len(a)!=len(baseline["inventory"][kind]) or len(b)!=len(candidate["inventory"][kind]):
            failures.append(f"Duplicate {kind} IDs")
        for missing in sorted(a.keys()-b.keys()):
            failures.append(f"Missing {kind}: {missing}")
        for extra in sorted(b.keys()-a.keys()):
            review.append({"kind":kind,"id":extra,"note":"New definition; review scope"})
        for key in sorted(a.keys() & b.keys()):
            if a[key]!=b[key]:
                review.append({"kind":kind,"id":key,"note":"Definition changed","baseline":a[key],"candidate":b[key]})
    for label, result in (("baseline",baseline),("candidate",candidate)):
        failures.extend(f"{label}: route failed {r['id']}" for r in result["routes"] if not r["rendered"])
        failures.extend(f"{label}: report failed {r['id']}: {r.get('error')}" for r in result["reports"] if not r["built"])
        failures.extend(f"{label}: JavaScript error {e}" for e in result["page_errors"])
        failures.extend(f"{label}: blocked outbound {e}" for e in result["outbound"])
    a,b=index(baseline["routes"]),index(candidate["routes"])
    for key in sorted(a.keys() & b.keys()):
        missing=handlers(a[key])-handlers(b[key])
        if missing:
            review.append({"kind":"route","id":key,"note":"Original inline actions absent or changed; manual review required","handlers":dict(missing)})
    a,b=index(baseline["reports"]),index(candidate["reports"])
    for key in sorted(a.keys() & b.keys()):
        if a[key]["built"] and b[key]["built"] and a[key]!=b[key]:
            # Preserve full actual outputs for diagnosis; parity is not a financial oracle.
            failures.append(f"Report output differs: {key}")
    if not baseline["table_actions"] or baseline["table_actions"]!=candidate["table_actions"]:
        failures.append("Original and candidate table actions differ")
    for label, data in (("baseline",baseline),("candidate",candidate)):
        for action in data["table_actions"]:
            if action["table"]!=action["selected"]:
                failures.append(f"{label}: table selection mismatch {action}")
        for report in data["populated_reports"]:
            if not report["built"]:
                failures.append(f"{label}: populated report failed {report['id']}: {report.get('error')}")
    if baseline["populated_reports"]!=candidate["populated_reports"]:
        a,b=index(baseline["populated_reports"]),index(candidate["populated_reports"])
        failures.extend(f"Populated report output differs: {key}" for key in sorted(a.keys()|b.keys()) if a.get(key)!=b.get(key))
    if baseline["inventory"]["pending"]!=candidate["inventory"]["pending"]:
        review.append({"kind":"reports","note":"Pending catalogue changed"})
    summary={"baseline_routes":len(baseline["routes"]),"candidate_routes":len(candidate["routes"]),
             "baseline_reports":len(baseline["reports"]),"candidate_reports":len(candidate["reports"]),
             "candidate_rendered":sum(r["rendered"] for r in candidate["routes"]),
             "candidate_reports_built":sum(r["built"] for r in candidate["reports"]),
             "failures":failures,"manual_review":review,
             "candidate_table_actions":candidate["table_actions"],
             "candidate_populated_reports_built":sum(r["built"] for r in candidate["populated_reports"]),
             "not_tested":["Individual control execution","Actual login and role enforcement","Report export execution","Native/cloud accounting and physical printing"]}
    (ROOT/"ui07-audit.json").write_text(json.dumps({"summary":summary,"baseline":baseline,"candidate":candidate},indent=2,ensure_ascii=False),encoding="utf-8")
    print(json.dumps(summary,indent=2,ensure_ascii=False))
    if failures:
        raise SystemExit(1)
finally:
    server.shutdown()
