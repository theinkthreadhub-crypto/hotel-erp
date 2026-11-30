"""Actual browser smoke test of generated review, using only synthetic data."""
import http.server, pathlib, threading, json
from playwright.sync_api import sync_playwright
ROOT=pathlib.Path(__file__).resolve().parent/"review-dist"
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self,*a,**k): super().__init__(*a,directory=str(ROOT),**k)
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"
result={"routes":[],"errors":[],"external_requests":[]}
try:
    with sync_playwright() as p:
        browser=p.chromium.launch()
        context=browser.new_context(viewport={"width":1366,"height":768})
        def route_guard(route):
            if route.request.url.startswith(base+"/") or route.request.url.startswith(("data:","blob:")): route.continue_()
            else:
                result["external_requests"].append(route.request.url.split("?")[0])
                route.abort()
        context.route("**/*",route_guard)
        page=context.new_page()
        page.on("pageerror",lambda e:result["errors"].append(str(e)[:300]))
        page.goto(base+"/original.html")
        page.locator("#lab-sign-in").wait_for()
        page.locator("#lab-password").fill("wrong")
        page.locator("#lab-sign-in").click()
        assert "Incorrect" in page.locator("#lab-error").inner_text()
        page.locator("#lab-password").fill("Review@2026")
        page.locator("#lab-sign-in").click()
        page.locator("#lab-review-banner").wait_for(state="visible",timeout=15000)
        routes=page.evaluate("MENU.map(x=>x[2])")
        for r in routes:
            try:
                value=page.evaluate("(r)=>{go(r);return {route:cur,text:document.querySelector('#main').innerText.slice(0,300)}}",r)
                result["routes"].append({"route":r,"rendered":value["route"]==r and "This screen could not open" not in value["text"]})
            except Exception as e: result["routes"].append({"route":r,"rendered":False,"error":str(e)[:300]})
        # Table Plan -> Billing Desk -> KOT -> settle -> back to Table Plan (original billing code)
        page.evaluate("confirm=()=>true")
        page.evaluate("go('tables')")
        assert page.locator(".lab-tp-tile").count()>0, "Table Plan has no tables"
        page.evaluate("labOpenTable('T-2')")
        assert page.evaluate("cur+'|'+B.table")=="bill|T-2", "Table did not open its bill"
        assert page.evaluate("getComputedStyle(document.querySelector('.pos-tables-single-line')||document.body).display")=="none", "Table strip still visible on Billing Desk"
        page.evaluate("addItem(D.menu[0].id);addItem(D.menu[0].id)")
        page.locator(".horeca-pos-checkout button", has_text="Save Order & Send KOT").click()
        page.evaluate("closeModal();go('tables')")
        assert "Running" in page.locator(".lab-tp-tile[data-t='T-2']").inner_text(), "Running order not shown on Table Plan"
        page.evaluate("labOpenTable('T-2')")
        page.locator(".horeca-pos-checkout button", has_text="Finalize Bill").click()
        page.locator("#mbox button", has_text="New Bill / Select Table").click()
        assert page.evaluate("cur")=="tables", "Settled bill did not return to Table Plan"
        assert "Available" in page.locator(".lab-tp-tile[data-t='T-2']").inner_text(), "Table not freed after settling"
        result["table_plan_flow"]=True
        # Lab design is applied to the original screens
        skin=page.evaluate("({attr:document.documentElement.getAttribute('data-lab-skin'),side:getComputedStyle(document.getElementById('side')).backgroundColor,btn:getComputedStyle(document.querySelector('#main .btn')||document.body).backgroundColor})")
        result["skin"]=skin
        assert skin["attr"]=="1" and skin["side"]=="rgb(32, 38, 46)", "Lab skin not applied"
        page.set_viewport_size({"width":390,"height":844})
        page.evaluate("go('gateway')")
        # Phone: sidebar hidden until the menu button opens it as a drawer
        assert page.evaluate("getComputedStyle(document.getElementById('side')).display")=="none", "Sidebar should be hidden on phone"
        page.locator("#sidebtn").click()
        assert page.evaluate("getComputedStyle(document.getElementById('side')).position")=="fixed", "Phone drawer did not open"
        # Groups start collapsed: open "Purchase & Stock", then pick a module
        if page.locator("#side .nav-item", has_text="Purchase / Stock In").count()==0:
            page.locator("#side .side-section-header", has_text="Purchase").first.click()
        page.locator("#side .nav-item", has_text="Purchase / Stock In").first.click()
        assert page.evaluate("cur")=="purchase" and "side-open" not in page.evaluate("document.body.className"), "Drawer navigation failed"
        result["mobile_drawer"]=True
        page.evaluate("go('gateway')")
        page.screenshot(path=str(ROOT.parent/"mobile-review.png"))
        page.locator("#lab-sign-out").click()
        page.locator("#lab-sign-in").wait_for()
        # Deep link from the Lab module catalogue opens that module after sign-in
        page.set_viewport_size({"width":1366,"height":768})
        page.goto(base+"/original.html#stock")
        page.locator("#lab-password").fill("Review@2026")
        page.locator("#lab-sign-in").click()
        page.locator("#lab-review-banner").wait_for(state="visible",timeout=15000)
        assert page.evaluate("cur")=="stock", "Deep link did not open the requested module"
        result["deep_link"]=True
        page.goto(base+"/index.html")
        page.select_option("#tenant","combo")
        page.locator("[data-action='nav:Module catalogue']").click()
        result["catalogue_full_links"]=page.locator("a[href^='original.html#']").count()
        assert result["catalogue_full_links"]>=20, "Catalogue missing full-module links"
        browser.close()
    assert all(x["rendered"] for x in result["routes"]), "One or more original routes failed"
    assert not result["errors"], "Browser JavaScript errors found"
    assert not result["external_requests"], "External request attempted"
finally:
    server.shutdown()
    (ROOT.parent/"browser-review-results.json").write_text(json.dumps(result,indent=2),encoding="utf-8")
    print(json.dumps(result,indent=2))
