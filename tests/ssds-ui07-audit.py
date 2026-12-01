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
        page.locator("#lab-password").fill("Review@2026")
        page.locator("#lab-sign-in").click()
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
        return {"inventory":inventory,"routes":routes,"reports":reports,"page_errors":errors,"outbound":outbound}, snapshot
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
    if baseline["inventory"]["pending"]!=candidate["inventory"]["pending"]:
        review.append({"kind":"reports","note":"Pending catalogue changed"})
    summary={"baseline_routes":len(baseline["routes"]),"candidate_routes":len(candidate["routes"]),
             "baseline_reports":len(baseline["reports"]),"candidate_reports":len(candidate["reports"]),
             "candidate_rendered":sum(r["rendered"] for r in candidate["routes"]),
             "candidate_reports_built":sum(r["built"] for r in candidate["reports"]),
             "failures":failures,"manual_review":review,
             "not_tested":["Individual control execution","Actual login and role enforcement","Report export execution","Native/cloud accounting and physical printing"]}
    (ROOT/"ui07-audit.json").write_text(json.dumps({"summary":summary,"baseline":baseline,"candidate":candidate},indent=2,ensure_ascii=False),encoding="utf-8")
    print(json.dumps(summary,indent=2,ensure_ascii=False))
    if failures:
        raise SystemExit(1)
finally:
    server.shutdown()
