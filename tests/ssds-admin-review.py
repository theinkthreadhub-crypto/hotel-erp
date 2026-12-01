"""Review the original Super Admin page in isolated Chromium, with synthetic API responses."""
import functools
import http.server
import json
import os
import pathlib
import threading
from playwright.sync_api import sync_playwright

ROOT=pathlib.Path(os.environ["SSDS_REVIEW_ROOT"])
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"
HOTELS=[{"name":"Synthetic Hotel Alpha","code":"DEMO-ALPHA","status":"active","lifetime":True,"lic":"lifetime","owner":"Synthetic Owner","created":1700000000000,"seen":1700000000000},{"name":"Synthetic Cafe Beta","code":"DEMO-BETA","status":"suspended","created":1700000000001}]

def test(browser,filename,width):
    ctx=browser.new_context(viewport={"width":width,"height":844 if width<800 else 900},service_workers="block")
    errors=[]; requests=[]; unexpected=[]
    def route(r):
        url=r.request.url
        if url.startswith(base+"/api/"):
            endpoint=url[len(base):].split("?")[0]
            requests.append(endpoint)
            if r.request.headers.get("x-setu-admin")!="synthetic-test-key":
                r.fulfill(status=401,json={"error":"Invalid Admin Key"});return
            if endpoint=="/api/admin/meta":
                r.fulfill(json={"ok":True});return
            if endpoint=="/api/admin/hotels":
                r.fulfill(json={"hotels":HOTELS,"ticketsUnread":0});return
            unexpected.append(endpoint);r.fulfill(status=403,json={"error":"Synthetic test blocks all other APIs"});return
        if url.startswith(base+"/") or url.startswith(("data:","blob:")):
            r.continue_()
        else:
            r.abort()
    ctx.route("**/*",route)
    p=ctx.new_page()
    p.on("pageerror",lambda e:errors.append(str(e)))
    try:
        p.goto(base+"/"+filename)
        p.locator("#login").wait_for(state="visible")
        assert p.locator("#app").is_hidden()
        p.locator("#key").fill("wrong-test-key")
        p.locator("#lf button.big").click()
        p.locator("#lerr").get_by_text("Invalid Admin Key",exact=False).wait_for()
        assert p.locator("#app").is_hidden()
        p.locator("#key").fill("synthetic-test-key")
        p.locator("#remember").uncheck()
        p.locator("#lf button.big").click()
        p.locator("#cards .hc").first.wait_for()
        assert p.locator("#cards .hc").count()==2
        p.locator("#q").fill("Alpha")
        assert p.locator("#cards .hc").count()==1
        assert "DEMO-ALPHA" in p.locator("#cards").inner_text()
        p.locator("#q").fill("")
        assert p.locator("#cards .hc").count()==2
        p.locator("#nav button").filter(has_text="More").click()
        p.locator("#main .li").filter(has_text="Create new hotel").wait_for()
        controls=p.locator("#main .li").count()
        p.locator("#nav button").filter(has_text="Hotels").click()
        p.locator("#cards .hc").first.wait_for()
        look=p.evaluate("document.documentElement.dataset.look")
        if filename=="admin.html":
            assert look=="light"
            assert p.locator("#hdr").evaluate("e=>getComputedStyle(e).backgroundColor")=="rgb(32, 38, 46)"
            assert p.locator("#cards .hc").first.evaluate("e=>getComputedStyle(e).borderRadius")=="5px"
        overflow=p.evaluate("document.documentElement.scrollWidth>innerWidth+2")
        p.screenshot(path=str(ROOT/(filename.replace(".html","")+"-"+str(width)+".png")),full_page=True)
        assert not errors,(filename,width,errors)
        assert not unexpected,(filename,width,unexpected)
        return {"width":width,"more_controls":controls,"hotel_count":2,"wrong_key_rejected":True,"search":True,"horizontal_overflow":overflow,"look":look,"requests":requests}
    finally:
        ctx.close()

try:
    with sync_playwright() as p:
        b=p.chromium.launch()
        results=[]
        for width in (390,768,1440):
            original=test(b,"admin-original.html",width)
            candidate=test(b,"admin.html",width)
            assert original["more_controls"]==candidate["more_controls"],"Original More controls changed"
            assert original["requests"]==candidate["requests"],"Admin API flow changed"
            assert not candidate["horizontal_overflow"],candidate
            results.append({"baseline":original,"candidate":candidate})
        b.close()
    (ROOT/"admin-review.json").write_text(json.dumps(results,indent=2),encoding="utf-8")
    print(json.dumps({"passed":True,"viewports":[390,768,1440],"checks":"synthetic invalid/valid admin key, original hotel list and search, More navigation, style and overflow; not actual cloud auth or Android device"},indent=2))
finally:
    server.shutdown()
