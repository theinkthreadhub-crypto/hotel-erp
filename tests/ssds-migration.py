"""Test actual original ERP actions under baseline and SSDS CSS; no production access."""
import http.server, pathlib, threading, json, os
from playwright.sync_api import sync_playwright
ROOT=pathlib.Path(os.environ["SSDS_REVIEW_ROOT"])
class Handler(http.server.SimpleHTTPRequestHandler):
 def __init__(self,*a,**k):super().__init__(*a,directory=str(ROOT),**k)
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f"http://127.0.0.1:{server.server_port}"
def run(browser,name):
 context=browser.new_context(viewport={"width":1440,"height":900})
 outbound=[];errors=[]
 def guard(route):
  if route.request.url.startswith((base+"/","data:","blob:")):route.continue_()
  else:outbound.append(route.request.url.split("?")[0]);route.abort()
 context.route("**/*",guard)
 page=context.new_page()
 page.on("pageerror",lambda e:errors.append(str(e)))
 page.on("dialog",lambda d:d.accept())
 page.goto(base+"/"+name+".html")
 page.locator("#exist_password").fill("Review@2026")
 page.locator("#btn-exist-pull").click()
 page.locator("#lab-review-banner").wait_for(state="visible")
 routes=page.evaluate("MENU.map(x=>x[2])")
 outputs=[]
 for r in routes:
  data=page.evaluate("(r)=>{go(r);return {route:cur,text:document.querySelector('#main').innerText.slice(0,300)}}",r)
  assert data["route"]==r and data["text"].strip() and "This screen could not open" not in data["text"],(name,r,data)
  outputs.append(r)
 page.evaluate("go('gateway')")
 page.screenshot(path=str(ROOT/(name+"-dashboard.png")))
 if name=="candidate":
  page.get_by_role("button",name="Table Plan",exact=True).first.click()
  page.locator("#ssds-table-plan").wait_for()
  page.locator("#ssds-table-plan button[data-t='T-2']").first.click()
  page.locator("#ssds-table-plan .lab-tp-sel button").click()
  assert page.evaluate("cur==='bill' && B.table==='T-2'")
  page.evaluate("addItem(D.menu[0].id)")
  page.locator("#ssds-table-plan-button").click()
  page.locator("#ssds-table-plan button[data-t='T-3']").first.click()
  page.locator("#ssds-table-plan .lab-tp-sel button").click()
  assert page.evaluate("B.table==='T-2' && B.cart.length===1")
  page.get_by_role("button",name="Back to billing",exact=True).click()
  page.evaluate("saveKacchaBill(true,true);closeModal()")
  page.locator("#ssds-table-plan-button").click()
  assert "Running" in page.locator("#ssds-table-plan button[data-t='T-2']").first.inner_text()
  page.screenshot(path=str(ROOT/"candidate-table-plan.png"))
  page.locator("#ssds-table-plan button[data-t='T-3']").first.click()
  page.locator("#ssds-table-plan .lab-tp-sel button").click()
  assert page.evaluate("B.table==='T-3' && B.cart.length===0 && !!D.kaccha['T-2']")
  page.locator("#ssds-table-plan-button").click()
  page.locator("#ssds-table-plan button[data-t='T-2']").first.click()
  page.locator("#ssds-table-plan .lab-tp-sel button").click()
  assert page.evaluate("B.table==='T-2' && B.cart[0].qty===1")
  page.evaluate("delete D.kaccha['T-2'];D.kots=[];D.seq.kot=0;B=newB('T-1','Dine-In');scrBill()")
  if page.evaluate("typeof ssdsQrNotify==='function'"):
   page.evaluate("""QRS={on:true,auto:false,orders:[{id:'g_test',tbl:'T-3',status:'pending',name:'Demo Guest',items:[{name:'Paneer Tikka',qty:2,price:240}],at:Date.now()}],calls:[]};scrBill()""")
   assert page.locator(".tbl-chip[data-table='T-3']").get_attribute("data-qr-status")=="pending"
   assert "QR New" in page.locator(".tbl-chip[data-table='T-3']").inner_text()
   assert "QR Order" in page.locator(".ssds-qr-legend").inner_text()
   page.locator("#ssds-table-plan-button").click()
   assert "QR pending" in page.locator("#ssds-table-plan button[data-t='T-3']").first.inner_text()
   page.get_by_role("button",name="Back to billing",exact=True).click()
   page.evaluate("ssdsQrNotify(QRS.orders)")
   assert "Demo Guest" in page.locator("#ssds-qr-alert").inner_text()
   page.screenshot(path=str(ROOT/"candidate-qr-popup.png"))
   page.locator("#ssds-qr-alert").get_by_role("button",name="Dismiss").click()
   assert page.locator("#ssds-qr-alert").count()==0
   page.evaluate("QRS=null;scrBill()")
 page.evaluate("go('bill')")
 page.evaluate("B=newB('T-1','Dine-In');scrBill();addItem(D.menu[0].id);addItem(D.menu[0].id)")
 assert page.locator("#b_disc").is_visible()
 assert page.locator("#main .modes button[data-m='Cash']").is_visible()
 assert page.locator("#main .modes button[data-m='Split']").is_visible()
 assert page.locator("#btn-finalize-bill").is_visible()
 page.locator("button[title='Discount in percent']").click()
 page.locator("#b_disc").fill("10")
 page.locator("#b_disc").press("Tab")
 totals=page.evaluate("calc(B.cart,billDisc(),gstRate())")
 page.locator("#main .modes button[data-m='Split']").click()
 assert page.locator("#split-box input").count()>=2
 page.locator("#split-box input").nth(0).fill("100")
 page.locator("#split-box input").nth(1).fill(str(totals["total"]-100))
 assert page.evaluate("B.pays.reduce((n,x)=>n+Number(x.amt),0)")==totals["total"]
 page.screenshot(path=str(ROOT/(name+"-billing.png")))
 # Actual original functions, not the lab replacement billing engine.
 page.evaluate("withManager=(label,fn)=>fn('test');D.settings.afterBill='none';D.settings.printMode='dialog';saveKacchaBill(true,true);closeModal()")
 before=page.evaluate("D.bills.length")
 page.locator("#btn-finalize-bill").click()
 page.wait_for_function("(n)=>D.bills.length===n+1",arg=before)
 bill=page.evaluate("(()=>{const b=D.bills[D.bills.length-1];return {sub:b.sub,disc:b.disc,tax:b.tax,total:b.total,mode:b.mode,pays:b.pays,items:b.items.map(x=>({name:x.name,qty:x.qty,price:x.price}))}})()")
 assert bill["mode"]=="Split"
 assert bill["total"]==totals["total"]
 assert page.evaluate("!D.kaccha['T-1']")
 page.evaluate("closeModal();go('bill')")
 page.set_viewport_size({"width":390,"height":844})
 page.screenshot(path=str(ROOT/(name+"-mobile.png")))
 assert page.locator("#btn-finalize-bill").count()==1
 assert not errors,(name,errors)
 assert not outbound,(name,outbound)
 if name=="candidate":
  color=page.evaluate("getComputedStyle(document.querySelector('#side')).backgroundColor")
  assert color=="rgb(32, 38, 46)",color
 context.close()
 return {"routes":outputs,"totals":totals,"bill":bill}
try:
 with sync_playwright() as p:
  browser=p.chromium.launch()
  baseline=run(browser,"baseline");candidate=run(browser,"candidate")
  assert baseline==candidate,(baseline,candidate)
  print(json.dumps({"passed":True,"baseline":baseline,"candidate":candidate},indent=2))
  browser.close()
finally:server.shutdown()
