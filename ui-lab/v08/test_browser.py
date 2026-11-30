"""Browser smoke test; does not certify every business workflow."""
import tempfile, threading
from pathlib import Path
from playwright.sync_api import sync_playwright
import server

with tempfile.TemporaryDirectory() as tmp:
 server.DB=Path(tmp)/"browser.sqlite3"
 server.init()
 http=server.ThreadingHTTPServer(("127.0.0.1",0),server.Handler)
 server.PORT=http.server_port
 server.os.environ["HORECA_LAN_IP"]="127.0.0.1"
 base="http://127.0.0.1:"+str(server.PORT)
 threading.Thread(target=http.serve_forever,daemon=True).start()
 try:
  with sync_playwright() as p:
   browser=p.chromium.launch()
   context=browser.new_context(viewport={"width":1440,"height":900})
   errors=[]
   page=context.new_page()
   page.on("pageerror",lambda e:errors.append(str(e)))
   page.goto(base)
   page.locator("#loginform").wait_for()
   page.locator("#loginform button[type=submit]").click()
   page.locator("#main").wait_for()
   page.evaluate("persist()")
   routes=page.evaluate("navGroups.flatMap(g=>g[1].map(x=>x[0])).filter(permitted)")
   assert len(routes)>=48, routes
   for route in routes:
    page.evaluate("(r)=>go(r)",route)
    assert page.evaluate("page")==route, route
    assert page.locator("#main").inner_text().strip(), route
   page.evaluate("go('qr')")
   page.get_by_role("button",name="Generate QR",exact=True).click()
   link=page.get_by_role("link",name="Open phone menu")
   link.wait_for()
   phone=browser.new_context(viewport={"width":390,"height":844}).new_page()
   phone.goto(link.get_attribute("href"))
   assert phone.locator("body").inner_text().strip()
   page.set_viewport_size({"width":390,"height":844})
   page.evaluate("go('bill')")
   page.screenshot(path="mobile-billing.png")
   assert not errors, errors
   browser.close()
   print("Rendered",len(routes),"routes; QR link and mobile layout smoke tested")
 finally:
  http.shutdown();http.server_close()
