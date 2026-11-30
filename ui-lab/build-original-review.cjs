// Build only a synthetic, browser-mode review of the original ERP. Never modify original source.
const fs = require('node:fs');
const path = require('node:path');
function build(source) {
  function change(a,b) { if(!source.includes(a)) throw Error('Missing review anchor: '+a.slice(0,90)); source=source.replace(a,b); }
  const csp = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
  change('<head>','<head><meta http-equiv="Content-Security-Policy" content="'+csp+'"><meta name="robots" content="noindex">');
  source=source.replace(/<link[^>]+href="https:[^"]+"[^>]*>/g,'').replace(/<link[^>]+rel="manifest"[^>]*>/g,'');
  change("const KEY = 'hotelerp_v1';","const KEY = 'horeca_ui_lab_v04_original_demo';");
  change("const AUTH_KEY = 'hotelerp_auth';","const AUTH_KEY = 'horeca_ui_lab_v04_demo_auth';");
  change("const IDB_NAME = 'AghanyaDevanyaERP_DB';","const IDB_NAME = 'HoReCaOneLabV04Demo';");
  const bootStart=source.indexOf('(async function boot(){');
  const bootEnd=source.indexOf('// Register Service Worker for 100% offline computer execution',bootStart);
  const next=source.indexOf('function showWaQuotaInfo()',bootEnd);
  if(bootStart<0||bootEnd<0||next<0)throw Error('Original boot anchors changed');
  source=source.slice(0,bootStart)+"window.addEventListener('load', labBoot);\n\n"+source.slice(next);
  // Prevent any live external window or form from this standalone review.
  change('<body', '<body'); // fail closed if source structure changes
  const safety = `<script>
  window.open = function(url){ if(url && !String(url).startsWith('about:blank') && !String(url).startsWith('blob:')) { alert('External actions are disabled in the isolated review.'); return null; } return null; };
  document.addEventListener('click',function(e){const a=e.target.closest&&e.target.closest('a[href]');if(a&&!a.hasAttribute('download')&&/^(https?:|mailto:|tel:|whatsapp:|intent:)/i.test(a.getAttribute('href')||'')){e.preventDefault();e.stopImmediatePropagation();alert('External navigation is disabled in this review.');}},true);
  document.addEventListener('submit',function(e){e.preventDefault();},true);
  </script>`;
  change('<head>','<head>'+safety);
  const css = `<style>
  #lab-review-login{position:fixed;inset:0;background:#f3f5f7;z-index:2147483647;display:grid;place-items:center;padding:20px;font:15px/1.5 "Segoe UI",Arial,sans-serif;color:#20262e;overflow:auto}
  #lab-review-login *{box-sizing:border-box}#lab-review-login .loginbox{width:min(940px,100%);display:grid;grid-template-columns:1fr 1fr;background:white;border:1px solid #dce1e6;border-radius:8px;overflow:hidden;box-shadow:0 14px 40px #20262e12}
  #lab-review-login .intro{background:#20262e;color:#fff;padding:42px;display:flex;flex-direction:column;justify-content:center;gap:18px}
  #lab-review-login .intro h1{font-size:32px;line-height:1.2;letter-spacing:-1px;margin:0}#lab-review-login .intro em{color:#ff9858;font-style:normal}
  #lab-review-login .fields{padding:36px;display:grid;gap:13px}#lab-review-login label{font-weight:600;display:grid;gap:5px}
  #lab-review-login input{width:100%;padding:12px;border:1px solid #c9d1d9;background:white;border-radius:4px;color:#20262e;font:inherit}
  #lab-review-login button,#lab-review-banner button{cursor:pointer;font:600 14px "Segoe UI",Arial,sans-serif;padding:11px 14px;border-radius:4px;border:1px solid #ad4712;background:#ad4712;color:white}
  #lab-review-login .hint{font-size:12px;color:#626b76}#lab-review-login h2,#lab-review-login p{margin:0}#lab-review-login #lab-error{color:#9e2525;min-height:20px}
  #lab-review-banner{position:fixed;z-index:2147483000;bottom:8px;right:8px;background:#20262e;color:white;padding:6px 9px;border-radius:4px;font:12px "Segoe UI",sans-serif;display:none;align-items:center;gap:8px}
  #lab-review-banner button{font-size:12px;padding:5px 8px}
  @media(max-width:650px){#lab-review-login .loginbox{grid-template-columns:1fr}#lab-review-login .intro{padding:25px}#lab-review-login .fields{padding:22px}#lab-review-login .intro h1{font-size:26px}}
  </style>`;
  change('</head>',css+'</head>');
  // Approved Lab design applied to every original screen (visual layer only).
  const skin=fs.readFileSync(path.join(__dirname,'lab-skin.css'),'utf8');
  if(!/<html[\s>]/.test(source))throw Error('Missing review anchor: <html');
  source=source.replace(/<html(?=[\s>])/,'<html data-lab-skin="1"');
  // Palette swap inside <style> blocks only (never scripts/data): V3 blue/navy brand -> Lab charcoal/burnt orange.
  const PALETTE={'#1461df':'#ad4712','#084fb9':'#8f3a0e','#e8f1ff':'#f7e6dc','#e7f1ff':'#f7e6dc','#6da5fa':'#d9926a','#dceaff':'#f3d9c9','#0c1b30':'#20262e','#0f172a':'#20262e','#ff9707':'#ad4712','#f97316':'#ad4712','#ea580c':'#8f3a0e','#f3f7fd':'#f3f5f7','#e0e8f3':'#dce1e6','#d9e5f4':'#dce1e6','#172742':'#20262e','#657b98':'#66717d','#34506f':'#3a434e','#1669e8':'#ad4712','#155fe3':'#ad4712','#2563eb':'#ad4712','#1d4ed8':'#8f3a0e'};
  const palRe=new RegExp(Object.keys(PALETTE).join('|'),'gi');
  source=source.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,blk=>blk.replace(palRe,m=>PALETTE[m.toLowerCase()]));
  change('</head>','<style id="lab-skin">'+skin+'</style></head>');
  const extension = `
function labBoot(){
  const wantRoute=decodeURIComponent((location.hash||'').slice(1));
  // All persistent storage belongs to this separate lab origin/profile. No real authentication.
  SRV.on=false; SRV.cloud=false; SRV.saas=false;
  sessionStorage.removeItem(AUTH_KEY); localStorage.removeItem(AUTH_KEY); activeUser=null;
  const existing=document.querySelector('#login-screen');if(existing)existing.style.display='none';
  const lock=document.querySelector('#lock-screen');if(lock)lock.style.display='none';
  const overlay=document.createElement('section');overlay.id='lab-review-login';
  overlay.innerHTML='<div class="loginbox"><div class="intro"><div style="font-size:13px;letter-spacing:2px;color:#ff9858">EXPERIMENTAL RELEASE / 0.5</div><h1>HoReCa <em>One</em></h1><p>Hotel · Restaurant · Café</p><p>Review the original ERP’s complete navigation and its existing browser-mode functions.</p><p style="font-size:12px;color:#c4cad1">Synthetic data only. Not a customer sign-in or production subscription.</p></div><div class="fields"><h2>Sign in to your review workspace</h2><p class="hint">Enter the published demo credentials. Do not enter real customer details.</p><label>Property ID<input id="lab-property" autocomplete="off" value="DEMO-101"></label><label>Username<input id="lab-user" autocomplete="username" value="owner"></label><label>Password<input id="lab-password" type="password" autocomplete="off" placeholder="Enter demo password"></label><button id="lab-toggle" type="button" style="background:white;color:#20262e;border-color:#dce1e6">Show / hide password</button><button id="lab-sign-in" type="button">Sign in securely to demo</button><p id="lab-error" role="alert"></p><p class="hint">Demo password: Review@2026<br>Public review credentials only. All external services are blocked.</p></div></div>';
  document.body.appendChild(overlay);
  const banner=document.createElement('div');banner.id='lab-review-banner';banner.innerHTML='LAB / V0.5 · Synthetic data <button type="button" id="lab-sign-out">Sign out</button>';document.body.appendChild(banner);
  const by=id=>document.getElementById(id);
  by('lab-toggle').onclick=()=>{const p=by('lab-password');p.type=p.type==='password'?'text':'password'};
  function enter(){
    const hashNow=decodeURIComponent((location.hash||'').slice(1));
    if(by('lab-property').value.trim().toUpperCase()!=='DEMO-101'||by('lab-user').value.trim()!=='owner'||by('lab-password').value!=='Review@2026'){by('lab-error').textContent='Incorrect demo property, username or password.';return;}
    try{
      if(!D.auth||D.auth.userId!=='lab-owner'){
        D=ensureGrowth(seed());D.auth={isRegistered:true,userId:'lab-owner',ownerName:'Demo Owner',password:'Review@2026'};
        Object.assign(D.settings,{name:'HoReCa One Review Restaurant',theme:'horeca_light',dashStyle:'modern',address:'Synthetic property',owner:'',adminPin:'Review@2026',cashierPin:'ReviewCashier@2026',gst:5,gstScheme:'regular',gstInclusive:false,printMode:'dialog',zomatoEnabled:false,swiggyEnabled:false});
        D.menu=[['dm1','Paneer Tikka',240,'Starters'],['dm2','Dal Makhani',220,'Mains'],['dm3','Butter Naan',55,'Bread'],['dm4','Cappuccino',150,'Coffee'],['dm5','Veg Sandwich',160,'Food']].map(x=>({id:x[0],name:x[1],price:x[2],cat:x[3],recipe:[]}));
        D.demoCleanupDone=true;
      }
      Object.assign(D.subscription,{status:'active',planName:'Synthetic review only',validUntil:addDays(today(),30),isLifetime:false,cloud:false,lastSeen:Date.now()});
      activeUser={name:'Demo Owner',role:'admin',access:'admin'};
      sessionStorage.setItem(AUTH_KEY,JSON.stringify(activeUser));save();
      startUI();finishLogin();overlay.style.display='none';banner.style.display='flex';
      // Deep link from the Lab module catalogue, e.g. original.html#purchase
      const want=(hashNow&&hashNow!=='gateway')?hashNow:wantRoute;
      if(want&&want!=='gateway'&&Array.isArray(MENU)&&MENU.some(m=>m[2]===want)){try{go(want)}catch(e){console.error(e)}}
    }catch(e){by('lab-error').textContent='Review initialization failed: '+e.message;console.error(e)}
  }
  by('lab-sign-in').onclick=enter;by('lab-password').onkeydown=e=>{if(e.key==='Enter')enter()};
  by('lab-sign-out').onclick=()=>location.reload();
  // Phone: the menu button opens the sidebar as a drawer; tapping outside closes it.
  const sb=document.getElementById('sidebtn');
  if(sb)sb.addEventListener('click',e=>{if(!matchMedia('(max-width:760px)').matches)return;e.stopImmediatePropagation();e.preventDefault();document.body.classList.toggle('side-open')},true);
  document.addEventListener('click',e=>{if(document.body.classList.contains('side-open')&&matchMedia('(max-width:760px)').matches&&!e.target.closest('#side,#sidebtn'))document.body.classList.remove('side-open')},true);
}
`;
  const last=source.lastIndexOf('</script>');
  if(last<0)throw Error('Missing last script');
  const tablePlan=fs.readFileSync(path.join(__dirname,'lab-tables.js'),'utf8');
  source=source.slice(0,last)+extension+String.fromCharCode(10)+tablePlan+source.slice(last);
  return source;
}
module.exports={build};
if(require.main===module){const root=path.resolve(__dirname,'..');const out=path.resolve(process.argv[2]||path.join(root,'ui-lab','review-dist'));fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,'original.html'),build(fs.readFileSync(path.join(root,'hotel_erp.html'),'utf8')));fs.copyFileSync(path.join(root,'ui-lab','index.html'),path.join(out,'index.html'));for(const asset of ['horeca-icon-dark.png','horeca-icon-trans.png','horeca-logo-dark.png','horeca-logo-full.png','icon-192.png','icon-512.png','logo.png','favicon.ico']){if(fs.existsSync(path.join(root,asset)))fs.copyFileSync(path.join(root,asset),path.join(out,asset));}fs.mkdirSync(path.join(out,'food'),{recursive:true});if(fs.existsSync(path.join(root,'food','food-match.js')))fs.copyFileSync(path.join(root,'food','food-match.js'),path.join(out,'food','food-match.js'));}
