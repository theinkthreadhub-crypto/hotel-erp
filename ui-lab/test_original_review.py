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
        page.set_viewport_size({"width":390,"height":844})
        page.evaluate("go('gateway')")
        page.screenshot(path=str(ROOT.parent/"mobile-review.png"))
        page.locator("#lab-sign-out").click()
        page.locator("#lab-sign-in").wait_for()
        browser.close()
    assert all(x["rendered"] for x in result["routes"]), "One or more original routes failed"
    assert not result["errors"], "Browser JavaScript errors found"
    assert not result["external_requests"], "External request attempted"
finally:
    server.shutdown()
    (ROOT.parent/"browser-review-results.json").write_text(json.dumps(result,indent=2),encoding="utf-8")
    print(json.dumps(result,indent=2))
