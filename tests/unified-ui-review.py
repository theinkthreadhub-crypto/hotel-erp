import functools,http.server,os,pathlib,threading,json
from playwright.sync_api import sync_playwright
root=pathlib.Path(os.environ["UI_REVIEW_ROOT"])
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(root)))
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"
results=[]
try:
    with sync_playwright() as p:
        browser=p.chromium.launch()
        for width in (390,768,1440):
            ctx=browser.new_context(viewport={"width":width,"height":900},service_workers="block")
            ctx.route("**/*",lambda r:r.continue_() if r.request.url.startswith((base+"/","data:","blob:")) else r.abort())
            page=ctx.new_page()
            errors=[]
            page.on("pageerror",lambda e:errors.append(str(e)))
            page.on("dialog",lambda d:d.dismiss())
            try:
                page.goto(base+"/candidate.html")
                page.locator("#login-screen").wait_for(state="visible")
                page.screenshot(path=str(root/f"login-{width}.png"),full_page=True)
                page.locator("#exist_password").fill("wrong")
                page.locator("#btn-exist-pull").click()
                assert page.locator("#login-screen").is_visible()
                page.locator("#exist_password").fill("Review@2026")
                page.locator("#btn-exist-pull").click()
                page.locator("#lab-review-banner").wait_for(state="visible")
                page.locator("#original-dashboard").wait_for(state="visible")
                page.screenshot(path=str(root/f"dashboard-{width}.png"))
                assert page.locator("#original-workspace option").inner_text()=="Restaurant"
                routes=page.evaluate("Object.keys(SCREENS)")
                findings=[]
                for route in routes:
                    result=page.evaluate("""id=>{
                      go(id);
                      const main=document.querySelector('#main');
                      return {id,route:cur,error:main.innerText.includes('This screen could not open'),overflow:document.documentElement.scrollWidth>innerWidth+2};
                    }""",route)
                    findings.append(result)
                    page.screenshot(path=str(root/f"{route}-{width}.png"),full_page=True)
                    page.evaluate("closeModal()")
                results.append({"width":width,"routes":findings,"errors":errors})
            finally:
                ctx.close()
        browser.close()
finally:
    server.shutdown()
    (root/"ui-review-results.json").write_text(json.dumps(results,indent=2))
print(json.dumps(results,indent=2))
assert len(results)==3
assert not any(r["errors"] or any(x["error"] or x["id"]!=x["route"] for x in r["routes"]) for r in results)
