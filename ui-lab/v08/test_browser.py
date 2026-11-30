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
   phone.locator("#guest input[name=name]").fill("Test Guest")
   phone.locator("#guest input[name=phone]").fill("6"+"0"*9)
   phone.get_by_role("button",name="Start ordering",exact=True).click()
   phone.locator("article").first.wait_for()
   phone.locator("article").first.get_by_role("button",name="+",exact=True).click()
   phone.locator("#send").click()
   phone.locator("#msg").filter(has_text="sent.").wait_for()
   page.locator("#qr-alert").wait_for()
   page.locator("#qr-alert").get_by_role("button",name="View orders",exact=True).click()
   page.get_by_role("button",name="Accept & send KOT",exact=True).click()
   page.locator("#posbody").wait_for()
   assert page.evaluate("Object.values(cart).reduce((a,b)=>a+b,0)") == 1
   assert page.evaluate("D.tickets.length") == 1
   page.get_by_role("button",name="%",exact=True).click()
   page.get_by_label("Discount value").fill("10")
   page.get_by_label("Discount value").press("Tab")
   assert page.evaluate("calc().disc === Math.round(calc().sub/10)")
   page.get_by_role("button",name="Split (2+ modes)",exact=True).click()
   total=page.evaluate("calc().total/100")
   page.get_by_label("Split amount 1").fill("10")
   page.get_by_label("Split amount 2").fill(str(round(total-10,2)))
   assert "0.00" in page.locator("#inline-split-balance").inner_text()
   page.get_by_role("button",name="Collect payment",exact=True).click()
   assert page.locator("#modalForm select[name=payment]").input_value()=="Split"
   assert float(page.locator("#modalForm input[name=split_Cash]").input_value())==10
   assert float(page.locator("#modalForm input[name=split_UPI]").input_value())==round(total-10,2)
   page.get_by_role("button",name="Finalize bill",exact=True).click()
   page.get_by_role("heading",name="Bill history",exact=True).wait_for()
   assert page.evaluate("page === 'bills' && D.bills.length === 1")
   assert page.evaluate("D.bills[0].status") == "Paid"
   assert page.evaluate("D.bills[0].pays.length") == 2
   assert page.evaluate("D.bills[0].discount_type") == "PERCENT"
   phone.locator("#running").filter(has_text="Paid").wait_for()
   assert page.evaluate("Object.keys(D.orders).length") == 0
   page.reload()
   page.locator("#main").wait_for()
   assert page.evaluate("D.bills.length") == 1
   page.set_viewport_size({"width":390,"height":844})
   page.evaluate("go('bill')")
   page.screenshot(path="mobile-billing.png")
   assert not errors, errors
   browser.close()
   print("Rendered",len(routes),"routes; phone QR order, KOT, payment, reload and mobile layout tested")
 finally:
  http.shutdown();http.server_close()
