"""UI-08: responsive layout audit using real ERP screens and real login markup.
Synthetic boot only; never submit real credentials or call live endpoints.
"""
import functools,http.server,json,os,pathlib,threading
from playwright.sync_api import sync_playwright
ROOT=pathlib.Path(os.environ["SSDS_REVIEW_ROOT"])
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"

def run(browser,width):
    ctx=browser.new_context(viewport={"width":width,"height":900},service_workers="block")
    errors=[]; external=[]
    def guard(route):
        if route.request.url.startswith((base+"/","data:","blob:")): route.continue_()
        else: external.append(route.request.url.split("?")[0]);route.abort()
    ctx.route("**/*",guard)
    p=ctx.new_page()
    p.on("pageerror",lambda e:errors.append(str(e)))
    p.on("dialog",lambda d:d.dismiss())
    try:
        p.goto(base+"/candidate.html")
        assert p.locator("#lab-review-login").count()==0
        p.locator("#login-screen").wait_for(state="visible")
        p.locator("#exist_password").fill("wrong-demo-password")
        p.locator("#btn-exist-pull").click()
        assert p.locator("#login-screen").is_visible()
        assert "Incorrect" in p.locator("#lab-demo-notice").inner_text()
        p.locator("#exist_password").fill("Review@2026")
        p.locator("#btn-exist-pull").click()
        p.locator("#lab-review-banner").wait_for(state="visible")
        p.locator("#login-screen").wait_for(state="hidden")
        p.locator("#side").wait_for(state="hidden")
        assert p.evaluate("getHoReCaSidebarMode()")=="hidden"
        if width<=960:
            p.locator("#side").wait_for(state="hidden")
            original_mode=p.evaluate("getHoReCaSidebarMode()")
            p.locator("#sidebtn").click()
            p.locator("#side").wait_for(state="visible")
            assert p.locator("#side").evaluate("e=>getComputedStyle(e).position")=="fixed"
            p.locator("#sidebtn").click()
            p.locator("#side").wait_for(state="hidden")
            p.locator("#sidebtn").click()
            p.locator("#side .nav-item[onclick=\"go('gateway')\"]").click()
            p.locator("#side").wait_for(state="hidden")
            assert p.evaluate("cur")=="gateway"
            assert p.evaluate("getHoReCaSidebarMode()")==original_mode
        # Test the approved simple header without losing the original tools.
        p.locator("#ssds-tools").wait_for(state="visible")
        assert p.locator("#licbadge").is_hidden()
        p.locator("#ssds-tools").click()
        assert p.locator("#licbadge").is_visible()
        p.locator("#ssds-tools").click()
        assert p.locator("#licbadge").is_hidden()
        p.evaluate("go('bill')")
        assert p.locator(".pos-tables-single-line").is_hidden()
        p.locator("#ssds-quick-tables").click()
        assert p.locator(".pos-tables-single-line").is_visible()
        p.locator("#ssds-quick-tables").click()
        assert p.locator(".pos-tables-single-line").is_hidden()
        assert p.locator(".horeca-item-placeholder").first.evaluate("e=>getComputedStyle(e.querySelector('span')).display")=="none"
        # Assert actual card size and price visibility, not just route rendering.
        cards=p.locator(".horeca-pos-catalog .item.pic:has(.horeca-item-placeholder)")
        assert cards.count()>0
        for card in cards.all():
            bounds=card.bounding_box()
            assert bounds and 100<=bounds["height"]<=115,(width,bounds)
            footer=card.locator(".ho-v3-item-footer")
            price=footer.locator("small")
            assert price.is_visible()
            pb=price.bounding_box()
            assert pb and pb["y"]+pb["height"]<=bounds["y"]+bounds["height"]+1,(width,bounds,pb)
        if width>960:
            p.locator("#sidebtn").click()
            p.locator("#side").wait_for(state="visible")
            label=p.locator("#side .nav-item .nav-label").first
            assert label.evaluate("e=>getComputedStyle(e).fontSize")=="14px"
            assert p.locator("#side").bounding_box()["width"]>=220
            p.locator("#sidebtn").click()
            p.locator("#side").wait_for(state="hidden")
            assert p.evaluate("getHoReCaSidebarMode()")=="hidden"
            p.locator("#sidebtn").click()
            p.locator("#side").wait_for(state="visible")
            p.locator("#side .side-footer-toggle").click()
            p.locator("#side").wait_for(state="hidden")
            assert not p.evaluate("document.body.classList.contains('side-compact')")
            p.evaluate("setHoReCaSidebarMode('compact')")
            assert p.evaluate("getHoReCaSidebarMode()")=="hidden"
        p.screenshot(path=str(ROOT/f"billing-card-typography-{width}.png"))
        routes=p.evaluate("MENU.map(m=>m[2])")
        findings=[]
        for rid in ["gateway"]+routes:
            result=p.evaluate("""id=>{
                go(id);
                const root=document.querySelector('#main'),rect=root.getBoundingClientRect();
                return {id,actual:cur,rendered:cur===id&&!!root.innerText.trim()&&!root.innerText.includes('This screen could not open'),
                  documentOverflow:document.documentElement.scrollWidth>innerWidth+2,mainOverflow:root.scrollWidth>root.clientWidth+2,
                  mainWidth:Math.round(rect.width),mainScrollWidth:root.scrollWidth,
                  overflowElements:Array.from(root.querySelectorAll('*')).filter(e=>{const b=e.getBoundingClientRect();return b.width>0&&b.right>rect.right+2&&!e.closest('table')}).map(e=>({tag:e.tagName,id:e.id||'',classes:typeof e.className==='string'?e.className:'',width:Math.round(e.getBoundingClientRect().width),right:Math.round(e.getBoundingClientRect().right),overflowX:getComputedStyle(e).overflowX})).slice(0,15)};
            }""",rid)
            findings.append(result)
            if rid in ("gateway","bill","analytics","settings"):
                p.screenshot(path=str(ROOT/f"erp-{rid}-{width}.png"))
        p.evaluate("document.querySelector('#lab-review-banner').style.display='none';document.querySelector('#login-screen').style.display='flex'")
        login=[]
        for view in ("existing","signup","gate1","gate2"):
            p.evaluate("(v)=>showLoginView(v)",view)
            p.wait_for_timeout(150)
            data=p.evaluate("""v=>{
              const id=v==='existing'||v==='signup'?'login-view-welcome':'login-view-'+v;
              const el=document.getElementById(id);
              const controls=Array.from(el.querySelectorAll('input,button,select,textarea,a')).filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden');
              const off=controls.filter(e=>{const b=e.getBoundingClientRect();return b.left < -2 || b.right > innerWidth+2;}).map(e=>({id:e.id||'',label:(e.innerText||e.placeholder||'').slice(0,100)}));
              return {view:v,visible:!!el.getClientRects().length,controls:controls.length,offscreenHorizontal:off};
            }""",view)
            login.append(data)
            p.screenshot(path=str(ROOT/f"erp-login-{view}-{width}.png"))
        assert all(x["rendered"] for x in findings),(width,[x for x in findings if not x["rendered"]])
        assert all(x["visible"] and x["controls"]>0 for x in login),(width,login)
        assert not errors and not external,(width,errors,external)
        return {"width":width,"routes":findings,"login":login}
    finally:
        ctx.close()

try:
    with sync_playwright() as p:
        browser=p.chromium.launch()
        results=[run(browser,w) for w in (390,768,1440)]
        browser.close()
    summary=[{"width":r["width"],"rendered":sum(x["rendered"] for x in r["routes"]),
              "document_overflow":[x["id"] for x in r["routes"] if x["documentOverflow"]],
              "main_overflow":[{"id":x["id"],"elements":x["overflowElements"]} for x in r["routes"] if x["mainOverflow"]],
              "login_offscreen":[x for x in r["login"] if x["offscreenHorizontal"]]} for r in results]
    (ROOT/"ui08-responsive.json").write_text(json.dumps({"summary":summary,"details":results},indent=2),encoding="utf-8")
    print(json.dumps(summary,indent=2))
    # An intentional scrollable table can overflow internally. Record for visual triage, not a false failure or pass.
finally:
    server.shutdown()
