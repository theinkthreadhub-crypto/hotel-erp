// Setu Pro Cloud SaaS - Cloudflare Worker + Durable Objects (SQLite)
// Powered by Aghanya Devanya Enterprises
//
// One Worker serves every hotel. Each hotel is its own Durable Object (its own SQLite
// database), found by Hotel Code (X-Setu-Hotel header) or by the hotel's own domain /
// subdomain. A Registry object keeps the hotel list, domains, payments and the Super Admin
// audit log. The /api/* contract matches app_main.py (LAN server), so hotel_erp.html runs
// unchanged in LAN, desktop and cloud mode.
//
// Configuration-driven: the Super Admin sets plan, features, billing template and rules
// per hotel. The Worker writes that config into the hotel's data as `saas` (server-owned,
// clients cannot change it), so every device picks it up without a redeploy.
//
// Billing: Razorpay Subscriptions. Every paid cycle issues a real signed SETU license key
// (same ECDSA format as keygen.py) into the hotel's data. Writes are refused (HTTP 402)
// once the paid period + grace ends or the hotel is suspended.
import { DurableObject } from 'cloudflare:workers';
import {normalizeAggregatorOrder,outletHotel} from './aggregators.js';
import * as SEC from './security.js';

const CHUNK = 500000;                 // chars per row; <= 1.5 MB UTF-8, under the 2 MB row limit
const KEEP_BACKUPS = 30;              // end-of-day snapshots kept per hotel
const TOKEN_DAYS = 180;               // phone login stays valid this long without use
const FAIL_LIMIT = 5;                 // wrong PINs per IP ...
const FAIL_WINDOW = 15 * 60 * 1000;   // ... inside this window locks that IP for the window
// Super Admin key guessing: per IP and for everyone together
const ADMIN_IP_LIMIT = 5, ADMIN_IP_WINDOW = 15 * 60 * 1000;
const ADMIN_ALL_LIMIT = 20, ADMIN_ALL_WINDOW = 60 * 60 * 1000;
const GLOBAL_FAIL_LIMIT = 40;         // wrong PINs from everyone per window locks the hotel's login
const SIGNUP_LIMIT = 5;               // new hotels per IP per hour
const GRACE_DAYS = 3;                 // saving keeps working this long after the paid period
const WEAK_PINS = new Set(['1234', '1111', '0000', '4321', '9999', '123456', '111111', '000000', 'demo', 'admin', 'password']);
const MAX_BODY = 100 * 1024 * 1024;
const DAY = 864e5;
const COUNTER_BILL_DAYS = 60;           // SQLite-counter hotel: days of counter bills the website / owner app gets
const WEB_BILLS_PER_DAY = 5;            // hotel with a counter PC: bills a day from the website (emergency only)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const LIC_EPOCH = Date.UTC(2026, 0, 1);

// ---------- Product catalogue: modules, plans and business templates ----------
// Feature key -> label and the top-level data keys only that module writes. When a module is
// off for a hotel, the server keeps its stored copy of those keys (changes are ignored).
const FEATURES = {
  whatsapp:     { label: 'WhatsApp Receipts & Messaging', keys: ['waMessages'] },
  kot:          { label: 'Kitchen Display (KOT)', keys: [] },
  online:       { label: 'Zomato / Swiggy Desk + Settlement', keys: ['onlineOrders'] },
  inventory:    { label: 'Stock, Purchase & Suppliers', keys: ['stock'] },
  qr:           { label: 'QR Menu & Table Orders', keys: [] },
  loyalty:      { label: 'Customers, Loyalty & Wallet', keys: [] },
  staff:        { label: 'Staff Salary & Attendance', keys: ['att'] },
  captain:      { label: 'Captain App (Waiter Mobile)', keys: [] },
  reservations: { label: 'Table Reservations', keys: ['reservations'] },
  tokens:       { label: 'Token Display (TV)', keys: [] },
  reports:      { label: 'Reports & Tally Export', keys: [] },
  outlets:      { label: 'Multi-Outlet Dashboard', keys: ['outlets'] },
  ai:           { label: 'Setu AI (Gemini)', keys: [] }
};
const TIERS = {
  basic:   { label: 'Basic', features: ['whatsapp', 'kot', 'qr', 'tokens'] },
  premium: { label: 'Premium', features: ['whatsapp', 'kot', 'qr', 'tokens', 'inventory', 'loyalty', 'captain', 'reservations', 'reports', 'staff', 'ai'] },
  diamond: { label: 'Diamond', features: Object.keys(FEATURES) }
};
const TEMPLATES = {
  restaurant:   { label: 'Restaurant', tier: 'premium', billing: { paper: '80', showTable: true, showCustomer: true, fields: [] } },
  cafe:         { label: 'Cafe / QSR', tier: 'basic', billing: { paper: '58', showTable: false, showCustomer: true, fields: [] } },
  hotel:        { label: 'Hotel Restaurant (Room No. on bill)', tier: 'diamond', billing: { paper: 'A6', showTable: true, showCustomer: true, fields: [{ label: 'Room No', required: false }, { label: 'Guest Name', required: false }] } },
  cloudkitchen: { label: 'Cloud Kitchen', tier: 'premium', billing: { paper: '80', showTable: false, showCustomer: true, fields: [] }, overrides: { online: true } }
};

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Setu-Token, X-Setu-Hotel, X-Setu-Launch, X-Setu-Elev, X-Setu-Sync, X-Setu-Caps'
};
const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: HEADERS });
const rawJson = (code, text) => new Response(text, { status: code, headers: HEADERS });
const enc = s => new TextEncoder().encode(s);
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
const istDay = (ms = Date.now()) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
// Same rule as the app (changeOwnerPass): short, listed, or one repeated character
const isWeak = pin => String(pin).length < 4 || WEAK_PINS.has(String(pin).toLowerCase()) || /^(.)\1+$/.test(String(pin));
// One rule for every owner / manager password the cloud creates or changes (sign-up, registration, password change):
// at least 4 characters, nothing else. Staff PINs keep the stricter isWeak rule.
const OWNER_PW_MIN = 4;
const ownerPwShort = pw => String(pw).length < OWNER_PW_MIN;
const passwordProblem = pw => ownerPwShort(pw) ? 'Password must be at least 4 characters' : '';
// A 10-digit Indian mobile number typed where a Hotel ID is expected
const asPhone = v => { const d = String(v || '').replace(/[\s+-]/g, ''); const m = /^(?:91|0)?([6-9]\d{9})$/.exec(d); return m ? m[1] : ''; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function sameText(a, b){
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for(let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0 && a.length > 0;
}

// Vendor-issued first-login password: 12 characters in 3 groups, no look-alike characters (0/O, 1/l/I)
const PW_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function tempPassword(){
  for(;;){
    const b = new Uint8Array(12);
    crypto.getRandomValues(b);
    const raw = [...b].map(x => PW_CHARS[x % PW_CHARS.length]).join('');
    const pw = raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8);
    if(/[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw)) return pw;
  }
}

function randomHex(n){
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return hex(b);
}

const sha256 = async text => hex(await crypto.subtle.digest('SHA-256', enc(text)));

function canonicalJson(obj){
  if(obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if(Array.isArray(obj)) return '[' + obj.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

// ---- Smart Food Visuals: dish photo checks (same rules as the counter PC, setu_media.py) ----
const MEDIA_MAX_FULL = 400 * 1024, MEDIA_MAX_THUMB = 60 * 1024, MEDIA_MAX_FILES = 3000, MEDIA_MAX_BYTES = 300 * 1024 * 1024;
const unb64 = s => { const t = atob(s); const u = new Uint8Array(t.length); for(let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u; };
const b64 = buf => { const u = new Uint8Array(buf); let s = ''; for(let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const sniffImg = u => u.length >= 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50 ? 'image/webp'
  : u.length >= 4 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff ? 'image/jpeg' : '';
async function mediaCheck(it){
  if(!it || typeof it.full !== 'string' || typeof it.thumb !== 'string') return { error: 'not a photo' };
  if(it.full.length > MEDIA_MAX_FULL * 4 / 3 + 8 || it.thumb.length > MEDIA_MAX_THUMB * 4 / 3 + 8) return { error: 'photo too large' };
  let full, thumb;
  try{ full = unb64(it.full); thumb = unb64(it.thumb); }catch(e){ return { error: 'not a photo' }; }
  if(!full.length || !thumb.length || full.length > MEDIA_MAX_FULL || thumb.length > MEDIA_MAX_THUMB) return { error: 'photo too large' };
  const ct = sniffImg(full);
  if(!ct || !sniffImg(thumb)) return { error: 'only WebP or JPEG photos (the app converts them for you)' };
  const id = 'm_' + hex(await crypto.subtle.digest('SHA-256', full)).slice(0, 32);
  if(it.id && it.id !== id) return { error: 'photo id does not match its content' };
  return { id, ct, full: full.buffer, thumb: thumb.buffer };
}

async function hmac(secret, text){
  const key = await crypto.subtle.importKey('raw', enc(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc(text)));
}

// Split without cutting a surrogate pair in half (a lone half would corrupt the text in SQLite)
function chunks(text){
  const out = [];
  for(let i = 0; i < text.length;){
    let end = Math.min(i + CHUNK, text.length);
    const c = text.charCodeAt(end - 1);
    if(end < text.length && c >= 0xD800 && c <= 0xDBFF) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out.length ? out : [''];
}

// gzip + base64 text: end-of-day backups take about 8-10 times less space
async function gzipB64(text){
  const buf = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let s = '';
  for(let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
}
async function gunzipB64(b64){
  const bin = atob(b64), buf = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

// Razorpay plans: keys like "premium_monthly" -> { tier, label, price, days, razorpay }
function plans(env){
  try{ return JSON.parse(env.PLANS || '{}'); }catch(e){ return {}; }
}

// ---------- Hotel configuration (Feature Manager, Billing Builder, Rules) ----------
const str = (v, n) => String(v ?? '').trim().slice(0, n);

function cleanBilling(b = {}){
  const out = {
    paper: ['58', '80', 'A6'].includes(String(b.paper)) ? String(b.paper) : '58',
    showLogo: !!b.showLogo,
    logoUrl: /^https:\/\/[^\s"'<>]{4,300}$/.test(b.logoUrl || '') ? b.logoUrl : '',
    showTable: b.showTable !== false,
    showCustomer: b.showCustomer !== false,
    headerNote: str(b.headerNote, 100),
    footer: str(b.footer, 200),
    fields: (Array.isArray(b.fields) ? b.fields : []).slice(0, 6)
      .map(f => ({ label: str(f && f.label, 30), required: !!(f && f.required) })).filter(f => f.label)
  };
  // Field labels become keys on the bill: keep them unique
  out.fields = out.fields.filter((f, i, a) => a.findIndex(x => x.label.toLowerCase() === f.label.toLowerCase()) === i);
  return out;
}

function cleanRules(r = {}){
  const num = (v, lo, hi) => v === '' || v === null || v === undefined || isNaN(+v) ? null : Math.max(lo, Math.min(hi, +v));
  return { maxDiscPct: num(r.maxDiscPct, 0, 100), phoneAbove: num(r.phoneAbove, 0, 1e7) };
}

function newConfig(type, tier){
  const t = TEMPLATES[type] || TEMPLATES.restaurant;
  return { businessType: TEMPLATES[type] ? type : 'restaurant', tier: TIERS[tier] ? tier : t.tier, overrides: { ...(t.overrides || {}) },
    billing: cleanBilling(t.billing), rules: cleanRules({}), ver: 1 };
}

// Is the hotel really using Setu? Bills (not cancelled) per day for the last 8 days (IST), all bills, last bill date
function billUsage(d, now = Date.now()){
  const days = {}, from = istDay(now - 7 * DAY);
  let ball = 0, lastbill = '';
  (Array.isArray(d.bills) ? d.bills : []).forEach(b => {
    if(!b || b.cancelled) return;
    ball++;
    const day = String(b.date || '').slice(0, 10);
    if(day > lastbill) lastbill = day;
    if(day >= from) days[day] = (days[day] || 0) + 1;
  });
  const bdays = JSON.stringify(days);
  return { bdays, ball, lastbill, key: bdays + '|' + ball + '|' + lastbill };
}

// An error the vendor cleared stays hidden until it happens again (account.errAck = "everything up to then",
// account.errHide = {error id: time} for single ones). The devices keep sending their log; nothing in D is changed.
const errCleared = (e, a) => !!a && (+e.at <= (+a.errAck || 0) || +e.at <= (+((a.errHide || {})[e.id]) || 0));
// Errors the hotel's devices reported (D.errSync, kept by the app): count in the last 24 hours + the newest one
function errUsage(d, now = Date.now(), a = null){
  const list = (Array.isArray(d.errSync) ? d.errSync : []).filter(e => e && +e.at && !errCleared(e, a));
  const errs = list.filter(e => now - e.at < DAY).reduce((n, e) => n + (+e.n || 1), 0);
  const last = list.reduce((m, e) => !m || e.at > m.at ? e : m, null);
  const lasterr = last ? JSON.stringify({ at: last.at, kya: String(last.kya || '').slice(0, 160), dev: String(last.dev || '').slice(0, 30) }) : '';
  return { errs, lasterr, key: errs + '|' + lasterr };
}

// What the hotel's devices see in D.saas
function saasView(a){
  const c = a.config || newConfig('restaurant');
  const tier = TIERS[c.tier] ? c.tier : 'premium';
  const features = {};
  Object.keys(FEATURES).forEach(k => features[k] = k in (c.overrides || {}) ? !!c.overrides[k] : TIERS[tier].features.includes(k));
  return { hotel: a.code, tier, tierLabel: TIERS[tier].label, businessType: c.businessType, features, billing: c.billing, rules: c.rules, ver: c.ver || 1,
    notice: a.notice || null, offline: !!a.offline,
    // Super Admin asked this counter PC to move its data to SQLite (done at the next start of Setu on that PC)
    ...(a.moveStorage && !a.sqliteCounter ? { moveStorage: 'sqlite' } : {}),
    waCredits: typeof a.waCredits === 'number' ? a.waCredits : 0,
    waTotalSent: a.waTotalSent || 0,
    waCreditSeq: a.waCreditRechargeSeq || 0,
    // Counter-PC hotel billing on the website: daily limit and an emergency unlock (shown in the app, enforced on save)
    ...(a.plan === 'counter' ? { webMax: a.webMax ?? WEB_BILLS_PER_DAY, webUnlockUntil: a.webUnlockUntil || 0 } : {}),
    lock: a.status === 'suspended' ? { lv: 2, msg: 'Your Setu account is suspended. Please contact Aghanya Devanya Enterprises.', at: a.suspendedAt || 0 } : a.lock || null };
}

// ---------- License keys (same format as keygen.py / getActivationKeyInfo in the app) ----------
function b32encode(bytes){
  let bits = '';
  bytes.forEach(b => bits += b.toString(2).padStart(8, '0'));
  bits += '0'.repeat((5 - bits.length % 5) % 5);
  let out = '';
  for(let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

// ---------- Authenticator app (TOTP, RFC 6238: SHA-1, 30 s, 6 digits) for the Super Admin ----------
const totpKey = secret => { const t = String(secret || '').toUpperCase().replace(/[^A-Z2-7]/g, ''); return b32decode(t, Math.floor(t.length * 5 / 8)); };
async function totpAt(secret, step){
  const key = await crypto.subtle.importKey('raw', totpKey(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(4, step);
  new DataView(msg.buffer).setUint32(0, Math.floor(step / 2 ** 32));
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg)), o = h[19] & 15;
  return String(((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1e6).padStart(6, '0');
}
async function totpOk(secret, code){
  const c = String(code || '').replace(/\D/g, ''), step = Math.floor(Date.now() / 30000);
  if(c.length !== 6 || !secret) return false;
  for(const d of [-1, 0, 1]) if(sameText(await totpAt(secret, step + d), c)) return true;   // phone clock may be 30 s off
  return false;
}
// After a right code the phone keeps a 30-day session, so the code is asked once per device, not on every tap
const OTP_SESSION_DAYS = 30;
async function otpSession(env, secret, until){ return until + '.' + (await hmac(env.ADMIN_KEY + secret, 'otp.' + until)).slice(0, 32); }
async function otpSessionOk(env, secret, tok){
  const [until] = String(tok || '').split('.');
  return +until > Date.now() && sameText(await otpSession(env, secret, +until), tok);
}

// kind: 1 = days (added), 2 = minutes (demo), 3 = lifetime, 4 = owner password reset, 5 = days from today (replaces the date),
//       6 = Master Key for first installs (any PC, N days from activation, usable MASTER_KEY_LIFE days after it is made)
const MASTER_KEY_LIFE = 180;
async function makeLicenseKey(env, installId, days, kind = 1, pem = env.LICENSE_PRIVATE_KEY){
  if(!pem) throw new Error('LICENSE_PRIVATE_KEY secret is not set');
  const clean = String(installId || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if(clean.length < 8 && kind !== 6) throw new Error('install id missing');
  days = kind === 3 || kind === 4 ? 0 : Math.max(1, Math.min(65535, Math.round(days)));
  // Kind 6 (Master Key) works on any computer: no Install ID inside
  const ih = kind === 6 ? new Uint8Array(4) : new Uint8Array(await crypto.subtle.digest('SHA-256', enc(clean)));
  const serial = new Uint8Array(3);
  crypto.getRandomValues(serial);
  const issued = Math.floor((Date.now() + 330 * 60000 - LIC_EPOCH) / DAY);
  const payload = new Uint8Array([1, kind, days >> 8, days & 255, ih[0], ih[1], ih[2], ih[3], ...serial, issued >> 8, issued & 255]);
  const priv = await crypto.subtle.importKey('pkcs8', pemBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, payload));
  const all = new Uint8Array(77);
  all.set(payload);
  all.set(sig, 13);
  return 'SETU-' + b32encode(all).match(/.{1,8}/g).join('-');
}
// HoReCa One plan key (kind 9): which features the client bought + the business type, bound to the owner's mobile
// (the PC's Business ID). Feature order = HoReCa One licence.rs FEATURES; never reorder.
const PLAN_FEATURES = [['whatsapp', 'WhatsApp bills, KOT and reports'], ['qr', 'QR table ordering'], ['tokens', 'Token numbers and token TV'],
  ['inventory', 'Stock, recipes, suppliers and purchase'], ['online', 'Zomato / Swiggy orders'], ['bookings', 'Bookings'], ['staff', 'Staff and salary'],
  ['outlets', 'Multi-outlet view'], ['accounts', 'Income and expenses'], ['banquet', 'Banquet halls and events'], ['loyalty', 'Loyalty points'],
  ['kitchen', 'Kitchen display and kitchen stations'], ['tally', 'Tally and e-invoice export'], ['phone', 'Phone app and owner app from anywhere'],
  ['agents', 'Travel agent commission']];
const PLAN_EDITIONS = ['', 'retail', 'restaurant', 'hotel'];
// until: last day the plan runs (ms, India date) → a kind 10 subscription key; null → kind 9 (no end date)
async function makePlanKey(pem, business, edition, features, until){
  const id = String(business || '').replace(/\D/g, '').slice(-10);
  if(id.length !== 10) throw new Error("Business ID must be the owner's 10-digit mobile number");
  const ed = PLAN_EDITIONS.indexOf(edition);
  if(ed < 1) throw new Error('Choose the business type');
  let mask = 0;
  for(const f of features){ const i = PLAN_FEATURES.findIndex(x => x[0] === f); if(i < 0) throw new Error('Unknown feature: ' + f); mask |= 1 << i; }
  const ih = new Uint8Array(await crypto.subtle.digest('SHA-256', enc(id)));
  const rnd = new Uint8Array(2); crypto.getRandomValues(rnd);
  const issued = Math.floor((Date.now() + 330 * 60000 - LIC_EPOCH) / DAY);
  const last = until ? Math.floor((until + 330 * 60000 - LIC_EPOCH) / DAY) : 0;
  if(until && !(last >= issued && last < 65535)) throw new Error('The plan end date must be today or later');
  const payload = until
    ? new Uint8Array([1, 10, mask >> 8, mask & 255, ih[0], ih[1], ih[2], ih[3], ed, last >> 8, last & 255, issued >> 8, issued & 255])
    : new Uint8Array([1, 9, mask >> 8, mask & 255, ih[0], ih[1], ih[2], ih[3], ed, rnd[0], rnd[1], issued >> 8, issued & 255]);
  const priv = await crypto.subtle.importKey('pkcs8', pemBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, payload));
  const all = new Uint8Array(77); all.set(payload); all.set(sig, 13);
  return 'SETU-' + b32encode(all).match(/.{1,8}/g).join('-');
}
// Short plan code (12 letters/digits, e.g. 7K4M-Q2XP-9WRT) for reading out on the phone; checked by HoReCa One
// (src-tauri/src/licence.rs verify_short). 60 bits: features(15) business type(2) last day(12, 0 = lifetime) and a
// 31-bit check over those + the owner's mobile. SHORT_PEPPER must match licence.rs; never change it.
const SHORT_PEPPER = 'a2737c77a73e32e8f7b06eebce476d1f';
const SHORT_ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
async function makeShortCode(business, edition, features, until){
  const id = String(business || '').replace(/\D/g, '').slice(-10);
  const ed = PLAN_EDITIONS.indexOf(edition);
  let mask = 0;
  for(const f of features){ const i = PLAN_FEATURES.findIndex(x => x[0] === f); if(i >= 0 && i < 15) mask |= 1 << i; }
  const last = until ? Math.floor((until + 330 * 60000 - LIC_EPOCH) / DAY) : 0;
  if(id.length !== 10 || ed < 1 || last > 4095) return '';
  const p = ((mask & 0x7fff) << 14 | (ed & 3) << 12 | last) >>> 0;
  const inner = new Uint8Array(await crypto.subtle.digest('SHA-256', enc('SETU-SHORT-1|' + SHORT_PEPPER)));
  const tail = enc('|' + id + '|');
  const pb = new Uint8Array([p >>> 24, (p >>> 16) & 255, (p >>> 8) & 255, p & 255]);
  const all = new Uint8Array(inner.length + tail.length + 4); all.set(inner); all.set(tail, inner.length); all.set(pb, inner.length + tail.length);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', all));
  const mac = (((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0) >>> 1;
  let n = (BigInt(p) << 31n) | BigInt(mac), s = '';
  for(let i = 0; i < 12; i++){ s = SHORT_ABC[Number(n & 31n)] + s; n >>= 5n; }
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}
const pemBytes = pem => Uint8Array.from(atob(String(pem).replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0));

// Keygen in Super Admin: the LICENSE_PRIVATE_KEY secret, or the key file the vendor pasted once (Super Admin -> Keygen)
const KEY_PLANS = { '1m': [1, 30, '1 Month'], '3m': [1, 90, '3 Months'], '6m': [1, 180, '6 Months'], '1y': [1, 365, '1 Year'],
  life: [3, 0, 'Lifetime'], demo1h: [2, 60, 'Demo 1 Hour'], demo24h: [2, 1440, 'Demo 24 Hours'], reset: [4, 0, 'Owner Password Reset'] };
// Offline hotel (no internet): its licence key is the only thing that keeps Setu running, so the vendor makes it here
const OFFLINE_PLANS = ['1m', '3m', '6m', '1y', 'life'];
function offlinePlan(b){
  if(OFFLINE_PLANS.includes(b.licPlan)){ const [kind, value, label] = KEY_PLANS[b.licPlan]; return { kind, value, label, days: kind === 3 ? 0 : value, lifetime: kind === 3 }; }
  const d = Math.round(+b.licDays || 0);
  if(!(d >= 1 && d <= 3650)) return { error: 'Choose a licence plan (1 month to lifetime) or 1 to 3650 days' };
  return { kind: 1, value: d, label: d + ' Days', days: d, lifetime: false };
}
const licText = (lifetime, until) => lifetime ? 'lifetime' : new Date(until).toISOString();
async function licPriv(env){
  if(env.LICENSE_PRIVATE_KEY) return { pem: env.LICENSE_PRIVATE_KEY, from: 'secret' };
  const v = (await regJson(env, '/conf/get', { k: 'licpriv' })).v;
  return v ? { pem: v, from: 'saved' } : { pem: '', from: '' };
}
// A pasted key file must be the vendor's real one: its public half has to match the key every Setu checks against
async function licPrivMatches(env, pem){
  let jwk;
  try{ jwk = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('pkcs8', pemBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])); }
  catch(e){ return false; }
  const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(-s.length & 3)), c => c.charCodeAt(0));
  const mine = new Uint8Array([4, ...b64u(jwk.x), ...b64u(jwk.y)]);
  return pubKeys(env).some(k => { const pub = Uint8Array.from(atob(k), c => c.charCodeAt(0)); return mine.length === pub.length && mine.every((b, i) => b === pub[i]); });
}

// Vendor's PUBLIC keys (same as LIC_PUBKEYS in hotel_erp.html): current key file first, then the earlier one.
// LICENSE_PUBKEY overrides them (tests).
const LIC_PUBKEYS = ['BLqTi3yiy2JnNcdhuUtUD4psUtpVU9/SjOOwYqkNLwSgA9I3s86nKT8u1rDhLU4CGzIjWnwdERCdri/jAH7Tttc=', 'BIaSZabMX2d0YUMVTeNbvQvwWGvewBdIUMBTDu83hyD84V2ursUn7/DNMjWY5yQcQULZ3zgHMuJCTwZol9WrPg0=', 'BM5bUDY3UM7RlEK5DtWhEq0N3mySWG27xZA3gmkCzNETrSpwrM1GaubNvi0XKGLeBZHPE8HeXlzpFeUBzFS25/M='];
const pubKeys = env => env.LICENSE_PUBKEY ? [env.LICENSE_PUBKEY] : LIC_PUBKEYS;

function b32decode(text, n){
  let bits = '';
  for(const c of text) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const out = new Uint8Array(n);
  for(let i = 0; i < n; i++) out[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return out;
}

// A counter PC proves it is a real, licensed Setu install with its own signed key.
// Returns { until, lifetime } (until = ms) or throws. Kind 4 (password reset) is never a licence.
async function verifyLicense(env, key, installId){
  const text = String(key || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  if(!text.startsWith('SETU') || text.length < 128) throw new Error('license key required');
  const bytes = b32decode(text.slice(4, 128), 77), payload = bytes.slice(0, 13), sig = bytes.slice(13);
  let ok = false;
  for(const k of pubKeys(env)){
    const pub = await crypto.subtle.importKey('raw', Uint8Array.from(atob(k), c => c.charCodeAt(0)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    if(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, payload)){ ok = true; break; }
  }
  if(payload[0] !== 1 || !ok) throw new Error('license key not genuine');
  const clean = String(installId || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const ih = new Uint8Array(await crypto.subtle.digest('SHA-256', enc(clean)));
  if(payload[1] !== 6 && (clean.length < 8 || [0, 1, 2, 3].some(i => ih[i] !== payload[4 + i]))) throw new Error('license key is for another computer');
  const kind = payload[1], value = (payload[2] << 8) | payload[3], issued = LIC_EPOCH + ((payload[11] << 8) | payload[12]) * DAY;
  if(kind === 6 && Date.now() > issued + MASTER_KEY_LIFE * DAY) throw new Error('master key expired');
  const id = text.slice(0, 128), base = { id, kind, value };
  if(kind === 3) return { ...base, until: Date.now() + 3650 * DAY, lifetime: true };
  if(kind === 1) return { ...base, until: issued + (value + 1) * DAY, lifetime: false };
  if(kind === 2) return { ...base, until: issued + DAY + value * 60000, lifetime: false };
  if(kind === 5) return { ...base, until: issued + (value + 1) * DAY, lifetime: false, set: true };   // vendor set the date (may be shorter)
  if(kind === 6) return { ...base, until: Date.now() + (value + 1) * DAY, lifetime: false, starter: true };
  throw new Error('not a license key');
}

// ---------- Setu AI (Gemini) ----------
const AI_DEFAULTS = { model: 'gemini-2.5-flash', limit: 30 };
async function aiConf(env){
  const v = (await regJson(env, '/conf/get', { k: 'gemini' })).v || {};
  return { key: v.key || env.GEMINI_API_KEY || '', model: v.model || AI_DEFAULTS.model, limit: +v.limit || AI_DEFAULTS.limit };
}
// Models tried after the saved one when Google says "model not found"
const AI_MODELS = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'];
// prompt: text, or parts (e.g. a photo + text). opt.json asks Gemini for a JSON answer.
async function gemini(env, c, prompt, system, opt = {}){
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: Array.isArray(prompt) ? prompt : [{ text: prompt }] }],
    generationConfig: { temperature: opt.temp ?? 0.4, maxOutputTokens: opt.max || 900, ...(opt.json ? { responseMimeType: 'application/json' } : {}) } });
  // AI Studio keys use the Gemini API; newer "AQ." keys may instead belong to Vertex AI express mode (key in the URL)
  const routes = [m => [`${env.GEMINI_BASE || 'https://generativelanguage.googleapis.com'}/v1beta/models/${m}:generateContent`, { 'x-goog-api-key': c.key }]];
  if(c.key.startsWith('AQ.')) routes.push(m => [`${env.VERTEX_BASE || 'https://aiplatform.googleapis.com'}/v1/publishers/google/models/${m}:generateContent?key=${encodeURIComponent(c.key)}`, {}]);
  const models = [...new Set([c.model, ...AI_MODELS])];
  let last = null;
  for(const route of routes){
    for(const m of models){
      const [url, hdr] = route(encodeURIComponent(m));
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...hdr }, body });
      const j = await r.json().catch(() => ({}));
      if(r.ok){
        const out = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('').trim();
        if(!out) throw new Error('Gemini gave an empty answer. Please rephrase the question.');
        c.usedModel = m;
        return out;
      }
      last = { status: r.status, msg: (j.error && j.error.message) || ('HTTP ' + r.status), model: m };
      if(r.status === 429) throw new Error('The Gemini free limit is used up for now. Please ask again a little later.');
      if(r.status === 404) continue;                 // this model is not available: try the next one
      if([400, 401, 403].includes(r.status)) break;   // the key does not work here: try the other route
      throw new Error('Gemini: ' + last.msg);
    }
  }
  if(last && last.status === 404) throw new Error(`No Gemini model is available for this key (${models.join(', ')}). Google said: ${last.msg}`);
  if(last && /API key|api_key|credential|unauth/i.test(last.msg)) throw new Error('The Gemini key is wrong or disabled. Enter a valid key in Super Admin → AI. Google said: ' + last.msg);
  throw new Error('Gemini: ' + (last ? last.msg : 'no answer'));
}
const AI_BILL_SYSTEM = 'You read Indian supplier bills / invoices for a restaurant and copy what is printed. Never guess or invent numbers.';
const AI_BILL_PROMPT = `Read this purchase bill photo. Answer only JSON:
{"supplier":"seller name","gstin":"seller GSTIN or empty","invoiceNo":"","date":"YYYY-MM-DD or empty","items":[{"name":"","qty":0,"unit":"kg/ltr/pcs/...","rate":0,"amount":0}],"discount":0,"tax":0,"total":0}
tax = total GST (CGST+SGST+IGST) in rupees. Numbers without commas or ₹. Skip lines that are not goods (totals, tax lines).
If it is not a bill or cannot be read: {"error":"short reason"}`;
// A model that worked after the saved one failed becomes the saved model
async function aiKeepModel(env, c){
  if(!c.usedModel || c.usedModel === c.model) return;
  const v = (await regJson(env, '/conf/get', { k: 'gemini' })).v || {};
  await regCall(env, '/conf/set', { k: 'gemini', v: { ...v, model: c.usedModel } });
  c.model = c.usedModel;
}
// What the AI may see: totals only. No customer names, phone numbers, addresses or staff PINs.
function aiContext(d){
  const st = d.settings || {}, now = Date.now(), from = new Date(now - 42 * DAY + 330 * 60000).toISOString().slice(0, 10), today = istDay();
  const bills = (Array.isArray(d.bills) ? d.bills : []).filter(b => b && !b.cancelled && String(b.date || '') >= from);
  const days = {}, items = {}, hours = {}, chan = {}, modes = {}, wk = {};
  bills.forEach(b => {
    const t = +b.total || 0, day = String(b.date);
    days[day] = (days[day] || 0) + t;
    const wd = new Date(day + 'T12:00:00Z').getUTCDay(), w = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][wd];
    wk[w] = (wk[w] || 0) + t;
    const hr = String(b.time || '').match(/(\d{1,2}):\d{2}\s*(am|pm)?/i);
    if(hr){ let h = +hr[1]; if(hr[2] && /pm/i.test(hr[2]) && h < 12) h += 12; if(hr[2] && /am/i.test(hr[2]) && h === 12) h = 0; hours[h] = (hours[h] || 0) + t; }
    chan[b.channel || 'Dine-In'] = (chan[b.channel || 'Dine-In'] || 0) + t;
    (b.mode === 'Split' && Array.isArray(b.pays) ? b.pays : [{ mode: b.mode || 'Cash', amt: t }]).forEach(p => modes[p.mode] = (modes[p.mode] || 0) + (+p.amt || 0));
    (b.items || []).forEach(i => {
      const k = String(i.name || '').slice(0, 40), x = items[k] || (items[k] = { qty: 0, amt: 0, last7: 0 });
      x.qty += +i.qty || 0; x.amt += (+i.qty || 0) * (+i.price || 0);
      if(day > new Date(now - 7 * DAY + 330 * 60000).toISOString().slice(0, 10)) x.last7 += +i.qty || 0;
    });
  });
  const r0 = n => Math.round(n);
  const top = Object.entries(items).sort((a, b) => b[1].qty - a[1].qty).slice(0, 25).map(([k, v]) => `${k}: ${v.qty} (7 days: ${v.last7}), ₹${r0(v.amt)}`);
  const menu = (Array.isArray(d.menu) ? d.menu : []).slice(0, 120).map(m => `${String(m.name || '').slice(0, 40)} ₹${+m.price || 0} [${String(m.cat || '').slice(0, 20)}]`);
  const stock = (Array.isArray(d.stock) ? d.stock : []).slice(0, 80).map(x => `${String(x.name || '').slice(0, 30)}: ${+x.qty || 0} ${x.unit || ''}${+x.min ? ' (min ' + x.min + ')' : ''}`);
  const tx = (Array.isArray(d.txns) ? d.txns : []).filter(t => t && String(t.date || '') >= from && t.type === 'Expense');
  const exp = {}; tx.forEach(t => exp[t.head || 'Other'] = (exp[t.head || 'Other'] || 0) + (+t.amount || 0));
  return [
    `Restaurant: ${String(st.name || '').slice(0, 60)} · Today: ${today} · GST: ${st.gstScheme || 'regular'} ${+st.gst || 0}%`,
    `Daily sales (last 6 weeks, ₹): ${Object.entries(days).sort().map(([k, v]) => k + '=' + r0(v)).join(', ') || 'no bills'}`,
    `Sales by weekday: ${Object.entries(wk).map(([k, v]) => k + '=' + r0(v)).join(', ')}`,
    `Sales by hour: ${Object.entries(hours).sort((a, b) => a[0] - b[0]).map(([k, v]) => k + ':00=' + r0(v)).join(', ')}`,
    `Channel: ${Object.entries(chan).map(([k, v]) => k + '=' + r0(v)).join(', ')} · Payment: ${Object.entries(modes).map(([k, v]) => k + '=' + r0(v)).join(', ')}`,
    `Best sellers (6 weeks, qty): ${top.join('; ')}`,
    `Menu: ${menu.join('; ')}`,
    stock.length ? `Stock now: ${stock.join('; ')}` : 'Stock: not entered',
    `Expenses (6 weeks): ${Object.entries(exp).map(([k, v]) => k + '=' + r0(v)).join(', ') || 'none'}`
  ].join('\n');
}
const AI_SYSTEM = 'You are "Setu AI", an assistant to the owner of an Indian restaurant / hotel. Always answer in simple English, in short points. ' +
  'Rely only on the figures given (data); never invent what is not in the data, and say clearly when data is missing. Write money in ₹. ' +
  'End with 1-2 lines of direct advice. Never ask for or write customer names or numbers.';

// ---------- Razorpay / Cloudflare APIs ----------
async function razorpay(env, method, path, body){
  if(!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new Error('Online payment is not configured yet');
  const r = await fetch('https://api.razorpay.com/v1' + path, {
    method,
    headers: { 'Authorization': 'Basic ' + btoa(env.RAZORPAY_KEY_ID + ':' + env.RAZORPAY_KEY_SECRET), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error((j.error && j.error.description) || ('Razorpay HTTP ' + r.status));
  return j;
}

// Cloudflare for SaaS (custom hostnames) - needs CF_API_TOKEN + CF_ZONE_ID
async function cfApi(env, method, path, body){
  if(!env.CF_API_TOKEN || !env.CF_ZONE_ID) throw new Error('Set CF_API_TOKEN and CF_ZONE_ID to use custom domains');
  const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}${path}`, {
    method, headers: { 'Authorization': 'Bearer ' + env.CF_API_TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if(!j.success) throw new Error(((j.errors || [])[0] || {}).message || ('Cloudflare HTTP ' + r.status));
  return j.result;
}

function domainInstructions(env, ch){
  const out = [{ type: 'CNAME', name: ch.hostname, value: env.SAAS_CNAME_TARGET || '(set SAAS_CNAME_TARGET)' }];
  const ov = ch.ownership_verification;
  if(ov && ov.name) out.push({ type: (ov.type || 'txt').toUpperCase(), name: ov.name, value: ov.value });
  ((ch.ssl && ch.ssl.validation_records) || []).forEach(v => { if(v.txt_name) out.push({ type: 'TXT', name: v.txt_name, value: v.txt_value }); });
  return out;
}

// =====================================================================
// Registry: hotels, domains, payments, Super Admin audit log
// =====================================================================
export class SetuRegistry extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS hotel (code TEXT PRIMARY KEY, name TEXT, owner TEXT, phone TEXT, email TEXT,
      created INTEGER, paid_until INTEGER, status TEXT, plan TEXT, version INTEGER DEFAULT 0, seen INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS hit (k TEXT PRIMARY KEY, n INTEGER, at INTEGER)`);
    // staff / manager mobile numbers (hashed) → hotel, so the phone app finds the shop from a mobile number
    this.sql.exec(`CREATE TABLE IF NOT EXISTS phone_ix (h TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (h, code))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS domain (host TEXT PRIMARY KEY, code TEXT NOT NULL, kind TEXT, status TEXT, cf_id TEXT, info TEXT, created INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pay (id TEXT PRIMARY KEY, code TEXT, plan TEXT, amount INTEGER, at INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, action TEXT, code TEXT, detail TEXT)`);
    // Older registries: add columns introduced later
    const cols = this.sql.exec('PRAGMA table_info(hotel)').toArray().map(c => c.name);
    if(!cols.includes('tier')) this.sql.exec('ALTER TABLE hotel ADD COLUMN tier TEXT');
    if(!cols.includes('btype')) this.sql.exec('ALTER TABLE hotel ADD COLUMN btype TEXT');
    if(!cols.includes('iid')) this.sql.exec('ALTER TABLE hotel ADD COLUMN iid TEXT');
    // Library-ERP style Super Admin: licence on the counter, message / lock shown in the app
    if(!cols.includes('lic')) this.sql.exec('ALTER TABLE hotel ADD COLUMN lic TEXT');
    if(!cols.includes('notice')) this.sql.exec('ALTER TABLE hotel ADD COLUMN notice TEXT');
    // Counter storage for Super Admin: 'json', 'moving' (asked to move to SQLite) or 'sqlite'
    if(!cols.includes('store')) this.sql.exec('ALTER TABLE hotel ADD COLUMN store TEXT');
    if(!cols.includes('lockv')) this.sql.exec('ALTER TABLE hotel ADD COLUMN lockv INTEGER DEFAULT 0');
    if(!cols.includes('appv')) this.sql.exec('ALTER TABLE hotel ADD COLUMN appv TEXT');
    // Usage for Super Admin: bills per day (last 8 days, JSON), all bills, date of the last bill
    if(!cols.includes('bdays')) this.sql.exec('ALTER TABLE hotel ADD COLUMN bdays TEXT');
    if(!cols.includes('ball')) this.sql.exec('ALTER TABLE hotel ADD COLUMN ball INTEGER DEFAULT 0');
    if(!cols.includes('lastbill')) this.sql.exec('ALTER TABLE hotel ADD COLUMN lastbill TEXT');
    // Error Log from the hotels: errors in the last 24 hours and the newest one (JSON)
    if(!cols.includes('errs')) this.sql.exec('ALTER TABLE hotel ADD COLUMN errs INTEGER DEFAULT 0');
    if(!cols.includes('lasterr')) this.sql.exec('ALTER TABLE hotel ADD COLUMN lasterr TEXT');
    // Backups for the Super Admin Backup table: newest backup day, how many, their size, live data size (bytes)
    if(!cols.includes('lastbk')) this.sql.exec('ALTER TABLE hotel ADD COLUMN lastbk TEXT');
    if(!cols.includes('bkn')) this.sql.exec('ALTER TABLE hotel ADD COLUMN bkn INTEGER DEFAULT 0');
    if(!cols.includes('bksize')) this.sql.exec('ALTER TABLE hotel ADD COLUMN bksize INTEGER DEFAULT 0');
    if(!cols.includes('dsize')) this.sql.exec('ALTER TABLE hotel ADD COLUMN dsize INTEGER DEFAULT 0');
    // Offline hotel (no internet at the hotel): the 30-day cloud grace does not apply, the licence key decides
    if(!cols.includes('offmode')) this.sql.exec('ALTER TABLE hotel ADD COLUMN offmode INTEGER DEFAULT 0');
    if(!cols.includes('wa_credits')) this.sql.exec('ALTER TABLE hotel ADD COLUMN wa_credits INTEGER DEFAULT 0');
    if(!cols.includes('wa_sent')) this.sql.exec('ALTER TABLE hotel ADD COLUMN wa_sent INTEGER DEFAULT 0');
    // Help & Support tickets from the hotels, and Install IDs the vendor blocked
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, code TEXT NOT NULL, subject TEXT, status TEXT, msgs TEXT,
      created INTEGER, updated INTEGER, unread_admin INTEGER DEFAULT 0, unread_hotel INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS blocked (iid TEXT PRIMARY KEY, code TEXT, name TEXT, at INTEGER)`);
    // Vendor settings set from Super Admin (e.g. the Gemini key: kept here, never sent to any app)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conf (k TEXT PRIMARY KEY, v TEXT)`);
  }

  async fetch(request){
    const path = new URL(request.url).pathname;
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    const one = (q, ...a) => this.sql.exec(q, ...a).toArray()[0];

    if(path === '/adminguard'){
      const now = Date.now(), kIp = 'admin:' + (body.ip || 'unknown'), kAll = 'admin:*';
      const get = (k, win) => { const h = one('SELECT n, at FROM hit WHERE k = ?', k); return h && now - h.at < win ? h : { n: 0, at: now }; };
      const ipHit = get(kIp, ADMIN_IP_WINDOW), allHit = get(kAll, ADMIN_ALL_WINDOW);
      if(body.fail){
        [[kIp, ipHit], [kAll, allHit]].forEach(([k, h]) => this.sql.exec('INSERT OR REPLACE INTO hit (k, n, at) VALUES (?, ?, ?)', k, h.n + 1, h.at));
        return json(200, { ok: true });
      }
      if(body.ok){ this.sql.exec('DELETE FROM hit WHERE k = ?', kIp); return json(200, { ok: true }); }
      if(body.reset){ this.sql.exec(`DELETE FROM hit WHERE k LIKE 'admin:%'`); return json(200, { ok: true }); }
      const until = ipHit.n >= ADMIN_IP_LIMIT ? ipHit.at + ADMIN_IP_WINDOW : allHit.n >= ADMIN_ALL_LIMIT ? allHit.at + ADMIN_ALL_WINDOW : 0;
      return json(200, { locked: !!until, minutes: until ? Math.ceil((until - now) / 60000) : 0 });
    }

    if(path === '/hotel/get'){
      const code = String(body.code || '').toUpperCase().trim();
      const h = one('SELECT * FROM hotel WHERE code = ?', code);
      return json(200, { hotel: h || null });
    }

    if(path === '/reserve'){
      const now = Date.now();
      if(!body.admin){
        // Sign-up spam guard per IP
        const k = 'signup:' + body.ip;
        const hit = one('SELECT n, at FROM hit WHERE k = ?', k);
        const n = hit && now - hit.at < 3600000 ? hit.n : 0;
        if(n >= SIGNUP_LIMIT) return json(429, { error: 'too many signups' });
        this.sql.exec('INSERT OR REPLACE INTO hit (k, n, at) VALUES (?, ?, ?)', k, n + 1, hit && n ? hit.at : now);
      }
      if(body.customCode){
        const code = String(body.customCode).toUpperCase().trim();
        if(one('SELECT 1 AS x FROM hotel WHERE code = ?', code)) return json(409, { error: 'Hotel ID already exists' });
        this.sql.exec(`INSERT INTO hotel (code, name, owner, phone, email, created, paid_until, status, plan, tier, btype, iid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          code, body.name, body.owner, body.phone, body.email, now, body.paidUntil, body.status || 'pending', body.plan || 'pending', body.tier || 'premium', body.btype || 'restaurant', body.iid || '');
        return json(200, { code });
      }
      const stem = (String(body.name || '').toUpperCase().replace(/[^A-Z]/g, '') + 'SETU').slice(0, 5);
      for(let i = 0; i < 40; i++){
        const digits = i < 20 ? 3 : 5;
        const code = stem + String(crypto.getRandomValues(new Uint32Array(1))[0] % 10 ** digits).padStart(digits, '0');
        if(one('SELECT 1 AS x FROM hotel WHERE code = ?', code)) continue;
        this.sql.exec(`INSERT INTO hotel (code, name, owner, phone, email, created, paid_until, status, plan, tier, btype, iid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          code, body.name, body.owner, body.phone, body.email, now, body.paidUntil, body.status || 'trial', body.plan || 'trial', body.tier || '', body.btype || '', body.iid || '');
        return json(200, { code });
      }
      return json(500, { error: 'code not free' });
    }
    if(path === '/byphone'){
      // Mobile number sign-in: every hotel registered on this number (one owner can have several)
      const phone = asPhone(body.phone);
      const rows = phone ? this.sql.exec(`SELECT code, name, status FROM hotel WHERE phone = ? AND status <> 'deleted' ORDER BY created`, phone).toArray() : [];
      return json(200, { hotels: rows.map(r => ({ code: r.code, name: r.name || r.code, status: r.status })) });
    }
    if(path === '/phoneix/set'){
      // the shop PC's current staff numbers (hashes only); replaces the hotel's old list
      const code = String(body.code || '').toUpperCase();
      const hs = (Array.isArray(body.hs) ? body.hs : []).filter(h => /^[0-9a-f]{64}$/.test(h)).slice(0, 100);
      if(!code) return json(400, { error: 'code' });
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM phone_ix WHERE code = ?', code);
        for(const h of hs) this.sql.exec('INSERT OR IGNORE INTO phone_ix (h, code) VALUES (?, ?)', h, code);
      });
      return json(200, { ok: true, n: hs.length });
    }
    if(path === '/app/find'){
      // Phone app sign-in by mobile number: the hotels of this owner number or where it is a staff number.
      // Limited per IP so numbers cannot be checked in bulk.
      const now = Date.now(), k = 'appfind:' + String(body.ip || 'unknown');
      const hit = one('SELECT n, at FROM hit WHERE k = ?', k);
      const n = hit && now - hit.at < 3600000 ? hit.n : 0;
      if(n >= 20) return json(429, { error: 'Too many tries. Please try again in an hour.' });
      this.sql.exec('INSERT OR REPLACE INTO hit (k, n, at) VALUES (?, ?, ?)', k, n + 1, hit && n ? hit.at : now);
      const phone = asPhone(body.phone);
      if(!phone) return json(400, { error: 'Enter a 10-digit mobile number' });
      const h = await sha256('phone-ix|' + phone);
      const rows = this.sql.exec(`SELECT code, name, status FROM hotel WHERE status NOT IN ('deleted', 'blocked') AND (phone = ? OR code IN (SELECT code FROM phone_ix WHERE h = ?)) ORDER BY created LIMIT 10`, phone, h).toArray();
      return json(200, { hotels: rows.map(r => ({ code: r.code, name: r.name || r.code })) });
    }
    if(path === '/byiid'){
      const h = body.iid ? one('SELECT code FROM hotel WHERE iid = ? ORDER BY created DESC LIMIT 1', body.iid) : null;
      return json(200, { code: h ? h.code : '' });
    }
    if(path === '/claimiid'){
      // An Install ID belongs to one hotel: the one that just restored onto that PC
      this.sql.exec(`UPDATE hotel SET iid = '' WHERE iid = ? AND code <> ?`, body.iid, body.code);
      this.sql.exec('UPDATE hotel SET iid = ? WHERE code = ?', body.iid, body.code);
      return json(200, { ok: true });
    }
    // ----- Help & Support tickets (by: 'hotel' or 'admin') -----
    if(path === '/ticket/list'){
      const rows = body.code
        ? this.sql.exec('SELECT * FROM ticket WHERE code = ? ORDER BY updated DESC LIMIT 100', body.code).toArray()
        : this.sql.exec('SELECT t.*, h.name AS hotel_name FROM ticket t LEFT JOIN hotel h ON h.code = t.code ORDER BY t.updated DESC LIMIT 300').toArray();
      if(body.read === 'admin') this.sql.exec(body.code ? 'UPDATE ticket SET unread_admin = 0 WHERE code = ?' : 'UPDATE ticket SET unread_admin = 0', ...(body.code ? [body.code] : []));
      if(body.read === 'hotel' && body.code) this.sql.exec('UPDATE ticket SET unread_hotel = 0 WHERE code = ?', body.code);
      rows.forEach(t => { try{ t.msgs = JSON.parse(t.msgs || '[]'); }catch(e){ t.msgs = []; } });
      return json(200, { tickets: rows });
    }
    if(path === '/ticket/put'){
      const now = Date.now(), by = body.by === 'admin' ? 'admin' : 'hotel', text = str(body.text, 2000);
      let t = body.id ? one('SELECT * FROM ticket WHERE id = ?', body.id) : null;
      if(body.id && (!t || (by === 'hotel' && t.code !== body.code))) return json(404, { error: 'ticket not found' });
      if(!t){
        if(by !== 'hotel' || !text) return json(400, { error: 'Please write your problem' });
        const open = one(`SELECT COUNT(*) AS n FROM ticket WHERE code = ? AND status = 'open'`, body.code).n;
        if(open >= 20) return json(429, { error: 'Too many open tickets' });
        t = { id: 'T' + now.toString(36).toUpperCase() + randomHex(2).toUpperCase(), code: body.code, subject: str(body.subject, 100) || text.slice(0, 60), status: 'open', msgs: '[]', created: now };
      }
      const msgs = JSON.parse(t.msgs || '[]');
      if(text) msgs.push({ by, text, at: now });
      const status = ['open', 'resolved'].includes(body.status) ? body.status : (text && by === 'hotel' ? 'open' : t.status);
      this.sql.exec(`INSERT OR REPLACE INTO ticket (id, code, subject, status, msgs, created, updated, unread_admin, unread_hotel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        t.id, t.code, t.subject, status, JSON.stringify(msgs.slice(-100)), t.created, now,
        by === 'hotel' && text ? 1 : (by === 'admin' ? 0 : t.unread_admin || 0), by === 'admin' && text ? 1 : (by === 'hotel' ? 0 : t.unread_hotel || 0));
      return json(200, { id: t.id, status });
    }
    // ----- delete a hotel, block its computer -----
    if(path === '/hotel/remove'){
      const h = one('SELECT * FROM hotel WHERE code = ?', body.code);
      if(body.block && h && h.iid) this.sql.exec('INSERT OR REPLACE INTO blocked (iid, code, name, at) VALUES (?, ?, ?, ?)', h.iid, h.code, h.name || '', Date.now());
      ['hotel', 'domain', 'ticket'].forEach(t => this.sql.exec(`DELETE FROM ${t} WHERE code = ?`, body.code));
      return json(200, { ok: true, iid: h ? h.iid : '' });
    }
    // One request = one result (Super Admin "Create Hotel" pressed many times, or a network retry). Runs inside the
    // registry Durable Object with no await, so two requests with the same key can never both get "fresh".
    if(path === '/idem/claim'){
      const k = 'idem:' + String(body.k || '').slice(0, 80), r = one('SELECT v FROM conf WHERE k = ?', k), now = Date.now();
      const v = r ? JSON.parse(r.v) : null;
      if(v && now - (v.at || 0) < DAY) return json(200, v.done ? { done: true, result: v.result } : { busy: true });
      this.sql.exec('INSERT OR REPLACE INTO conf (k, v) VALUES (?, ?)', k, JSON.stringify({ at: now }));
      return json(200, { fresh: true });
    }
    if(path === '/idem/done'){
      const k = 'idem:' + String(body.k || '').slice(0, 80);
      if(body.result === null) this.sql.exec('DELETE FROM conf WHERE k = ?', k);       // failed: the same key may try again
      else this.sql.exec('INSERT OR REPLACE INTO conf (k, v) VALUES (?, ?)', k, JSON.stringify({ at: Date.now(), done: true, result: body.result }));
      return json(200, { ok: true });
    }
    if(path === '/conf/get'){
      const r = one('SELECT v FROM conf WHERE k = ?', body.k);
      return json(200, { v: r ? JSON.parse(r.v) : null });
    }
    if(path === '/conf/set'){
      this.sql.exec('INSERT OR REPLACE INTO conf (k, v) VALUES (?, ?)', body.k, JSON.stringify(body.v));
      return json(200, { ok: true });
    }
    // Setu AI usage: one counter per hotel per IST day; 'take' only counts when under the limit
    if(path === '/ai/use'){
      const day = istDay(), k = 'ai:' + day + ':' + body.code;
      const h = one('SELECT n FROM hit WHERE k = ?', k), n = h ? h.n : 0;
      if(body.take){
        if(n >= body.limit) return json(200, { ok: false, n });
        this.sql.exec('INSERT OR REPLACE INTO hit (k, n, at) VALUES (?, ?, ?)', k, n + 1, Date.now());
        return json(200, { ok: true, n: n + 1 });
      }
      const all = this.sql.exec(`SELECT k, n FROM hit WHERE k LIKE ?`, 'ai:' + day + ':%').toArray();
      return json(200, { n, hotels: all.length, total: all.reduce((a, r) => a + r.n, 0) });
    }
    if(path === '/blocked/check') return json(200, { blocked: !!(body.iid && one('SELECT 1 AS x FROM blocked WHERE iid = ?', body.iid)) });
    if(path === '/blocked/list') return json(200, { blocked: this.sql.exec('SELECT * FROM blocked ORDER BY at DESC').toArray() });
    if(path === '/blocked/remove'){ this.sql.exec('DELETE FROM blocked WHERE iid = ?', body.iid); return json(200, { ok: true }); }
    if(path === '/release'){
      this.sql.exec('DELETE FROM hotel WHERE code = ?', body.code);
      return json(200, { ok: true });
    }
    if(path === '/update'){
      const cols = ['name', 'owner', 'phone', 'email', 'paid_until', 'status', 'plan', 'version', 'seen', 'tier', 'btype', 'iid', 'lic', 'notice', 'lockv', 'appv', 'bdays', 'ball', 'lastbill', 'errs', 'lasterr', 'lastbk', 'bkn', 'bksize', 'dsize', 'offmode', 'wa_credits', 'wa_sent', 'store'].filter(c => c in body);
      if(cols.length) this.sql.exec(`UPDATE hotel SET ${cols.map(c => c + ' = ?').join(', ')} WHERE code = ?`, ...cols.map(c => body[c]), body.code);
      return json(200, { ok: true });
    }
    if(path === '/list'){
      const hotels = this.sql.exec('SELECT * FROM hotel ORDER BY created DESC').toArray();
      const doms = this.sql.exec('SELECT host, code, kind, status FROM domain').toArray();
      const unread = {};
      this.sql.exec('SELECT code, SUM(unread_admin) AS n FROM ticket GROUP BY code').toArray().forEach(r => unread[r.code] = r.n || 0);
      hotels.forEach(h => { h.domains = doms.filter(d => d.code === h.code); h.tickets = unread[h.code] || 0; });
      return json(200, { hotels, ticketsUnread: Object.values(unread).reduce((a, n) => a + n, 0) });
    }
    if(path === '/stats'){
      const since = Date.now() - 30 * DAY;
      return json(200, {
        paid30: one('SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n FROM pay WHERE at > ? AND amount > 0', since),
        recent: this.sql.exec('SELECT p.*, h.name FROM pay p LEFT JOIN hotel h ON h.code = p.code ORDER BY p.at DESC LIMIT 15').toArray()
      });
    }
    if(path === '/payment'){
      this.sql.exec('INSERT OR IGNORE INTO pay (id, code, plan, amount, at) VALUES (?, ?, ?, ?, ?)', body.id, body.code, body.plan, body.amount || 0, Date.now());
      return json(200, { ok: true });
    }
    if(path === '/audit/add'){
      this.sql.exec('INSERT INTO audit (at, actor, action, code, detail) VALUES (?, ?, ?, ?, ?)', Date.now(), body.actor || 'admin', body.action, body.code || '', str(body.detail, 500));
      return json(200, { ok: true });
    }
    if(path === '/audit/list'){
      const rows = body.code
        ? this.sql.exec('SELECT * FROM audit WHERE code = ? ORDER BY id DESC LIMIT 200', body.code).toArray()
        : this.sql.exec('SELECT * FROM audit ORDER BY id DESC LIMIT 300').toArray();
      return json(200, { rows });
    }
    // ----- domains -----
    if(path === '/domain/resolve'){
      const d = one(`SELECT code FROM domain WHERE host = ? AND status = 'active'`, body.host);
      return json(200, { code: d ? d.code : '' });
    }
    if(path === '/domain/get'){
      return json(200, { domain: one('SELECT * FROM domain WHERE host = ?', body.host) || null });
    }
    if(path === '/domain/list'){
      return json(200, { domains: this.sql.exec('SELECT * FROM domain WHERE code = ? ORDER BY created', body.code).toArray() });
    }
    if(path === '/domain/put'){
      const old = one('SELECT code FROM domain WHERE host = ?', body.host);
      if(old && old.code !== body.code) return json(409, { error: 'This domain is already linked to another hotel' });
      this.sql.exec('INSERT OR REPLACE INTO domain (host, code, kind, status, cf_id, info, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
        body.host, body.code, body.kind, body.status, body.cf_id || '', JSON.stringify(body.info || {}), body.created || Date.now());
      return json(200, { ok: true });
    }
    if(path === '/domain/remove'){
      this.sql.exec('DELETE FROM domain WHERE host = ?', body.host);
      return json(200, { ok: true });
    }
    return json(404, { error: 'not found' });
  }
}

const registry = env => (env && env.REGISTRY) ? env.REGISTRY.get(env.REGISTRY.idFromName('registry')) : null;
const regCall = (env, path, body) => {
  const reg = registry(env);
  if(!reg) return Promise.resolve({ ok: true, json: async () => ({}) });
  return reg.fetch('https://registry' + path, { method: 'POST', body: JSON.stringify(body || {}) });
};
const regJson = async (env, path, body) => (await regCall(env, path, body)).json();
const hotelStub = (env, code) => env.HOTEL.get(env.HOTEL.idFromName('hotel:' + code));

// =====================================================================
// One hotel: database, logins, subscription, configuration
// =====================================================================
export class SetuHotel extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS chunk (slot TEXT NOT NULL, i INTEGER NOT NULL, s TEXT NOT NULL, PRIMARY KEY (slot, i))`);
    // Smart Food Visuals: the restaurant's own dish photos, apart from the data (named by their hash)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, ct TEXT NOT NULL, full BLOB NOT NULL, thumb BLOB NOT NULL, at INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS payment (id TEXT PRIMARY KEY, plan TEXT, days INTEGER, amount INTEGER, at INTEGER, lic TEXT)`);
    // QR self-ordering: guests' orders and calls wait here; staff accept them into the hotel's data (never written from here)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS guestorder (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, items TEXT NOT NULL, note TEXT, name TEXT,
      status TEXT NOT NULL, at INTEGER, by TEXT, decided INTEGER, kot TEXT, reason TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS guestcall (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, kind TEXT, at INTEGER, done INTEGER DEFAULT 0, by TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS relay_inbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, token TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`);
    // HoReCa One: bills the owner made in the phone app while the shop PC was off (the PC adds them when it is back)
    // HoReCa One full backups: the shop PC's whole database (gzip), in 1 MB parts; the newest 3 are kept
    this.sql.exec(`CREATE TABLE IF NOT EXISTS full_bk (id TEXT PRIMARY KEY, at INTEGER NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL,
      parts INTEGER NOT NULL, meta TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS full_part (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, n))`);
    // "tree" check of big copies: the SHA-256 of each part and of the list of part hashes (no whole copy in memory)
    { const fb = this.sql.exec('PRAGMA table_info(full_bk)').toArray().map(r => r.name), fp = this.sql.exec('PRAGMA table_info(full_part)').toArray().map(r => r.name);
      if(!fb.includes('tree')) this.sql.exec('ALTER TABLE full_bk ADD COLUMN tree TEXT');
      if(!fp.includes('psha')) this.sql.exec('ALTER TABLE full_part ADD COLUMN psha TEXT'); }
    // HoReCa One online booking requests (guest → cloud → hotel PC, which books the rooms and answers)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS book_req (id TEXT PRIMARY KEY, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      result TEXT, at INTEGER NOT NULL, done_at INTEGER)`);
    // HoReCa One online check-in (guest → cloud → hotel PC): kept only until the PC collects it, keyed by the link token's hash
    // HoReCa One feedback after a bill: the rating waits only until the hotel PC collects it
    this.sql.exec(`CREATE TABLE IF NOT EXISTS fb_req (h TEXT PRIMARY KEY, info TEXT NOT NULL, stars INTEGER NOT NULL DEFAULT 0, comment TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL, exp INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ci_req (h TEXT PRIMARY KEY, info TEXT NOT NULL, data TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL, exp INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS app_bill (id TEXT PRIMARY KEY, no TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL, at INTEGER NOT NULL, done_at INTEGER, error TEXT)`);
    // Provider-verified inbound staging: not included in client-side database merges or backups.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS agg_inbox (provider TEXT NOT NULL, order_id TEXT NOT NULL,
      outlet_id TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL, received INTEGER NOT NULL,
      imported INTEGER DEFAULT 0, PRIMARY KEY(provider, order_id))`);
    // Outside hotel sync JSON: backup restores cannot cause a second WhatsApp receipt.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receipt_send (id TEXT PRIMARY KEY, phone TEXT, status TEXT, provider_id TEXT, error TEXT, at INTEGER)`);
    // WhatsApp messages from the website, sent by the Main Counter PC's linked WhatsApp (BUG-0040 option a)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS wa_relay (id TEXT PRIMARY KEY, phone TEXT NOT NULL, text TEXT NOT NULL, bill_id TEXT,
      status TEXT NOT NULL, created INTEGER NOT NULL, claimed INTEGER DEFAULT 0, done INTEGER DEFAULT 0, provider_id TEXT, error TEXT)`);
    { const rc = this.sql.exec('PRAGMA table_info(wa_relay)').toArray().map(r => r.name);
      if(!rc.includes('pdf')) this.sql.exec('ALTER TABLE wa_relay ADD COLUMN pdf TEXT');
      if(!rc.includes('file_name')) this.sql.exec('ALTER TABLE wa_relay ADD COLUMN file_name TEXT'); }
    // --- Phase 3.1: Secure Cloud Incremental Ingestion Relational Schema ---
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_inbox (
      op_id TEXT PRIMARY KEY,
      hotel_id TEXT NOT NULL,
      device_id TEXT,
      doc_version INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      event_type TEXT,
      checksum TEXT NOT NULL,
      actor TEXT,
      received_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_inbox_hotel_ver ON sync_inbox (hotel_id, doc_version)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_inbox_recv ON sync_inbox (received_at)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_bills (
      id TEXT PRIMARY KEY,
      no INTEGER,
      kot INTEGER,
      table_name TEXT,
      channel TEXT,
      mode TEXT,
      total REAL,
      tax REAL,
      sub REAL,
      disc REAL,
      cancelled INTEGER DEFAULT 0,
      cancelled_by TEXT,
      date TEXT,
      time TEXT,
      idem_key TEXT,
      doc_version INTEGER,
      updated_at INTEGER,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_bills_date ON sync_bills (date)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_bills_idem ON sync_bills (idem_key)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_bill_items (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL,
      mid TEXT,
      name TEXT,
      price REAL,
      qty REAL,
      amount REAL,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_bill_items_bid ON sync_bill_items (bill_id)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_bill_payments (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL,
      mode TEXT,
      amount REAL,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_bill_pays_bid ON sync_bill_payments (bill_id)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_stock_items (
      id TEXT PRIMARY KEY,
      name TEXT,
      qty REAL,
      unit TEXT,
      cost REAL,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER,
      raw_json TEXT
    )`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_stock_movements (
      id TEXT PRIMARY KEY,
      sid TEXT,
      name TEXT,
      date TEXT,
      time TEXT,
      type TEXT,
      qty REAL,
      cost REAL,
      balance_after REAL,
      ref_id TEXT,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_stock_mov_sid ON sync_stock_movements (sid, date)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_purchases (
      id TEXT PRIMARY KEY,
      party TEXT,
      date TEXT,
      status TEXT,
      total REAL,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_purchases_date ON sync_purchases (date)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER
    )`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_vouchers (
      id TEXT PRIMARY KEY,
      type TEXT,
      amount REAL,
      party TEXT,
      mode TEXT,
      date TEXT,
      time TEXT,
      category TEXT,
      note TEXT,
      cancelled INTEGER DEFAULT 0,
      cancelled_by TEXT,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_vouchers_date ON sync_vouchers (date)`);

    // Phase 3.5e: credit notes (sales returns / price reductions after billing). Immutable once posted; amounts in
    // integer paise; the original bill is referenced by id, never rewritten. CREATE IF NOT EXISTS: safe for every tenant.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_credit_notes (
      id TEXT PRIMARY KEY,
      no INTEGER,
      date TEXT NOT NULL,
      time TEXT,
      bill_id TEXT NOT NULL,
      bill_no INTEGER,
      bill_date TEXT,
      gstin TEXT,
      channel TEXT,
      rate REAL,
      incl INTEGER DEFAULT 0,
      taxable_p INTEGER NOT NULL,
      tax_p INTEGER NOT NULL,
      total_p INTEGER NOT NULL,
      refund TEXT NOT NULL,
      reason TEXT,
      issued_by TEXT,
      bill_known INTEGER DEFAULT 0,
      doc_version INTEGER DEFAULT 0,
      updated_at INTEGER,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_credit_notes_date ON sync_credit_notes (date)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_credit_notes_bill ON sync_credit_notes (bill_id)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_kots (
      id TEXT PRIMARY KEY,
      table_name TEXT,
      time TEXT,
      status TEXT,
      doc_version INTEGER,
      updated_at INTEGER,
      raw_json TEXT
    )`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_table_orders (
      table_name TEXT PRIMARY KEY,
      guest_name TEXT,
      guest_phone TEXT,
      pax INTEGER,
      status TEXT,
      doc_version INTEGER,
      updated_at INTEGER,
      raw_json TEXT
    )`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version INTEGER NOT NULL,
      k TEXT NOT NULL,
      rid TEXT,
      op TEXT,
      at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_change_log_ver ON sync_change_log (version)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_checkpoints (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_conflicts (
      id TEXT PRIMARY KEY,
      op_id TEXT NOT NULL,
      entity_key TEXT,
      record_id TEXT,
      reason TEXT NOT NULL,
      resolved INTEGER DEFAULT 0,
      resolved_at INTEGER,
      at INTEGER NOT NULL,
      raw_json TEXT
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_conflicts_op ON sync_conflicts (op_id)`);

    this.sql.exec(`CREATE TABLE IF NOT EXISTS sync_inbound_events (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      entity_id TEXT,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      acked INTEGER DEFAULT 0,
      acked_at INTEGER
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_inbound_seq ON sync_inbound_events (seq)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sync_inbound_unacked ON sync_inbound_events (acked, seq)`);

    // Safe idempotent migrations for existing databases
    try { this.sql.exec('ALTER TABLE sync_stock_items ADD COLUMN doc_version INTEGER DEFAULT 0'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_stock_movements ADD COLUMN doc_version INTEGER DEFAULT 0'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_vouchers ADD COLUMN cancelled INTEGER DEFAULT 0'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_vouchers ADD COLUMN cancelled_by TEXT'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_vouchers ADD COLUMN doc_version INTEGER DEFAULT 0'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_conflicts ADD COLUMN resolved INTEGER DEFAULT 0'); } catch(e){}
    try { this.sql.exec('ALTER TABLE sync_conflicts ADD COLUMN resolved_at INTEGER'); } catch(e){}
    try { this.sql.exec('CREATE INDEX IF NOT EXISTS idx_sync_inbound_seq ON sync_inbound_events (seq)'); } catch(e){}
    try { this.sql.exec('CREATE INDEX IF NOT EXISTS idx_sync_inbound_unacked ON sync_inbound_events (acked, seq)'); } catch(e){}
    this.meta = this.kvGet('meta') || { version: 0, savedAt: 0, day: '' };
    this.account = this.kvGet('account');
    if(this.account && !this.account.config) this.account.config = newConfig('restaurant', 'premium');
    this.raw = null;   // JSON text of the data object, loaded on first use
  }

  kvGet(k){
    const row = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
    return row ? JSON.parse(row.v) : null;
  }
  kvSet(k, v){ this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(v)); }
  kvDel(k){ this.sql.exec('DELETE FROM kv WHERE k = ?', k); }

  emitInboundEvent(eventType, entityId, payloadObj){
    const row = this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_inbound_events').toArray()[0];
    const nextSeq = (row && row.max_seq ? Number(row.max_seq) : 0) + 1;
    const cleanEntity = entityId ? String(entityId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : '';
    const id = 'evt_' + nextSeq + (cleanEntity ? '_' + cleanEntity : '_' + randomHex(6));
    const now = Date.now();
    const payloadStr = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    this.sql.exec(
      'INSERT INTO sync_inbound_events (id, seq, event_type, entity_id, payload, created_at, acked, acked_at) VALUES (?, ?, ?, ?, ?, ?, 0, NULL)',
      id, nextSeq, String(eventType), entityId ? String(entityId) : null, payloadStr, now
    );
    return {
      id,
      seq: nextSeq,
      event_type: eventType,
      entity_id: entityId,
      payload: typeof payloadObj === 'string' ? JSON.parse(payloadObj) : payloadObj,
      created_at: now,
      acked: 0
    };
  }

  saveAccount(){
    this.kvSet('account', this.account);
    const a = this.account;
    // Best effort: the registry copy is only for the Super Admin list
    this.ctx.waitUntil(regCall(this.env, '/update', { code: a.code, name: a.name, owner: a.owner, phone: a.phone, email: a.email,
      paid_until: a.paidUntil, status: a.status, plan: a.plan, version: this.meta.version, tier: a.config.tier, btype: a.config.businessType,
      notice: a.notice ? a.notice.t : '', lockv: a.lock ? a.lock.lv : 0, offmode: a.offline ? 1 : 0,
      store: a.sqliteCounter ? 'sqlite' : a.moveStorage ? 'moving' : 'json' }).catch(() => {}));
  }

  readSlot(slot){
    const rows = this.sql.exec('SELECT s FROM chunk WHERE slot = ? ORDER BY i', slot).toArray();
    return rows.length ? rows.map(r => r.s).join('') : 'null';
  }
  writeSlot(slot, text){
    this.sql.exec('DELETE FROM chunk WHERE slot = ?', slot);
    chunks(text).forEach((s, i) => this.sql.exec('INSERT INTO chunk (slot, i, s) VALUES (?, ?, ?)', slot, i, s));
  }

  // End-of-day backups: 'bz:<day>' compressed, 'bk:<day>' plain (written in commit, compressed right after)
  backupDays(){
    return [...new Set(this.sql.exec(`SELECT DISTINCT slot FROM chunk WHERE slot LIKE 'bk:%' OR slot LIKE 'bz:%'`).toArray().map(r => r.slot.slice(3)))].sort().reverse();
  }
  async readBackup(day){
    const z = this.readSlot('bz:' + day);
    return z !== 'null' ? gunzipB64(z) : this.readSlot('bk:' + day);
  }
  async packBackups(){
    if(this.packing) return;
    this.packing = true;
    try{
      for(const day of this.backupDays()){
        const plain = this.readSlot('bk:' + day);
        if(plain === 'null') continue;
        const z = await gzipB64(plain);
        // The plain copy goes only after the compressed one reads back the same
        if(await gunzipB64(z) !== plain) continue;
        this.ctx.storage.transactionSync(() => {
          this.writeSlot('bz:' + day, z);
          this.sql.exec('DELETE FROM chunk WHERE slot = ?', 'bk:' + day);
        });
      }
    }finally{ this.packing = false; }
    const days = this.backupDays();
    const size = this.sql.exec(`SELECT COALESCE(SUM(length(s)), 0) AS n FROM chunk WHERE slot LIKE 'bz:%' OR slot LIKE 'bk:%'`).toArray()[0].n;
    await regCall(this.env, '/update', { code: this.account.code, lastbk: days[0] || '', bkn: days.length, bksize: size,
      dsize: this.data().length }).catch(() => {});
  }

  data(){
    if(this.raw === null) this.raw = this.meta.version ? this.readSlot('cur') : 'null';
    return this.raw;
  }

  dbText(extra = ''){
    return `{${extra}"version": ${this.meta.version}, "savedAt": ${this.meta.savedAt}, "data": ${this.data()}}`;
  }

  // What a device may read: no credential hashes, no plain PINs (cached per version)
  dbPublic(extra = ''){
    if(!this.pubCache || this.pubCache.v !== this.meta.version || this.pubCache.raw !== this.raw){
      let pub = 'null';
      try{ pub = JSON.stringify(SEC.publicView(JSON.parse(this.data()))); }catch(e){}
      this.pubCache = { v: this.meta.version, raw: this.raw, pub };
    }
    return `{${extra}"version": ${this.meta.version}, "savedAt": ${this.meta.savedAt}, "data": ${this.pubCache.pub}}`;
  }

  // Counter PC sync: the full data incl. hashes, but only for a counter that understands them
  dbFor(role, request, extra = ''){
    if(role !== 'sync') return this.account && this.account.sqliteCounter ? this.withCounterBills(this.dbPublic(extra)) : this.dbPublic(extra);
    if(this.noBills(role, request)){
      // SQLite counter (Phase 3): its bills travel as ops into the sync tables; the document it merges is everything else.
      // Bills made on the website (emergency billing) go to the counter as webBills; it settles them once (idemKey).
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      const from = istDay(Date.now() - 30 * DAY);
      const web = (Array.isArray(d.bills) ? d.bills : []).filter(b => b && b.web && String(b.date || '') >= from);
      delete d.bills;
      return `{${extra}"version": ${this.meta.version}, "savedAt": ${this.meta.savedAt}, "noBills": true, "webBills": ${JSON.stringify(web)}, "data": ${JSON.stringify(d)}}`;
    }
    return this.dbText(extra);
  }
  // Website / owner app of a hotel whose counter runs on SQLite: the stored bills (website-made, older JSON time) plus the
  // counter's bills of the last COUNTER_BILL_DAYS days from the sync tables; older figures come from the cloud reports.
  withCounterBills(text){
    let doc;
    try{ doc = JSON.parse(text); }catch(e){ return text; }
    if(!doc || !doc.data) return text;
    const from = istDay(Date.now() - COUNTER_BILL_DAYS * DAY);
    const rows = this.sql.exec('SELECT raw_json, cancelled, cancelled_by FROM sync_bills WHERE date >= ? ORDER BY date DESC, no DESC LIMIT 20000', from).toArray();
    const add = [], ids = new Set();
    for(const r of rows){
      let b;
      try{ b = JSON.parse(r.raw_json); }catch(e){ continue; }
      if(!b || !b.id || ids.has(b.id)) continue;
      if(+r.cancelled){ b.cancelled = true; if(r.cancelled_by) b.cancelledBy = r.cancelled_by; }
      ids.add(b.id);
      add.push(b);
    }
    // A website bill the counter has taken over shows as the counter stored it (its number)
    doc.data.bills = [...(Array.isArray(doc.data.bills) ? doc.data.bills : []).filter(b => !b || !ids.has(b.id)), ...add.reverse()];
    doc.counterBillsFrom = from;
    return JSON.stringify(doc);
  }
  // A SQLite counter says so with X-Setu-Caps "nobills": the document it reads and saves leaves out bills
  noBills(role, request){
    return role === 'sync' && String(request.headers.get('X-Setu-Caps') || '').split(',').map(x => x.trim()).includes('nobills');
  }
  legacySync(role, request){
    return role === 'sync' && !String(request.headers.get('X-Setu-Caps') || '').split(',').map(x => x.trim()).includes('secure1');
  }

  // One time: plain credentials in stored data / the account become salted hashes (copy kept in slot premig)
  async ensureSecure(){
    if(this.secureChecked) return;
    this.secureChecked = true;
    const a = this.account;
    if(a && a.ownerPass){
      a.ownerHash2 = await SEC.hashSecret(a.ownerPass);
      delete a.ownerPass;
      delete a.ownerHash;
      this.saveAccount();
    }
    if(!this.meta.version) return;
    let d;
    try{ d = JSON.parse(this.data()); }catch(e){ return; }
    if(!SEC.hasPlaintext(d)) return;
    const before = this.data();
    if(!(await SEC.migratePlaintext(d))) return;
    this.ctx.storage.transactionSync(() => this.writeSlot('premig', before));
    this.commit(d);
  }
  async ownerMatches(pw){
    const a = this.account || {};
    if(!pw) return false;
    if(a.ownerHash2) return SEC.verifySecret(pw, a.ownerHash2);
    if(!a.ownerHash || !sameText(await sha256(String(pw)), a.ownerHash)) return false;
    // Old unsalted hash: replace it with the salted one now that the password is known
    a.ownerHash2 = await SEC.hashSecret(pw);
    delete a.ownerHash;
    this.saveAccount();
    return true;
  }
  // Manager approval on a staff device (POST /api/auth/verify): valid for 90 seconds, for that login only
  elevated(request){
    const gid = request.headers.get('X-Setu-Elev') || '', tok = request.headers.get('X-Setu-Token') || '';
    if(!/^[0-9a-f]{32}$/.test(gid) || !tok) return false;
    const g = this.kvGet('elev:' + gid);
    return !!g && g.exp > Date.now() && sameText(g.token, tok);
  }

  // Server-owned parts of the data: config, license keys, modules that are switched off.
  // Async (signing), so callers check the version AFTER this and then write synchronously.
  async prepare(d){
    // a hotel whose saved data is empty (null) — e.g. a HoReCa One shop that only uses the relay — has nothing to prepare
    if(!d || typeof d !== 'object') return false;
    let changed = false;
    const a = this.account;
    d.subscription = d.subscription && typeof d.subscription === 'object' ? d.subscription : {};
    const keys = d.subscription.cloudKeys || [];
    const addKey = k => { d.subscription.cloudKeys = [...new Set([...(d.subscription.cloudKeys || []), k])]; changed = true; };
    // Keys bought before the first upload, and the first license of a hotel the Super Admin created
    (a.pendingKeys || []).forEach(k => { if(!keys.includes(k)) addKey(k); });
    // Without the signing key (vendor issues keys by hand) the counter PC keeps its own licence
    if(this.env.LICENSE_PRIVATE_KEY && a.initialDays && !a.initialIssued && d.settings && d.settings.installId){
      const k = await makeLicenseKey(this.env, d.settings.installId, a.initialDays);
      a.initialKey = k;
      addKey(k);
    }
    // Hotel without a counter PC (made in Super Admin, used on phones): its licence is the cloud period, set only
    // here (the cloud's clock decides; phones never write it)
    // A hotel made in Super Admin that later got a Main Counter PC: the counter keeps its own licence copy. Writing the
    // cloud period over it on every save made each counter save "changed" again: the counter and the cloud then saved
    // back and forth without pause (thousands of requests a minute)
    if(a.plan !== 'counter' && !a.counterSaveAt){
      const paidTs = (a.paidUntil && a.paidUntil > Date.now()) ? a.paidUntil : (a.status === 'active' ? (Date.now() + 365 * DAY) : a.paidUntil);
      const sub = { validUntil: a.lifetime ? '2099-12-31' : istDay(paidTs || (Date.now() + 30 * DAY)), isLifetime: !!a.lifetime, cloud: true,
        planName: a.lifetime ? 'Lifetime (HoReCa One Cloud)' : 'HoReCa One Cloud', status: a.lifetime ? 'lifetime' : 'active' };
      Object.keys(sub).forEach(k => { if(d.subscription[k] !== sub[k]){ d.subscription[k] = sub[k]; changed = true; } });
      if('lastSeen' in d.subscription){ delete d.subscription.lastSeen; changed = true; }
    }
    // If client reported waCredits in settings, sync down credit usage:
    // Only from a copy that has seen the latest Super Admin allotment (lastWaCreditSeq): an older copy still holds the
    // balance from before a recharge, and taking it would cancel the credits just added (BUG-0039)
    if(d.settings && typeof d.settings.waCredits === 'number' && (+d.settings.lastWaCreditSeq || 0) >= (a.waCreditRechargeSeq || 0)){
      const localCredits = Math.max(0, Math.round(d.settings.waCredits));
      if(typeof a.waCredits === 'number' && localCredits < a.waCredits){
        const sentDiff = a.waCredits - localCredits;
        a.waCredits = localCredits;
        a.waTotalSent = (a.waTotalSent || 0) + sentDiff;
        this.saveAccount();
        regCall(this.env, '/update', { code: a.code, wa_credits: a.waCredits, wa_sent: a.waTotalSent }).catch(() => {});
      }
    }
    // A copy from before the latest allotment carries the allotment from here on (the cloud's balance is the one in force)
    if(d.settings && typeof a.waCredits === 'number' && (+d.settings.lastWaCreditSeq || 0) < (a.waCreditRechargeSeq || 0)){
      d.settings.waCredits = a.waCredits;
      d.settings.lastWaCreditSeq = a.waCreditRechargeSeq || 0;
      changed = true;
    }
    // Modules that are off: their data stays as the server has it
    const view = saasView(a);
    const off = Object.keys(FEATURES).filter(k => !view.features[k]).flatMap(k => FEATURES[k].keys);
    if(off.length && this.meta.version){
      const old = JSON.parse(this.data()) || {};
      // An empty list / map where the stored copy has none is the same thing (the SQLite counter always sends them):
      // counting it as a change made the counter and the cloud save back and forth without pause
      const blank = v => v == null || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
      off.forEach(k => {
        if(same(d[k], old[k]) || (blank(d[k]) && blank(old[k]))) return;
        if(k in old) d[k] = old[k]; else delete d[k];
        changed = true;
      });
    }
    if(!same(d.saas, view)){ d.saas = view; changed = true; }
    return changed;
  }

  // Synchronous: no other request can run between the caller's version check and this
  commit(d){
    const raw = JSON.stringify(d);
    const now = Date.now(), day = istDay(now);
    const meta = { version: this.meta.version + 1, savedAt: now, day };
    const a = this.account;
    // Hotel renamed in Settings: the Super Admin list follows (the code stays)
    const newName = String((d.settings || {}).name || '').trim().slice(0, 80);
    const renamed = newName && newName !== a.name;
    // All-or-nothing: a failed write leaves the previous version untouched
    this.ctx.storage.transactionSync(() => {
      // First write of a new day keeps yesterday's last state as that day's backup
      if(this.meta.version && this.meta.day && this.meta.day !== day){
        this.writeSlot('bk:' + this.meta.day, this.data());
        this.backupDays().slice(KEEP_BACKUPS).forEach(day => this.sql.exec('DELETE FROM chunk WHERE slot IN (?, ?)', 'bk:' + day, 'bz:' + day));
      }
      this.writeSlot('cur', raw);
      this.kvSet('meta', meta);
      if((a.pendingKeys || []).length || (a.initialKey && !a.initialIssued)){
        a.pendingKeys = [];
        if(a.initialKey) a.initialIssued = true;
        this.kvSet('account', a);
      }
    });
    const appv = String((d.settings || {}).appVersion || '').slice(0, 20), sub = d.subscription || {};
    const lic = sub.isLifetime ? 'lifetime' : String(sub.validUntil || '').slice(0, 25);
    const use = billUsage(d, now), eu = errUsage(d, now, a);
    if(this.meta.day !== day || now - (this.seenPushed || 0) > 10 * 60000 || appv !== this.appvPushed || lic !== this.licPushed || use.key !== this.usePushed
      || eu.key !== this.errPushed){
      this.errPushed = eu.key;
      this.appvPushed = appv;
      this.licPushed = lic;
      this.usePushed = use.key;
      this.seenPushed = now;
      const iid = String((d.settings || {}).installId || '').slice(0, 20);
      this.ctx.waitUntil(regCall(this.env, '/update', { code: a.code, version: meta.version, seen: now, iid, lic, appv,
        bdays: use.bdays, ball: use.ball, lastbill: use.lastbill, errs: eu.errs, lasterr: eu.lasterr }).catch(() => {}));
    }
    // A new backup (or a DO that still holds plain backups from before): compress them in the background
    if(day !== this.meta.day || !this.packedOnce){
      this.packedOnce = true;
      this.ctx.waitUntil(this.packBackups().catch(() => {}));
    }
    this.meta = meta;
    this.raw = raw;
    if(renamed){ a.name = newName; this.saveAccount(); }
  }

  // Bills made on the website (not the counter PC) get web: 1. Returns an error text when today's limit is used up.
  // The web mark of older bills is kept when a device sends them back without it.
  webLimit(d, fromWeb){
    const a = this.account, max = Math.max(0, +(a.webMax ?? WEB_BILLS_PER_DAY));
    const old = JSON.parse(this.data()) || {}, byId = new Map((old.bills || []).filter(b => b && b.id).map(b => [b.id, b]));
    const bills = Array.isArray(d.bills) ? d.bills : [];
    let tagged = false;
    bills.forEach(b => { const o = b && byId.get(b.id); if(o && o.web && !b.web){ b.web = 1; tagged = true; } });
    if(!fromWeb) return { tagged };
    const fresh = bills.filter(b => b && b.id && !byId.has(b.id));
    if(!fresh.length) return { tagged };
    fresh.forEach(b => b.web = 1);
    if((a.webUnlockUntil || 0) > Date.now()) return { tagged: true };
    const day = istDay(Date.now());
    const used = (old.bills || []).filter(b => b && b.web && b.date === day).length;
    if(used + fresh.length > max)
      return { error: `Website billing limit reached (${max} bills a day). Please bill on the Setu PC app (Install for PC), or ask Aghanya Devanya Enterprises for an emergency unlock.` };
    return { tagged: true };
  }

  // WhatsApp Business Cloud API: server-only credentials, verified bill, recorded opt-in.
  receiptConf(){
    const e = this.env;
    const token = String(e.WHATSAPP_ACCESS_TOKEN || ''), sender = String(e.WHATSAPP_PHONE_NUMBER_ID || '');
    const template = String(e.WHATSAPP_RECEIPT_TEMPLATE || 'setu_receipt_v1');
    const language = String(e.WHATSAPP_RECEIPT_LANGUAGE || 'en_US');
    const version = String(e.WHATSAPP_GRAPH_VERSION || 'v24.0');
    const provider = e.WHATSAPP_PROVIDER === 'baileys' ? 'baileys' : 'meta';
    const gateway = String(e.BAILEYS_GATEWAY_URL || '').replace(/\/$/, '');
    const gatewaySecret = String(e.BAILEYS_GATEWAY_SECRET || '');
    const gatewayValid = /^https:\/\/[a-zA-Z0-9.-]+(?::443)?$/.test(gateway) && gatewaySecret.length >= 32;
    return {provider, token,sender,template,language,version,gateway,gatewaySecret,
      configured:provider === 'baileys' ? gatewayValid :
        !!(token && /^\d{8,30}$/.test(sender) && /^[a-z0-9_]{3,80}$/.test(template))};
  }
  receiptLog(id){return this.sql.exec('SELECT * FROM receipt_send WHERE id = ?',id).toArray()[0] || null;}
  receiptData(id){
    let d = {};
    try{d=JSON.parse(this.data()) || {};}catch(e){}
    return {bill:(d.bills || []).find(b=>b && b.id===id),settings:d.settings||{},data:d};
  }
  receiptEligible(b,st){
    const n=String(b?.phone||'').replace(/\D/g,'').replace(/^91(?=\d{10}$)/,'');
    return !!(b && b.id && b.waReceiptConsent === true && +b.waConsentAt > Date.now()-7*DAY &&
      +b.waConsentAt <= Date.now()+60000 && !b.cancelled &&
      !['Zomato','Swiggy'].includes(b.channel) && /^[6-9]\d{9}$/.test(n) &&
      ['auto','manual'].includes(st.waReceiptMode) && Number.isFinite(+b.total) && +b.total>=0);
  }
  receiptTextParams(b,st){
    const clean=(v,n)=>String(v==null?'':v).replace(/[\r\n\t]+/g,' ').replace(/\s+/g,' ').slice(0,n);
    const items=(b.items||[]).slice(0,30).map(i=>clean(i.name,55)+' x'+(+i.qty||0)+' Rs.'+(Math.round((+i.price||0)*(+i.qty||0)*100)/100).toFixed(2));
    let line=items.join('; ');
    if((b.items||[]).length>30)line+='; more items on printed bill';
    if(line.length>500)line=line.slice(0,465).replace(/;[^;]*$/,'')+'; see printed bill for more';
    if(b.disc)line+='; Discount Rs.'+(+b.disc).toFixed(2);
    if(b.tax)line+='; GST Rs.'+(+b.tax).toFixed(2);
    return [clean(st.name||this.account.name||'Restaurant',75),clean(b.no,25),
      clean(b.date,20),clean(line,640),(+b.total).toFixed(2)];
  }
  async receiptSend(b){
    const c=this.receiptConf(), {bill,settings}=this.receiptData(b.id);
    // WhatsApp needs only the vendor's permission (Super Admin feature), not a message balance (owner request 02-12-2026)
    if(this.account && saasView(this.account).features.whatsapp === false)return {status:'disabled',error:'WhatsApp is not enabled for this hotel'};
    if(!bill || !this.receiptEligible(bill,settings))return {status:'ineligible',error:'Bill receipt permission missing'};
    const prior=this.receiptLog(bill.id);
    if(prior)return {status:prior.status,id:prior.provider_id||'',error:prior.error||''};
    if(!c.configured)return {status:'not_configured',error:'WhatsApp sender is not configured'};
    // Baileys needs a separate Node.js service. If disconnected, do not create an outbox
    // record: the bill remains eligible for a later sync or manager-triggered attempt.
    if(c.provider === 'baileys'){
      try{
        const r=await fetch(c.gateway+'/health',{signal:AbortSignal.timeout(4000)});
        const j=await r.json().catch(()=>({}));
        if(!r.ok || !j.connected)return {status:'not_connected',error:'WhatsApp linked device offline; reconnect it first'};
      }catch(e){return {status:'not_connected',error:'WhatsApp gateway is unreachable'};}
    }
    const used=this.sql.exec('SELECT COUNT(*) AS n FROM receipt_send WHERE at >= ?',Date.now()-DAY).toArray()[0].n;
    if(used>=100)return {status:'daily_limit',error:'Daily WhatsApp receipt limit reached'};
    const to='91'+String(bill.phone).replace(/\D/g,'').slice(-10);
    this.sql.exec("INSERT OR IGNORE INTO receipt_send (id,phone,status,provider_id,error,at) VALUES (?,?,'sending','','',?)",bill.id,to,Date.now());
    const payload={messaging_product:'whatsapp',to,type:'template',
      template:{name:c.template,language:{code:c.language},components:[{type:'body',
        parameters:this.receiptTextParams(bill,settings).map(text=>({type:'text',text}))}]}};
    let result={status:'unknown',error:'Network outcome uncertain; check sender before manually sharing'};
    try{
      if(c.provider === 'baileys'){
        const p=this.receiptTextParams(bill,settings);
        const message='*'+p[0]+'*\nReceipt #'+p[1]+' · '+p[2]+'\n\n'+p[3]+
          '\n\n*Bill total: Rs.'+p[4]+'*\nThank you for visiting.';
        const resp=await fetch(c.gateway+'/send',{
          method:'POST',headers:{'Authorization':'Bearer '+c.gatewaySecret,'Content-Type':'application/json'},
          body:JSON.stringify({hotel:this.account.code,billId:bill.id,to:bill.phone,text:message}),
          signal:AbortSignal.timeout(16000)
        });
        const j=await resp.json().catch(()=>({}));
        result=j.status==='not_connected'&&resp.status===503 ? {status:'not_connected',error:'Linked WhatsApp disconnected'} :
          resp.ok && j.status==='submitted' && j.id ? {status:'submitted',id:String(j.id)} :
          resp.ok && ['sending','unknown','submitted'].includes(j.status) ?
            {status:j.status,error:String(j.error||'')} :
          {status:'failed',error:str(j.error||'WhatsApp gateway HTTP '+resp.status,180)};
      }else{
        const response=await fetch('https://graph.facebook.com/'+c.version+'/'+c.sender+'/messages',
          {method:'POST',headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json'},
           body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
        const j=await response.json().catch(()=>({}));
        const id=j.messages && j.messages[0] && j.messages[0].id || '';
        result=response.ok&&id ? {status:'submitted',id} :
          {status:'failed',error:str(j.error?.message||'Meta HTTP '+response.status,180)};
      }
    }catch(e){result={status:'unknown',error:'Connection uncertain; do not retry blindly'};}
    if(result.status==='not_connected'){
      this.sql.exec('DELETE FROM receipt_send WHERE id = ?',bill.id);
      return result;
    }
    this.sql.exec('UPDATE receipt_send SET status=?,provider_id=?,error=? WHERE id=?',
      result.status,result.id||'',result.error||'',bill.id);
    return result;
  }
  async receiptDispatch(){
    if(!this.receiptConf().configured||this.blocked())return;
    let d={};try{d=JSON.parse(this.data())||{};}catch(e){return;}
    if(d.settings?.waReceiptMode!=='auto')return;
    const recent=(d.bills||[]).filter(b=>this.receiptEligible(b,d.settings)&&!this.receiptLog(b.id)).slice(0,5);
    for(const bill of recent)await this.receiptSend(bill);
  }

  // Provider webhooks live in an isolated hotel-specific SQL inbox.
  // Do NOT create KOTs or financial bills on receipt: marketplace acknowledgement
  // and the settlement contract must be validated with each approved partner first.
  aggregatorReceive(order){
    const exists=this.sql.exec('SELECT status FROM agg_inbox WHERE provider=? AND order_id=?',
      order.platform,order.orderId).toArray()[0];
    if(exists)return {duplicate:true,status:exists.status};
    this.sql.exec('INSERT INTO agg_inbox (provider,order_id,outlet_id,content,status,received) VALUES (?,?,?,?,?,?)',
      order.platform,order.orderId,order.outletId,JSON.stringify(order),'received',Date.now());
    return {duplicate:false,status:'received'};
  }
  aggregatorList(){
    return this.sql.exec('SELECT content,status,received,imported FROM agg_inbox ORDER BY received DESC LIMIT 120')
      .toArray().map(r=>({...JSON.parse(r.content),inboxStatus:r.status,importedAt:r.imported}));
  }
  aggregatorAck(platform,id,action){
    if(!['zomato','swiggy'].includes(platform)||!id||id.length>90)return {error:'Invalid order key'};
    const row=this.sql.exec('SELECT status FROM agg_inbox WHERE provider=? AND order_id=?',platform,id).toArray()[0];
    if(!row)return {error:'Order not found'};
    if(action==='imported'){
      this.sql.exec("UPDATE agg_inbox SET status='imported',imported=? WHERE provider=? AND order_id=? AND status='received'",
        Date.now(),platform,id);
    }
    return {status:row.status==='imported'?'imported':action==='imported'?'imported':row.status};
  }

  // ---------- QR self-ordering ----------
  qrConf(){
    let c = this.kvGet('qr') || { on: true, auto: false, tables: {} };
    if(c.on === undefined) c.on = true;
    if(!c.tables) c.tables = {};
    return c;
  }
  qrTable(token){
    const c = this.qrConf(), t = String(token || '').trim();
    if(!t) return null;
    const tables = c.tables || {};
    // 1. Direct match by 32-hex token (case-insensitive)
    let hit = Object.entries(tables).find(([, v]) => v && v.on !== false && (
      sameText(v.token, t) || (v.token && v.token.toLowerCase() === t.toLowerCase())
    ));
    // 2. Direct match by Table Name (e.g. T-1, T-2, 1, 2)
    if(!hit){
      const cleanT = t.toLowerCase().replace(/^table\s*|^t[-_]?/i, '').trim();
      hit = Object.entries(tables).find(([name, v]) => v && v.on !== false && (
        name.toLowerCase() === t.toLowerCase() ||
        name.toLowerCase().replace(/^table\s*|^t[-_]?/i, '').trim() === cleanT
      ));
    }
    // 3. Fallback: Check setting tables in menuData and register token on the fly
    if(!hit){
      const d = this.menuData(), st = d.settings || {};
      const settingTables = (st.tables || ['T-1','T-2','T-3','T-4','T-5','T-6','T-7','T-8']).filter(x => x && !/parcel|takeaway/i.test(x));
      const cleanT = t.toLowerCase().replace(/^table\s*|^t[-_]?/i, '').trim();
      const matched = settingTables.find(name => 
        name.toLowerCase() === t.toLowerCase() ||
        name.toLowerCase().replace(/^table\s*|^t[-_]?/i, '').trim() === cleanT
      );
      if(matched){
        tables[matched] = { token: randomHex(16), on: true, at: Date.now() };
        c.tables = tables;
        c.on = true;
        this.kvSet('qr', c);
        return matched;
      }
    }
    if(hit){
      if(c.on !== false || !c.explicitOff){
        if(c.on === false){ c.on = true; this.kvSet('qr', c); }
        return hit[0];
      }
    }
    return null;
  }
  // What the guest pages need (name, GST, menu, stock for "out of stock", QR KOT status), worked out once per saved
  // version and kept in memory: parsing the whole hotel copy on every guest tap made table QR slow on hotels with many
  // bills and could run over the Worker's CPU limit (guest saw "Failed to fetch")
  menuData(){
    const raw = this.data();
    if(this.guestCache && this.guestCache.raw === raw) return this.guestCache.d;
    let d = {};
    try{ d = JSON.parse(raw) || {}; }catch(e){}
    const v = {
      settings: d.settings || {},
      menu: Array.isArray(d.menu) ? d.menu : [],
      stock: (Array.isArray(d.stock) ? d.stock : []).filter(x => x && x.id).map(x => ({ id: x.id, qty: x.qty })),
      stockAlias: d.stockAlias || {},
      kots: (Array.isArray(d.kots) ? d.kots : []).filter(k => k && k.qr).map(k => ({ qr: k.qr, status: k.status }))
    };
    this.guestCache = { raw, d: v };
    return v;
  }
  guestOrders(tbl){
    return this.sql.exec('SELECT * FROM guestorder WHERE tbl = ? AND at > ? ORDER BY at', tbl, Date.now() - 12 * 3600e3).toArray();
  }
  // A guest sees: hotel name, table, the menu (prices from the hotel's own menu), and this table's own orders. Nothing else.
  async guest(request, path, method, body){
    const url = new URL(request.url), b = method === 'POST' ? body() : {};
    const token = method === 'POST' ? b.t : url.searchParams.get('t');
    const tbl = this.qrTable(token);
    if(!tbl) return json(410, { error: 'This QR code is not active. Please ask the staff.' });
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const d = this.menuData(), st = d.settings || {};
    if(method === 'GET' && path === '/api/guest/menu'){
      // Optional: hide a dish when an ingredient of its recipe has no stock left (merged items follow their alias)
      const stock = new Map((Array.isArray(d.stock) ? d.stock : []).map(x => [x && x.id, x])), alias = d.stockAlias || {};
      const qtyOf = sid => { let x = sid; for(let i = 0; i < 6 && alias[x]; i++) x = alias[x]; const it = stock.get(x); return it ? +it.qty || 0 : 1; };
      const outOf = m => st.qrHideOut && (m.recipe || []).some(r => r && +r.qty > 0 && qtyOf(r.sid) <= 0);
      const items = (Array.isArray(d.menu) ? d.menu : []).filter(m => m && m.id && m.name && !m.qrOff && m.active !== false && !outOf(m))
        .map(m => ({ id: m.id, name: str(m.name, 80), cat: str(m.cat, 40) || 'Menu', price: +m.price || 0, veg: m.veg, img: (/^(https?:\/\/|[a-zA-Z0-9_\-\.\/]+$)/.test(m.img || '') && !String(m.img).includes('..')) ? m.img : undefined, desc: str(m.desc, 160) || undefined,
          // Smart Food Visuals: own photo (hash id) or chosen library picture; the guest page matches the rest by name
          photo: /^m_[0-9a-f]{32}$/.test(m.photo || '') ? m.photo : undefined, lib: /^[a-z0-9-]{2,40}$/.test(m.lib || '') ? m.lib : undefined, out: m.out ? true : undefined }));
      return json(200, { hotel: str(st.name || this.account.name, 80), table: tbl, items, gst: +st.gst || 0, incl: !!st.gstInclusive });
    }
    if(method === 'GET' && path === '/api/guest/status'){
      const kots = Array.isArray(d.kots) ? d.kots : [];
      const orders = this.guestOrders(tbl).map(o => {
        const k = kots.filter(x => x && x.qr === o.id);
        const kot = k.length ? (k.every(x => x.status === 'served') ? 'served' : k.some(x => x.status === 'ready') ? 'ready' : 'preparing') : '';
        return { id: o.id, at: o.at, status: o.status, items: JSON.parse(o.items), kot, reason: o.reason || '' };
      });
      const calls = this.sql.exec('SELECT id, kind, at, done FROM guestcall WHERE tbl = ? AND at > ? ORDER BY at', tbl, Date.now() - 3 * 3600e3).toArray();
      return json(200, { table: tbl, orders, calls });
    }
    // Rate limits: per phone network and per table
    const hit = this.kvGet('gip:' + ip) || { n: 0, at: Date.now() };
    if(Date.now() - hit.at > 3600e3){ hit.n = 0; hit.at = Date.now(); }
    if(hit.n >= 40) return json(429, { error: 'Too many requests. Please ask the staff.' });
    if(method === 'POST' && path === '/api/guest/order'){
      const id = String(b.id || '');
      if(!/^[A-Za-z0-9_-]{8,40}$/.test(id)) return json(400, { error: 'bad order id' });
      const same = this.sql.exec('SELECT * FROM guestorder WHERE id = ?', 'g' + id).toArray()[0];
      if(same) return json(200, { id: same.id, status: same.status, again: true });   // the same order sent twice (slow network)
      // Fake / prank orders (a shared photo of the QR, a script): few waiting orders per table, few orders per table in
      // 30 minutes, sensible quantities and an order-value limit; prices always come from the hotel's own menu
      const pend = this.sql.exec(`SELECT COUNT(*) AS n FROM guestorder WHERE tbl = ? AND status = 'pending'`, tbl).toArray()[0].n;
      if(pend >= 3) return json(429, { error: 'Your earlier orders are still waiting for the staff. Please wait a moment.' });
      const recent = this.sql.exec(`SELECT COUNT(*) AS n FROM guestorder WHERE tbl = ? AND at > ?`, tbl, Date.now() - 30 * 60000).toArray()[0].n;
      if(recent >= 12) return json(429, { error: 'Many orders from this table just now. Please ask the staff.' });
      const rej = this.sql.exec(`SELECT COUNT(*) AS n FROM guestorder WHERE tbl = ? AND status = 'rejected' AND at > ?`, tbl, Date.now() - 30 * 60000).toArray()[0].n;
      if(rej >= 3) return json(429, { error: 'Please ask the staff to place your order.' });
      const menu = new Map((Array.isArray(d.menu) ? d.menu : []).filter(m => m && m.id && !m.qrOff && !m.out && m.active !== false).map(m => [m.id, m]));
      const lines = [];
      for(const x of (Array.isArray(b.items) ? b.items : []).slice(0, 40)){
        const m = menu.get(String(x && x.mid || '')), q = Math.round(+(x && x.qty) || 0);
        if(!m || q < 1 || q > 20) continue;
        const ex = lines.find(l => l.mid === m.id);
        if(ex) ex.qty = Math.min(20, ex.qty + q); else lines.push({ mid: m.id, name: str(m.name, 80), price: +m.price || 0, qty: q });
      }
      if(!lines.length) return json(400, { error: 'Please add an item' });
      const cap = +st.qrMaxOrder > 0 ? +st.qrMaxOrder : 5000;
      if(lines.reduce((t, l) => t + l.price * l.qty, 0) > cap)
        return json(400, { error: `For an order above ₹${cap} please ask the staff.` });
      // Persist guest order AND inbound change together: never create an
      // un-deliverable QR order if the event write fails.
      this.ctx.storage.transactionSync(() => {
        hit.n++; this.kvSet('gip:' + ip, hit);
        this.sql.exec(`INSERT INTO guestorder (id, tbl, items, note, name, status, at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          'g' + id, tbl, JSON.stringify(lines), str(b.note, 200), str(b.name, 60), Date.now());
        this.emitInboundEvent('qr_order', 'g' + id, {
          order_id: 'g' + id,
          table: tbl,
          guest_name: str(b.name, 60),
          items: lines,
          note: str(b.note, 200),
          total: lines.reduce((sum, x) => sum + (x.price * x.qty), 0),
          at: Date.now()
        });
      });
      return json(200, { id: 'g' + id, status: 'pending' });
    }
    if(method === 'POST' && path === '/api/guest/call'){
      const kind = ['waiter', 'bill', 'water'].includes(b.kind) ? b.kind : 'waiter';
      const open = this.sql.exec('SELECT id FROM guestcall WHERE tbl = ? AND kind = ? AND done = 0', tbl, kind).toArray()[0];
      if(open) return json(200, { id: open.id, again: true });
      hit.n++; this.kvSet('gip:' + ip, hit);
      const cid = 'c' + randomHex(8);
      this.sql.exec('INSERT INTO guestcall (id, tbl, kind, at) VALUES (?, ?, ?, ?)', cid, tbl, kind, Date.now());
      return json(200, { id: cid });
    }
    return json(404, { error: 'not found' });
  }
  // Staff: settings and table QR tokens (Manager / counter), pending orders, accept / reject, calls
  async qrStaff(request, path, method, body, role, url){
    const b = method === 'POST' ? body() : {};
    const c = this.qrConf(), manager = ['sync', 'admin'].includes(role);
    if(method === 'GET' && path === '/api/qr/state'){
      const orders = this.sql.exec(`SELECT * FROM guestorder WHERE status IN ('pending', 'accepted') OR at > ? ORDER BY at`, Date.now() - 6 * 3600e3).toArray()
        .map(o => ({ ...o, items: JSON.parse(o.items) }));
      const calls = this.sql.exec('SELECT * FROM guestcall WHERE done = 0 ORDER BY at').toArray();
      return json(200, { on: !!c.on, auto: !!c.auto, base: String(this.env.PUBLIC_URL || url.origin).replace(/\/$/, '') + '/q/' + this.account.code + '/',
        tables: manager ? c.tables || {} : undefined, orders, calls });
    }
    if(method !== 'POST') return json(404, { error: 'not found' });
    if(path === '/api/qr/settings'){
      if(!manager) return json(403, { error: 'manager only' });
      if(b.on !== undefined){
        c.on = !!b.on;
        c.explicitOff = !b.on;
      }
      if(b.auto !== undefined) c.auto = !!b.auto;
      this.kvSet('qr', c);
      return json(200, { on: c.on, auto: c.auto });
    }
    if(path === '/api/qr/table'){
      if(!manager) return json(403, { error: 'manager only' });
      const t = str(b.table, 30);
      if(!t) return json(400, { error: 'table required' });
      c.tables = c.tables || {};
      const cur = c.tables[t];
      if(b.action === 'new' || (!cur && b.action !== 'remove')){
        c.tables[t] = { token: randomHex(16), on: true, at: Date.now() };
        c.on = true;
        c.explicitOff = false;
      }
      else if(b.action === 'off' && cur) cur.on = false;
      else if(b.action === 'on' && cur){ cur.on = true; c.on = true; c.explicitOff = false; }
      else if(b.action === 'remove') delete c.tables[t];
      this.kvSet('qr', c);
      return json(200, { tables: c.tables, on: c.on });
    }
    if(path === '/api/qr/decide'){
      const o = this.sql.exec('SELECT * FROM guestorder WHERE id = ?', String(b.id || '')).toArray()[0];
      if(!o) return json(404, { error: 'order not found' });
      // First decision wins: the Durable Object runs one request at a time, so two staff cannot both accept
      if(o.status !== 'pending') return json(409, { error: 'already ' + o.status, status: o.status, by: o.by });
      const accept = b.action === 'accept';
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('UPDATE guestorder SET status = ?, by = ?, decided = ?, reason = ? WHERE id = ?',
          accept ? 'accepted' : 'rejected', str(b.by, 60), Date.now(), accept ? '' : str(b.reason, 120), o.id);
        this.emitInboundEvent('qr_status', o.id, {
          order_id: o.id,
          status: accept ? 'accepted' : 'rejected',
          by: str(b.by, 60),
          reason: accept ? '' : str(b.reason, 120),
          at: Date.now()
        });
      });
      return json(200, { id: o.id, status: accept ? 'accepted' : 'rejected', order: { ...o, items: JSON.parse(o.items) } });
    }
    if(path === '/api/qr/applied'){
      // Idempotent cloud confirmation of the exact order/KOT pair. Never
      // return an unconditional OK for a nonexistent or rejected order.
      const id = str(b.id, 90), kot = str(b.kot, 20);
      if(!id || !kot) return json(400, {ok:false,error:'ORDER_AND_KOT_REQUIRED'});
      const o = this.sql.exec('SELECT id,status,kot FROM guestorder WHERE id = ?', id).toArray()[0];
      if(!o) return json(404, {ok:false,error:'QR_ORDER_NOT_FOUND'});
      if(o.status === 'done' && String(o.kot) === kot){
        return json(200, {ok:true,id,kot,already_applied:true});
      }
      if(o.status !== 'accepted'){
        return json(409, {ok:false,error:'QR_ORDER_NOT_ACCEPTED',status:o.status});
      }
      this.sql.exec(
        "UPDATE guestorder SET status='done', kot=? WHERE id=? AND status='accepted'",
        kot, id
      );
      return json(200, {ok:true,id,kot,already_applied:false});
    }
    if(path === '/api/qr/call'){
      this.sql.exec('UPDATE guestcall SET done = 1, by = ? WHERE id = ?', str(b.by, 60), String(b.id || ''));
      return json(200, { ok: true });
    }
    return json(404, { error: 'not found' });
  }

  // Re-save the current data so devices pick up new config / keys
  async refresh(){
    if(!this.meta.version) return;
    let d = null;
    try{ d = JSON.parse(this.data()); }catch(e){}
    if(!d || typeof d !== 'object') return;
    if(await this.prepare(d)) this.commit(d);
  }

  // Paid period over (plus grace) or suspended by the vendor: reading works, saving does not
  blocked(){
    const a = this.account;
    if(!a) return true;
    if(a.status === 'suspended') return 'suspended';
    if(a.lifetime) return false;
    return Date.now() > (a.paidUntil || 0) + GRACE_DAYS * DAY ? 'expired' : false;
  }

  billingInfo(){
    const a = this.account, p = plans(this.env), view = saasView(a);
    return {
      code: a.code, name: a.name, owner: a.owner, phone: a.phone, email: a.email, created: a.created,
      status: a.status, plan: a.plan, tier: view.tier, tierLabel: view.tierLabel, businessType: view.businessType,
      paidUntil: a.paidUntil, lifetime: !!a.lifetime, graceDays: GRACE_DAYS, blocked: this.blocked(),
      autoPay: a.rzpStatus || '', keyId: this.env.RAZORPAY_KEY_ID || '',
      plans: Object.entries(p).map(([id, x]) => ({ id, tier: x.tier || '', tierLabel: (TIERS[x.tier] || {}).label || '', label: x.label || id, price: x.price || 0, days: x.days || 30 })),
      payments: this.sql.exec('SELECT id, plan, days, amount, at FROM payment ORDER BY at DESC LIMIT 24').toArray(),
      features: view.features, version: this.meta.version, savedAt: this.meta.savedAt,
      waCredits: typeof a.waCredits === 'number' ? a.waCredits : 0,
      waTotalSent: a.waTotalSent || 0,
      waCreditSeq: a.waCreditRechargeSeq || 0,
      supportLog: (a.supportLog || []).slice(0, 10), gstin: a.gstin || '', notice: a.notice || null, lock: a.lock || null,
      counter: this.counterInfo(),
      backups: this.backupDays().slice(0, 7)
    };
  }

  // Read-only summary of the hotel's own data for the Super Admin
  counterInfo(){
    let d;
    try{ d = JSON.parse(this.data()) || {}; }catch(e){ d = {}; }
    const st = d.settings || {}, sub = d.subscription || {}, bills = Array.isArray(d.bills) ? d.bills : [];
    const last = bills.reduce((m, b) => (b && b.date && b.date > m ? b.date : m), '');
    return { installId: st.installId || '', licenceUntil: sub.validUntil || '', lifetime: !!sub.isLifetime, plan: sub.planName || '',
      hotelGstin: st.gstin || '', bills: bills.length, menu: Array.isArray(d.menu) ? d.menu.length : 0, lastBill: last,
      keysWaiting: (sub.cloudKeys || []).filter(k => !(sub.usedKeys || []).includes(String(k).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 128))).length };
  }

  // One paid cycle: extend the cloud and put a signed license key into the hotel's data
  async credit(paymentId, planId, days, amount){
    const counted = () => this.sql.exec('SELECT 1 AS x FROM payment WHERE id = ?', paymentId).toArray().length > 0;
    if(counted()) return false;
    const a = this.account;
    let installId = '';
    try{ installId = ((JSON.parse(this.data()) || {}).settings || {}).installId || ''; }catch(e){}
    const key = installId && this.env.LICENSE_PRIVATE_KEY ? await makeLicenseKey(this.env, installId, days) : '';
    if(counted()) return false;   // the webhook and the checkout can race
    a.paidUntil = Math.max(Date.now(), a.paidUntil || 0) + days * DAY;
    a.plan = planId;
    const p = plans(this.env)[planId];
    if(p && TIERS[p.tier]) a.config.tier = p.tier;   // paying for a plan also moves the hotel to that tier
    if(a.status !== 'suspended') a.status = 'active';
    this.sql.exec('INSERT INTO payment (id, plan, days, amount, at, lic) VALUES (?, ?, ?, ?, ?, ?)', paymentId, planId, days, amount || 0, Date.now(), key);
    if(!key) a.initialDays = (a.initialIssued ? 0 : a.initialDays || 0) + days;   // no data yet: issue at first upload
    else if(!this.meta.version) a.pendingKeys = [...(a.pendingKeys || []), key];
    this.saveAccount();
    this.ctx.waitUntil(regCall(this.env, '/payment', { id: paymentId, code: a.code, plan: planId, amount: amount || 0 }).catch(() => {}));
    if(key && this.meta.version){
      const d = JSON.parse(this.data()) || {};
      d.subscription = d.subscription || {};
      d.subscription.cloudKeys = [...(d.subscription.cloudKeys || []), key];
      await this.prepare(d);
      this.commit(d);
    }
    return true;
  }

  async checkPin(pin){
    let d;
    try{ d = JSON.parse(this.data()) || {}; }catch(e){ return null; }
    return SEC.checkPin(d, pin);
  }

  async role(request){
    const sync = request.headers.get('X-Setu-Sync');
    if(sync) return this.account.syncHash && sameText(await sha256(sync), this.account.syncHash) ? 'sync' : null;
    const token = request.headers.get('X-Setu-Token') || '';
    if(!/^[0-9a-f]{32}$/.test(token)) return null;
    const t = this.kvGet('tok:' + token);
    if(!t || Date.now() - t.used > TOKEN_DAYS * DAY || (t.exp && Date.now() > t.exp)) return null;
    if(Date.now() - t.used > DAY){ t.used = Date.now(); this.kvSet('tok:' + token, t); }
    return t.role;
  }

  newToken(role, name, exp){
    const token = randomHex(16), now = Date.now();
    this.kvSet('tok:' + token, { role, name, at: now, used: now, ...(exp ? { exp } : {}) });
    return token;
  }

  async login(request, text){
    let pin;
    try{ pin = JSON.parse(text).pin; }catch(e){ return json(400, { error: 'bad request' }); }
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const fails = this.kvGet('fail:' + ip) || { n: 0, at: now };
    const all = this.kvGet('fail:*') || { n: 0, at: now };
    if(now - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = now; }
    if(now - all.at > FAIL_WINDOW){ all.n = 0; all.at = now; }
    if(fails.n >= FAIL_LIMIT || all.n >= GLOBAL_FAIL_LIMIT) return json(429, { error: 'too many tries' });
    await this.ensureSecure();
    let found = await this.checkPin(pin);
    // A hotel the Super Admin created has no data yet: the owner's first login uses the set password
    let setup = false;
    const a = this.account;
    if(!found && !this.meta.version && pin && await this.ownerMatches(String(pin))){
      found = { role: 'admin', name: a.owner || 'Manager', pin: String(pin) };
      setup = true;
    }
    if(!found){
      fails.n++; all.n++;
      this.kvSet('fail:' + ip, fails);
      this.kvSet('fail:*', all);
      return json(403, { error: 'wrong pin' });
    }
    // The internet is not the restaurant WiFi: factory / guessable PINs are refused here
    if(isWeak(found.pin)) return json(403, { error: 'weak pin' });
    this.kvDel('fail:' + ip);
    return json(200, { token: this.newToken(found.role, found.name), role: found.role, name: found.name, hotel: a.code,
      ...(setup ? { setup: true, hotelName: a.name, owner: a.owner, phone: a.phone } : {}) });
  }

  // New / formatted counter PC: Hotel Code + owner password gives it a fresh Sync Key.
  // Same wrong-try lock as the phone login; only the owner (manager) password works.
  async counterRestore(request, text){
    let b;
    try{ b = JSON.parse(text); }catch(e){ return json(400, { error: 'bad request' }); }
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown', now = Date.now();
    const fails = this.kvGet('fail:' + ip) || { n: 0, at: now };
    if(now - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = now; }
    if(fails.n >= FAIL_LIMIT) return json(429, { error: 'Too many wrong tries. Please wait 15 minutes.' });
    const a = this.account, pw = String(b.password || '');
    let ok = false, d = {};
    try{ d = JSON.parse(this.data()) || {}; }catch(e){}
    // The owner's own password only (not a staff Manager PIN): it moves the whole hotel to this PC
    await this.ensureSecure();
    try{ d = JSON.parse(this.data()) || {}; }catch(e){}
    if(pw && await SEC.checkMaster(d, pw)) ok = true;
    else if(!this.meta.version && pw && await this.ownerMatches(pw)) ok = true;
    if(!ok){
      fails.n++;
      this.kvSet('fail:' + ip, fails);
      return json(403, { error: 'Wrong owner password' });
    }
    this.kvDel('fail:' + ip);
    if(ownerPwShort(pw)) return json(403, { error: 'The owner password is too short. Change it in Settings on the old PC, or ask the vendor to reset it.' });
    const syncKey = randomHex(20);
    a.syncHash = await sha256(syncKey);
    a.syncKey = syncKey;
    const iid = String(b.installId || '').toUpperCase();
    if(/^SETU-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(iid)) a.installId = iid;
    this.saveAccount();
    if(a.installId === iid) await regCall(this.env, '/claimiid', { code: a.code, iid }).catch(() => {});
    return json(200, { code: a.code, name: a.name, syncKey });
  }

  // ----- Super Admin changes to this hotel -----
  // One place that changes the owner password: account hash, and the hotel data (owner password + Manager PIN, as
  // salted hashes) so it works on the phone app now and on the counter PC after its next sync.
  async setOwnerPassword(pw, mustChange){
    const a = this.account;
    a.ownerHash2 = await SEC.hashSecret(pw);
    delete a.ownerHash;
    delete a.ownerPass;
    this.kvDel('app_owner');   // phones signed in with the old password sign in again
    if(mustChange) a.mustChange = true; else delete a.mustChange;
    if(this.meta.version){
      const d = JSON.parse(this.data()) || {};
      const old = JSON.parse(this.data()) || {};
      d.auth = { ...(d.auth && typeof d.auth === 'object' ? d.auth : {}), password: pw };
      d.settings = { ...(d.settings || {}), adminPin: pw };
      await SEC.absorbSecrets(d, old, true);      // stored as salted hashes only
      await this.prepare(d);
      this.commit(d);
    }
  }

  async adminUpdate(b){
    const a = this.account, c = a.config;
    const notes = [];
    if(b.days){ await this.credit('manual-' + Date.now(), 'manual', +b.days, +b.amount ? Math.round(+b.amount * 100) : 0); notes.push(`+${b.days} days`); }
    // Phone-only (cloud) hotel: set the period to exactly N days from today (also shortens it; ends a lifetime)
    if(b.setDays){
      const n = Math.round(+b.setDays);
      if(!(n >= 1 && n <= 3650)) throw new Error('Days must be between 1 and 3650');
      a.paidUntil = Date.now() + n * DAY;
      a.lifetime = false;
      if(a.status !== 'suspended') a.status = 'active';
      notes.push(`date set: ${n} days`);
    }
    if(['active', 'suspended'].includes(b.status)){
      a.status = b.status;
      if(b.status === 'suspended') a.suspendedAt = Date.now();
      notes.push('status ' + b.status);
    }
    if(b.lifetime !== undefined){ a.lifetime = !!b.lifetime; notes.push('lifetime ' + a.lifetime); }
    // Website billing for a counter-PC hotel: emergency unlock for 24 hours, or a different daily limit
    if(b.webUnlock){ a.webUnlockUntil = Date.now() + DAY; notes.push('website billing unlocked for 24 hours'); }
    if(b.webMax !== undefined){ a.webMax = Math.max(0, Math.min(500, Math.round(+b.webMax) || 0)); notes.push('website limit ' + a.webMax + ' a day'); }
    // Offline hotel: no internet at the hotel, so the 30-day cloud check is off and the licence key decides
    if(b.offline !== undefined){ a.offline = !!b.offline; notes.push(a.offline ? 'offline hotel' : 'online hotel'); }
    if(b.moveStorage !== undefined){
      a.moveStorage = b.moveStorage === 'sqlite' && !a.sqliteCounter ? { to: 'sqlite', at: Date.now() } : null;
      notes.push(a.moveStorage ? 'move to SQLite asked' : 'move to SQLite cancelled');
    }
    if(b.applyTemplate && TEMPLATES[b.applyTemplate]){
      a.config = { ...newConfig(b.applyTemplate, b.tier), ver: (c.ver || 1) + 1 };
      notes.push('template ' + b.applyTemplate);
    }
    const cfg = a.config;
    if(b.tier && TIERS[b.tier] && b.tier !== cfg.tier){ cfg.tier = b.tier; notes.push('plan ' + b.tier); }
    if(b.businessType && TEMPLATES[b.businessType]) cfg.businessType = b.businessType;
    if(b.overrides && typeof b.overrides === 'object'){
      cfg.overrides = {};
      Object.keys(FEATURES).forEach(k => { if(k in b.overrides && b.overrides[k] !== null) cfg.overrides[k] = !!b.overrides[k]; });
      notes.push('features');
    }
    if(b.billing){ cfg.billing = cleanBilling(b.billing); notes.push('billing template'); }
    if(b.rules){ cfg.rules = cleanRules(b.rules); notes.push('rules'); }
    // Vendor WhatsApp message credits allotment:
    if(b.waCredits !== undefined){
      const credits = Math.max(0, Math.min(1000000, Math.round(+b.waCredits) || 0));
      a.waCredits = credits;
      a.waCreditRechargeSeq = (a.waCreditRechargeSeq || 0) + 1;
      notes.push('waCredits set ' + credits);
      regCall(this.env, '/update', { code: a.code, wa_credits: a.waCredits, wa_sent: a.waTotalSent || 0 }).catch(() => {});
    }
    if(b.addWaCredits){
      const add = Math.round(+b.addWaCredits) || 0;
      a.waCredits = Math.max(0, Math.min(1000000, (a.waCredits || 0) + add));
      a.waCreditRechargeSeq = (a.waCreditRechargeSeq || 0) + 1;
      notes.push('waCredits +' + add + ' (total ' + a.waCredits + ')');
      regCall(this.env, '/update', { code: a.code, wa_credits: a.waCredits, wa_sent: a.waTotalSent || 0 }).catch(() => {});
    }
    if(b.profile){
      ['name', 'owner', 'phone', 'email'].forEach(k => { if(b.profile[k] !== undefined) a[k] = str(b.profile[k], 100); });
      if(b.profile.gstin !== undefined){
        const g = String(b.profile.gstin || '').toUpperCase().replace(/\s/g, '');
        if(g && !/^[0-9]{2}[A-Z0-9]{13}$/.test(g)) throw new Error('GSTIN must be 15 characters (e.g. 09ABCDE1234F1Z5)');
        a.gstin = g;
      }
      notes.push('profile');
    }
    // HoReCa One plan key (features + business type) from Super Admin → Features: the shop PC picks it up by itself
    if(b.planKey){
      const k = String(b.planKey.key || '').toUpperCase().replace(/\s/g, '');
      if(!/^SETU-[A-Z2-7]{8}(-[A-Z2-7]{1,8}){14,}$/.test(k)) throw new Error('This is not a plan key');
      a.planKey = { key: k, short: str(b.planKey.short, 20), edition: str(b.planKey.edition, 20), features: (Array.isArray(b.planKey.features) ? b.planKey.features : []).map(f => str(f, 20)).slice(0, 16), business: str(b.planKey.business, 10), until: +b.planKey.until || null, at: Date.now() };
      notes.push('plan key');
    }
    // Activation key made with Keygen: the counter PC picks it up on its next sync and activates itself
    if(b.pushKey){
      const k = String(b.pushKey).toUpperCase().replace(/\s/g, '');
      if(!/^SETU-[A-Z2-7]{8}(-[A-Z2-7]{1,8}){14,}$/.test(k)) throw new Error('This is not a Setu activation key');
      if(this.meta.version){
        const d = JSON.parse(this.data()) || {};
        d.subscription = d.subscription && typeof d.subscription === 'object' ? d.subscription : {};
        d.subscription.cloudKeys = [...new Set([...(d.subscription.cloudKeys || []), k])];
        await this.prepare(d);
        this.commit(d);
      } else {
        a.pendingKeys = [...new Set([...(a.pendingKeys || []), k])];
      }
      notes.push('activation key sent');
      this.emitInboundEvent('licence_update', k, {
        key: k,
        plan: 'active',
        hotel_id: this.account.code,
        at: Date.now()
      });
    }
    // Message popup and warning / lock in the hotel's app (Library ERP style); data always stays safe
    if(b.notice !== undefined){
      const t = str(b.notice, 500);
      a.notice = t ? { t, at: Date.now() } : null;
      notes.push(t ? 'message sent' : 'message cleared');
      if(t){
        const msgId = 'msg_' + Date.now();
        this.emitInboundEvent('vendor_message', msgId, {
          id: msgId,
          title: 'Vendor Notice',
          message: t,
          priority: b.priority || 'normal',
          at: Date.now(),
          expires_at: b.expires_at || (Date.now() + 7 * 86400000)
        });
      }
    }
    if(b.lock !== undefined){
      const lv = Math.max(0, Math.min(2, +(b.lock && b.lock.lv) || 0));
      a.lock = lv ? { lv, msg: str(b.lock.msg, 300), at: Date.now() } : null;
      notes.push(['lock off', 'warning on', 'app locked'][lv]);
    }
    if(b.overrides || b.billing || b.rules || b.tier || b.applyTemplate || b.businessType) cfg.ver = (cfg.ver || 1) + 1;
    // Lost keys: a new Counter PC Sync Key (shown once) and / or a new owner first-login password
    if(b.newSyncKey){ this.issuedSyncKey = randomHex(20); a.syncHash = await sha256(this.issuedSyncKey); a.syncKey = this.issuedSyncKey; notes.push('new sync key'); }
    // Record a key the counter PC already uses (keys issued before the Super Admin could show them)
    if(b.setSyncKey){
      const k = String(b.setSyncKey).trim().toLowerCase();
      if(!/^[0-9a-f]{40}$/.test(k)) throw new Error('A Sync Key is 40 characters (0-9, a-f)');
      a.syncHash = await sha256(k); a.syncKey = k; notes.push('sync key set');
    }
    // Owner forgot the password: the vendor sets one, or "resetOwnerPassword" makes a temporary one (shown once).
    // Either way the owner must choose a new password at the next sign-in.
    if(b.resetOwnerPassword || b.ownerPassword){
      const pw = b.resetOwnerPassword ? tempPassword() : String(b.ownerPassword);
      if(ownerPwShort(pw)) throw new Error('weak password');
      await this.setOwnerPassword(pw, true);
      if(b.resetOwnerPassword) this.issuedOwnerPassword = pw;
      notes.push('owner password reset');
    }
    this.saveAccount();
    await this.refresh();
    return notes;
  }

    async ingestSyncEnvelope(env){
    if(!env || typeof env !== 'object'){
      return { status: 'rejected', error: 'INVALID_ENVELOPE_SCHEMA', op_id: 'unknown' };
    }
    const opId = String(env.op_id || '').trim();
    if(!opId || env.envelope_version !== 1 || typeof env.doc_version !== 'number' || env.doc_version <= 0 || !env.payload || typeof env.payload !== 'object' || !env.integrity || typeof env.integrity.checksum !== 'string'){
      return { status: 'rejected', error: 'INVALID_ENVELOPE_SCHEMA', op_id: opId || 'unknown' };
    }

    // Server-side tenant isolation enforcement
    const hotelId = String(env.hotel_id || '').trim().toUpperCase();
    if(hotelId !== this.account.code.toUpperCase()){
      return { status: 'rejected', error: 'HOTEL_TENANT_MISMATCH', op_id: opId };
    }

    // Checksum integrity validation
    const canonicalStr = canonicalJson(env.payload);
    const calculatedHash = await sha256(canonicalStr);
    const expectedHash = env.integrity.checksum.replace(/^sha256:/i, '').trim().toLowerCase();
    if(calculatedHash.toLowerCase() !== expectedHash){
      return { status: 'rejected', error: 'INVALID_CHECKSUM', op_id: opId };
    }

    // Deduplication / Idempotency check against sync_inbox
    const existing = this.sql.exec('SELECT op_id, checksum, status, doc_version, received_at FROM sync_inbox WHERE op_id = ?', opId).toArray()[0];
    if(existing){
      const existingHash = existing.checksum.replace(/^sha256:/i, '').trim().toLowerCase();
      if(existingHash === calculatedHash.toLowerCase()){
        // Exactly identical payload retry: return committed acknowledgment idempotently with op_id, hotel_id, and checksum
        return {
          status: 'committed',
          duplicate: true,
          op_id: opId,
          hotel_id: this.account.code,
          checksum: existing.checksum,
          doc_version: existing.doc_version,
          at: existing.received_at
        };
      }else{
        // Conflict: Different payload for existing op_id! Quarantine and reject.
        const confId = 'conf_' + randomHex(8);
        this.sql.exec(
          'INSERT INTO sync_conflicts (id, op_id, entity_key, record_id, reason, at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          confId, opId, env.event_type || 'ops', '', 'DIFFERENT_PAYLOAD_FOR_OP_ID', Date.now(), JSON.stringify(env)
        );
        return { status: 'rejected', error: 'CONFLICT_OP_ID_PAYLOAD_MISMATCH', op_id: opId };
      }
    }

    // Task 2: Validate supported business modules - reject unsupported payloads completely
    const recs = env.payload.records || {};
    const maps = env.payload.maps || {};
    const values = env.payload.values || {};

    const SUPPORTED_RECORD_MODULES = new Set(['bills', 'vouchers', 'txns', 'stock', 'stock_movements', 'moves', 'kots', 'purchases', 'orders', 'cnotes']);
    const SUPPORTED_MAP_MODULES = new Set(['tables', 'kaccha']);
    const SUPPORTED_VALUE_MODULES = new Set(['settings', 'seq', 'auth']);

    for(const k of Object.keys(recs)){
      if(!SUPPORTED_RECORD_MODULES.has(k)){
        return { status: 'rejected', error: 'UNSUPPORTED_BUSINESS_MODULE', op_id: opId, unsupported_key: k };
      }
    }
    for(const k of Object.keys(maps)){
      if(!SUPPORTED_MAP_MODULES.has(k)){
        return { status: 'rejected', error: 'UNSUPPORTED_BUSINESS_MODULE', op_id: opId, unsupported_key: k };
      }
    }
    for(const k of Object.keys(values)){
      if(!SUPPORTED_VALUE_MODULES.has(k)){
        return { status: 'rejected', error: 'UNSUPPORTED_BUSINESS_MODULE', op_id: opId, unsupported_key: k };
      }
    }

    const now = Date.now();
    let commitResult = null;

    // Task 1 & 5: Atomic Relational Ingestion inside transactionSync with Stale Overwrite Protection
    try {
      this.ctx.storage.transactionSync(() => {
        // --- Stale & Equal-Version Mutation Conflict Pre-flight Check ---
        const checkStale = (table, idCol, idVal, entityKey) => {
          if(!idVal) return;
          const rows = this.sql.exec(`SELECT doc_version FROM ${table} WHERE ${idCol} = ?`, idVal).toArray();
          const row = rows[0];
          if(row && typeof row.doc_version === 'number' && row.doc_version >= env.doc_version){
            const isSameVer = row.doc_version === env.doc_version;
            const errType = isSameVer ? 'SAME_VERSION_MUTATION_CONFLICT' : 'CONFLICT_STALE_RECORD';
            const reason = isSameVer
              ? `SAME_VERSION_CONFLICT: Record ${idVal} in ${entityKey} already exists at version ${row.doc_version}`
              : `STALE_RECORD_OVERWRITE_PREVENTED (current_version=${row.doc_version}, incoming_version=${env.doc_version})`;
            const err = new Error(reason);
            err.isConflict = true;
            err.entityKey = entityKey;
            err.recordId = idVal;
            err.reason = reason;
            err.conflictResponse = {
              status: 'rejected',
              error: errType,
              op_id: opId,
              reason: isSameVer
                ? `Record ${idVal} in ${entityKey} already exists at equal version ${row.doc_version} with differing content`
                : `Record ${idVal} in ${entityKey} is already at newer version ${row.doc_version}, cannot overwrite with older version ${env.doc_version}`
            };
            throw err;
          }
        };

        // 1. Check bills staleness
        if(recs.bills && typeof recs.bills === 'object'){
          for(const b of (recs.bills.ups || [])){
            checkStale('sync_bills', 'id', String(b.id || ''), 'bills');
          }
          for(const rmId of (recs.bills.rm || [])){
            checkStale('sync_bills', 'id', String(rmId), 'bills');
          }
        }

        // 2. Check vouchers staleness
        const vouchersRec = recs.vouchers || recs.txns;
        if(vouchersRec && typeof vouchersRec === 'object'){
          for(const v of (vouchersRec.ups || [])){
            checkStale('sync_vouchers', 'id', String(v.id || ''), 'vouchers');
          }
          for(const rmId of (vouchersRec.rm || [])){
            checkStale('sync_vouchers', 'id', String(rmId), 'vouchers');
          }
        }

        // 2b. Check credit notes staleness
        if(recs.cnotes && typeof recs.cnotes === 'object'){
          for(const c of (recs.cnotes.ups || [])){
            checkStale('sync_credit_notes', 'id', String((c && c.id) || ''), 'cnotes');
          }
        }

        // 3. Check stock & stock movements staleness
        if(recs.stock && typeof recs.stock === 'object'){
          for(const s of (recs.stock.ups || [])){
            checkStale('sync_stock_items', 'id', String(s.id || ''), 'stock');
          }
          for(const rmId of (recs.stock.rm || [])){
            checkStale('sync_stock_items', 'id', String(rmId), 'stock');
          }
        }
        const movesRec = recs.stock_movements || recs.moves;
        if(movesRec && typeof movesRec === 'object'){
          for(const sm of (movesRec.ups || [])){
            checkStale('sync_stock_movements', 'id', String(sm.id || ''), 'stock_movements');
          }
          for(const rmId of (movesRec.rm || [])){
            checkStale('sync_stock_movements', 'id', String(rmId), 'stock_movements');
          }
        }

        // 4. Check KOTs staleness
        if(recs.kots && typeof recs.kots === 'object'){
          for(const kot of (recs.kots.ups || [])){
            checkStale('sync_kots', 'id', String(kot.id || ''), 'kots');
          }
          for(const rmId of (recs.kots.rm || [])){
            checkStale('sync_kots', 'id', String(rmId), 'kots');
          }
        }

        // 5. Check purchases / orders staleness
        const purchRec = recs.purchases || recs.orders;
        if(purchRec && typeof purchRec === 'object'){
          for(const po of (purchRec.ups || [])){
            checkStale('sync_purchases', 'id', String(po.id || ''), 'purchases');
          }
          for(const rmId of (purchRec.rm || [])){
            checkStale('sync_purchases', 'id', String(rmId), 'purchases');
          }
        }

        // 6. Check tables staleness
        const tableMap = maps.tables || maps.kaccha;
        if(tableMap && typeof tableMap === 'object'){
          for(const tbl of Object.keys(tableMap.set || {})){
            checkStale('sync_table_orders', 'table_name', String(tbl), 'table_orders');
          }
          for(const tbl of (tableMap.del || [])){
            checkStale('sync_table_orders', 'table_name', String(tbl), 'table_orders');
          }
        }

        // 7. Check settings, seq, auth staleness
        if(values.settings && typeof values.settings === 'object'){
          checkStale('sync_settings', 'key', 'settings', 'settings');
        }
        if(values.seq && typeof values.seq === 'object'){
          checkStale('sync_settings', 'key', 'seq', 'seq');
        }
        if(values.auth && typeof values.auth === 'object'){
          checkStale('sync_settings', 'key', 'auth', 'auth');
        }

        // --- Mutate Business Records ---
        // 1. Bills
        if(recs.bills && typeof recs.bills === 'object'){
          for(const bill of (recs.bills.ups || [])){
            const bid = String(bill.id || '');
            if(bid){
              const bno = bill.no != null ? +bill.no : null;
              const bkot = bill.kot != null ? +bill.kot : null;
              const tbl = String(bill.table || bill.tbl || '');
              const chn = String(bill.channel || 'Dine-In');
              const mode = String(bill.mode || 'Cash');
              const total = +bill.total || 0;
              const tax = +bill.tax || 0;
              const sub = +bill.sub || 0;
              const disc = +bill.disc || 0;
              const cancelled = bill.cancelled ? 1 : 0;
              const cby = String(bill.cancelledBy || bill.cancelled_by || '');
              const bdate = String(bill.date || '');
              const btime = String(bill.time || '');
              const idem = String(bill.idemKey || ('idem_' + (bid || (tbl + '_' + bno))));

              this.sql.exec(
                `INSERT OR REPLACE INTO sync_bills (id, no, kot, table_name, channel, mode, total, tax, sub, disc, cancelled, cancelled_by, date, time, idem_key, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                bid, bno, bkot, tbl, chn, mode, total, tax, sub, disc, cancelled, cby, bdate, btime, idem, env.doc_version, now, JSON.stringify(bill)
              );

              this.sql.exec('DELETE FROM sync_bill_items WHERE bill_id = ?', bid);
              if(Array.isArray(bill.items)){
                bill.items.forEach((it, idx) => {
                  const itId = String(it.id || (bid + '_item_' + idx));
                  this.sql.exec(
                    `INSERT OR REPLACE INTO sync_bill_items (id, bill_id, mid, name, price, qty, amount, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    itId, bid, String(it.mid || ''), String(it.name || ''), +it.price || 0, +it.qty || 0, +it.amount || ((+it.price || 0) * (+it.qty || 0)), JSON.stringify(it)
                  );
                });
              }

              this.sql.exec('DELETE FROM sync_bill_payments WHERE bill_id = ?', bid);
              const pays = Array.isArray(bill.pays) ? bill.pays : (bill.mode ? [{ mode: bill.mode, amt: total }] : []);
              pays.forEach((p, idx) => {
                const pId = String(p.id || (bid + '_pay_' + idx));
                this.sql.exec(
                  `INSERT OR REPLACE INTO sync_bill_payments (id, bill_id, mode, amount, raw_json) VALUES (?, ?, ?, ?, ?)`,
                  pId, bid, String(p.mode || 'Cash'), +(p.amt ?? p.amount ?? 0), JSON.stringify(p)
                );
              });

              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'bills', ?, 'ups', ?)`, env.doc_version, bid, now);
            }
          }
          for(const rmId of (recs.bills.rm || [])){
            const srm = String(rmId);
            const actorName = (env.actor && env.actor.name) ? String(env.actor.name) : 'sync_removal_audit';
            // Financial deletion safety: NEVER physically delete bills, items, or payments!
            // Mark bill cancelled with audit metadata and retain full item/payment ledger.
            this.sql.exec(
              `UPDATE sync_bills SET cancelled = 1, cancelled_by = ?, doc_version = ?, updated_at = ? WHERE id = ?`,
              actorName, env.doc_version, now, srm
            );
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'bills', ?, 'cancel', ?)`, env.doc_version, srm, now);
          }
        }

        // 1b. Credit notes (after bills, so a bill and its credit note may arrive in one op). Validated and immutable:
        // a credit note is never edited, deleted or posted twice; anything else rejects the whole op for review.
        if(recs.cnotes && typeof recs.cnotes === 'object'){
          const cnFail = (code, rid, reason) => {
            const err = new Error(reason);
            err.isConflict = true;
            err.entityKey = 'cnotes';
            err.recordId = rid;
            err.reason = `${code}: ${reason}`;
            err.conflictResponse = { status: 'rejected', error: code, op_id: opId, record_id: rid, reason };
            throw err;
          };
          if((recs.cnotes.rm || []).length){
            cnFail('CREDIT_NOTE_IMMUTABLE', String(recs.cnotes.rm[0]), 'credit notes cannot be deleted; issue a new document instead');
          }
          const paise = v => Math.round(Number(v) * 100);
          for(const c of (recs.cnotes.ups || [])){
            const cid = String((c && c.id) || '');
            const bad = why => cnFail('INVALID_CREDIT_NOTE', cid, why);
            if(!c || typeof c !== 'object' || !cid || cid.length > 100) bad('credit note id missing or invalid');
            const billId = String(c.billId || '');
            if(!billId) bad('original bill reference (billId) missing');
            if(!/^\d{4}-\d{2}-\d{2}$/.test(String(c.date || ''))) bad('date must be YYYY-MM-DD');
            for(const f of ['taxable', 'tax', 'total']){
              if(typeof c[f] !== 'number' || !Number.isFinite(c[f]) || c[f] < 0) bad(`${f} must be a non-negative number`);
            }
            const taxableP = paise(c.taxable), taxP = paise(c.tax), totalP = paise(c.total);
            if(totalP <= 0) bad('total must be greater than zero');
            if(Math.abs(taxableP + taxP - totalP) > 1) bad('taxable + tax does not equal total');
            const refund = String(c.refund == null ? '' : c.refund);
            if(!['Cash', 'UPI', 'Card', 'none'].includes(refund)) bad(`refund must be Cash, UPI, Card or none (got "${refund.slice(0, 20)}")`);
            if(c.rate != null && !(typeof c.rate === 'number' && c.rate >= 0 && c.rate <= 100)) bad('rate must be 0..100');
            if(c.items != null && !Array.isArray(c.items)) bad('items must be a list');

            const prev = this.sql.exec('SELECT bill_id, taxable_p, tax_p, total_p, refund FROM sync_credit_notes WHERE id = ?', cid).toArray()[0];
            if(prev){
              if(prev.bill_id === billId && prev.taxable_p === taxableP && prev.tax_p === taxP && prev.total_p === totalP && prev.refund === refund) continue;
              cnFail('CREDIT_NOTE_IMMUTABLE', cid, 'a posted credit note cannot be changed');
            }
            const bill = this.sql.exec('SELECT no, total FROM sync_bills WHERE id = ?', billId).toArray()[0];
            if(bill){
              if(c.billNo != null && bill.no != null && Number(c.billNo) !== Number(bill.no)) bad(`billNo ${c.billNo} does not match bill ${billId} (no ${bill.no})`);
              const already = this.sql.exec('SELECT COALESCE(SUM(total_p), 0) AS t FROM sync_credit_notes WHERE bill_id = ?', billId).toArray()[0].t || 0;
              // The bill total is rounded to the rupee; credited lines may exceed it by less than one rupee
              if(already + totalP > paise(bill.total) + 100){
                cnFail('CREDIT_NOTE_EXCEEDS_BILL', cid, `credit notes on bill ${billId} would total ${(already + totalP) / 100}, bill total ${bill.total}`);
              }
            }
            this.sql.exec(
              `INSERT INTO sync_credit_notes (id, no, date, time, bill_id, bill_no, bill_date, gstin, channel, rate, incl, taxable_p, tax_p, total_p, refund, reason, issued_by, bill_known, doc_version, updated_at, raw_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              cid, c.no != null ? Number(c.no) : null, String(c.date), String(c.time || ''), billId, c.billNo != null ? Number(c.billNo) : null,
              String(c.billDate || ''), String(c.gstin || ''), String(c.channel || ''), c.rate != null ? Number(c.rate) : null, c.incl ? 1 : 0,
              taxableP, taxP, totalP, refund, String(c.reason || ''), String(c.by || ''), bill ? 1 : 0, env.doc_version, now, JSON.stringify(c)
            );
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'cnotes', ?, 'ups', ?)`, env.doc_version, cid, now);
          }
        }

        // 2. Vouchers & Txns
        if(vouchersRec && typeof vouchersRec === 'object'){
          for(const v of (vouchersRec.ups || [])){
            const vid = String(v.id || '');
            if(vid){
              this.sql.exec(
                `INSERT OR REPLACE INTO sync_vouchers (id, type, amount, party, mode, date, time, category, note, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                vid, String(v.type || 'Expense'), +v.amount || 0, String(v.party || ''), String(v.mode || 'Cash'), String(v.date || ''), String(v.time || ''), String(v.category || v.head || ''), String(v.note || v.desc || ''), env.doc_version, now, JSON.stringify(v)
              );
              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'vouchers', ?, 'ups', ?)`, env.doc_version, vid, now);
            }
          }
          for(const rmId of (vouchersRec.rm || [])){
            const srm = String(rmId);
            const actorRole = (env.actor && env.actor.role) ? String(env.actor.role).toLowerCase() : '';
            const actorName = (env.actor && env.actor.name) ? String(env.actor.name) : 'sync_removal_audit';
            // Voucher removal in local accounting requires manager/admin/owner authorization.
            // Unverified or unauthorized rm operations must not invent financial reversals.
            const isAuthorized = ['admin', 'manager', 'owner', 'sync'].includes(actorRole);
            if (!isAuthorized) {
              this.sql.exec(
                `INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'vouchers', ?, 'unauthorized_rm_guarded', ?)`,
                env.doc_version, srm, now
              );
              continue;
            }
            // Financial deletion safety: NEVER physically delete confirmed vouchers!
            // Mark cancelled with authorized actor audit, preserving original note and financial integrity.
            this.sql.exec(
              `UPDATE sync_vouchers SET cancelled = 1, cancelled_by = ?, doc_version = ?, updated_at = ? WHERE id = ?`,
              actorName, env.doc_version, now, srm
            );
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'vouchers', ?, 'cancel', ?)`, env.doc_version, srm, now);
          }
        }

        // 3. Stock & Stock Movements
        if(recs.stock && typeof recs.stock === 'object'){
          for(const s of (recs.stock.ups || [])){
            const sid = String(s.id || '');
            if(sid){
              this.sql.exec(
                `INSERT OR REPLACE INTO sync_stock_items (id, name, qty, unit, cost, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                sid, String(s.name || ''), +s.qty || 0, String(s.unit || ''), +s.cost || 0, env.doc_version, now, JSON.stringify(s)
              );
              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'stock', ?, 'ups', ?)`, env.doc_version, sid, now);
            }
          }
          for(const rmId of (recs.stock.rm || [])){
            const srm = String(rmId);
            this.sql.exec('DELETE FROM sync_stock_items WHERE id = ?', srm);
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'stock', ?, 'rm', ?)`, env.doc_version, srm, now);
          }
        }
        if(movesRec && typeof movesRec === 'object'){
          for(const sm of (movesRec.ups || [])){
            const smid = String(sm.id || '');
            if(smid){
              this.sql.exec(
                `INSERT OR REPLACE INTO sync_stock_movements (id, sid, name, date, time, type, qty, cost, balance_after, ref_id, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                smid, String(sm.sid || ''), String(sm.name || ''), String(sm.date || ''), String(sm.time || ''), String(sm.type || ''), +sm.qty || 0, +sm.cost || 0, +sm.balance_after || 0, String(sm.ref_id || ''), env.doc_version, now, JSON.stringify(sm)
              );
              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'stock_movements', ?, 'ups', ?)`, env.doc_version, smid, now);
            }
          }
          for(const rmId of (movesRec.rm || [])){
            const srm = String(rmId);
            // Financial deletion safety: posted stock movements are an immutable audit trail, never physically delete!
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'stock_movements', ?, 'rm_attempt_audit', ?)`, env.doc_version, srm, now);
          }
        }

        // 4. KOTs
        if(recs.kots && typeof recs.kots === 'object'){
          for(const kot of (recs.kots.ups || [])){
            const kid = String(kot.id || '');
            if(kid){
              this.sql.exec(
                `INSERT OR REPLACE INTO sync_kots (id, table_name, time, status, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                kid, String(kot.table || kot.tbl || ''), String(kot.time || ''), String(kot.status || 'active'), env.doc_version, now, JSON.stringify(kot)
              );
              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'kots', ?, 'ups', ?)`, env.doc_version, kid, now);
            }
          }
          for(const rmId of (recs.kots.rm || [])){
            const srm = String(rmId);
            this.sql.exec('DELETE FROM sync_kots WHERE id = ?', srm);
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'kots', ?, 'rm', ?)`, env.doc_version, srm, now);
          }
        }

        // 5. Purchases / Orders
        if(purchRec && typeof purchRec === 'object'){
          for(const po of (purchRec.ups || [])){
            const poid = String(po.id || '');
            if(poid){
              this.sql.exec(
                `INSERT OR REPLACE INTO sync_purchases (id, party, date, status, total, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                poid, String(po.party || ''), String(po.date || ''), String(po.status || 'received'), +(po.total ?? po.amount ?? 0), env.doc_version, now, JSON.stringify(po)
              );
              this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'purchases', ?, 'ups', ?)`, env.doc_version, poid, now);
            }
          }
          for(const rmId of (purchRec.rm || [])){
            const srm = String(rmId);
            this.sql.exec('DELETE FROM sync_purchases WHERE id = ?', srm);
            this.sql.exec(`INSERT INTO sync_change_log (version, k, rid, op, at) VALUES (?, 'purchases', ?, 'rm', ?)`, env.doc_version, srm, now);
          }
        }

        // 6. Maps (tables)
        if(tableMap && typeof tableMap === 'object'){
          for(const [tbl, tinfo] of Object.entries(tableMap.set || {})){
            this.sql.exec(
              `INSERT OR REPLACE INTO sync_table_orders (table_name, guest_name, guest_phone, pax, status, doc_version, updated_at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              String(tbl), String(tinfo?.guestName || ''), String(tinfo?.guestPhone || ''), +(tinfo?.pax || 0), String(tinfo?.status || 'occupied'), env.doc_version, now, JSON.stringify(tinfo)
            );
          }
          for(const tbl of (tableMap.del || [])){
            this.sql.exec('DELETE FROM sync_table_orders WHERE table_name = ?', String(tbl));
          }
        }

        // 7. Values (settings, seq, auth) - monotonic guards prevent older ops from overwriting newer config
        if(values.settings && typeof values.settings === 'object'){
          const curSettings = this.sql.exec("SELECT doc_version FROM sync_settings WHERE key = 'settings'").toArray()[0];
          if(!curSettings || env.doc_version > (curSettings.doc_version || 0)){
            this.sql.exec(
              `INSERT OR REPLACE INTO sync_settings (key, value, doc_version, updated_at) VALUES ('settings', ?, ?, ?)`,
              JSON.stringify(values.settings), env.doc_version, now
            );
            if(values.settings.name && values.settings.name.trim() !== this.account.name){
              this.account.name = values.settings.name.trim().slice(0, 80);
              this.kvSet('account', this.account);
            }
          }
        }
        if(values.seq && typeof values.seq === 'object'){
          const curSeq = this.sql.exec("SELECT doc_version FROM sync_settings WHERE key = 'seq'").toArray()[0];
          if(!curSeq || env.doc_version > (curSeq.doc_version || 0)){
            this.sql.exec(
              `INSERT OR REPLACE INTO sync_settings (key, value, doc_version, updated_at) VALUES ('seq', ?, ?, ?)`,
              JSON.stringify(values.seq), env.doc_version, now
            );
            if(values.seq.bill != null){
              this.sql.exec(`INSERT OR REPLACE INTO sync_checkpoints (name, value, at) VALUES ('last_bill_seq', ?, ?)`, String(values.seq.bill), now);
            }
            if(values.seq.kot != null){
              this.sql.exec(`INSERT OR REPLACE INTO sync_checkpoints (name, value, at) VALUES ('last_kot_seq', ?, ?)`, String(values.seq.kot), now);
            }
          }
        }
        if(values.auth && typeof values.auth === 'object'){
          const curAuth = this.sql.exec("SELECT doc_version FROM sync_settings WHERE key = 'auth'").toArray()[0];
          if(!curAuth || env.doc_version > (curAuth.doc_version || 0)){
            const safeAuth = {};
            for(const [ak, av] of Object.entries(values.auth)){
              const lower = ak.toLowerCase();
              if(!lower.includes('pass') && !lower.includes('pin') && !lower.includes('secret') && !lower.includes('token') && !lower.includes('hash')){
                safeAuth[ak] = av;
              }
            }
            this.sql.exec(
              `INSERT OR REPLACE INTO sync_settings (key, value, doc_version, updated_at) VALUES ('auth', ?, ?, ?)`,
              JSON.stringify(safeAuth), env.doc_version, now
            );
          }
        }

        // 8. Record to sync_inbox
        const actorStr = typeof env.actor === 'object' ? JSON.stringify(env.actor) : String(env.actor || '');
        this.sql.exec(
          `INSERT INTO sync_inbox (op_id, hotel_id, device_id, doc_version, timestamp, event_type, checksum, actor, received_at, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          opId, this.account.code, String(env.device_id || 'counter'), env.doc_version, env.timestamp || now, String(env.event_type || 'ops'), env.integrity.checksum, actorStr, now, 'committed', ''
        );

        // 9. Checkpoints - strictly monotonic, older operations must never lower cloud checkpoints
        const curVerRow = this.sql.exec("SELECT value FROM sync_checkpoints WHERE name = 'latest_doc_version'").toArray()[0];
        const curVer = curVerRow ? parseInt(curVerRow.value, 10) || 0 : 0;
        if(env.doc_version > curVer){
          this.sql.exec(`INSERT OR REPLACE INTO sync_checkpoints (name, value, at) VALUES ('latest_doc_version', ?, ?)`, String(env.doc_version), now);
          this.sql.exec(`INSERT OR REPLACE INTO sync_checkpoints (name, value, at) VALUES ('last_sync_op_id', ?, ?)`, opId, now);
        }
        if(env.doc_version > (this.meta.version || 0)){
          this.meta.version = env.doc_version;
          this.meta.savedAt = now;
          this.kvSet('meta', this.meta);
        }

        commitResult = {
          status: 'committed',
          op_id: opId,
          hotel_id: this.account.code,
          checksum: env.integrity.checksum,
          doc_version: env.doc_version,
          at: now,
          // duplicate omitted on initial commit
        };
      });
    } catch(err) {
      if(err && err.isConflict){
        try {
          const confId = 'conf_' + randomHex(8);
          this.sql.exec(
            'INSERT INTO sync_conflicts (id, op_id, entity_key, record_id, reason, at, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
            confId, opId, err.entityKey || 'ops', String(err.recordId || ''), err.reason || 'CONFLICT_STALE_RECORD', Date.now(), JSON.stringify(env)
          );
        } catch(e){}
        return err.conflictResponse;
      }
      return {
        status: 'rejected',
        error: 'TRANSACTION_ABORTED',
        op_id: opId,
        message: err.message || String(err)
      };
    }

    return commitResult;
  }

  async handleSyncOps(b){
    const batch = Array.isArray(b.batch) ? b.batch : (Array.isArray(b.ops) ? b.ops : (b.envelope ? [b.envelope] : (b.op_id ? [b] : null)));
    if(!batch || !Array.isArray(batch) || batch.length === 0){
      return json(400, { error: 'bad request: batch or envelope required' });
    }
    if(batch.length > 500){
      return json(413, { error: 'batch size exceeds maximum limit of 500 operations' });
    }

    const results = {};
    for(const env of batch){
      results[env?.op_id || 'unknown'] = await this.ingestSyncEnvelope(env);
    }

    const isSingle = !Array.isArray(b.batch) && !Array.isArray(b.ops) && (b.envelope || b.op_id);
    if(isSingle){
      const res = results[batch[0]?.op_id || 'unknown'];
      if(res && res.status === 'rejected'){
        if(res.error === 'CONFLICT_OP_ID_PAYLOAD_MISMATCH' || res.error === 'CONFLICT_STALE_RECORD' || res.error === 'SAME_VERSION_MUTATION_CONFLICT') return json(409, { ok: false, error: res.error, results });
        if(res.error === 'HOTEL_TENANT_MISMATCH') return json(403, { ok: false, error: res.error, results });
        if(res.error === 'UNSUPPORTED_BUSINESS_MODULE') return json(422, { ok: false, error: res.error, results });
        if(res.error === 'INVALID_CHECKSUM' || res.error === 'INVALID_ENVELOPE_SCHEMA') return json(400, { ok: false, error: res.error, results });
        return json(400, { ok: false, error: res.error, results });
      }
    }

    return json(200, {
      ok: true,
      hotel: this.account.code,
      processed: batch.length,
      results
    });
  }

  getReportData(subpath, url, role){
    const now = Date.now();

    const parseDateRange = (col = 'date') => {
      const from = url.searchParams.get('from') || url.searchParams.get('date') || '';
      const to = url.searchParams.get('to') || url.searchParams.get('date') || '';
      const clauses = [];
      const params = [];
      if(from){
        clauses.push(`${col} >= ?`);
        params.push(from);
      }
      if(to){
        clauses.push(`${col} <= ?`);
        params.push(to);
      }
      const whereSql = clauses.length ? ' AND ' + clauses.join(' AND ') : '';
      return { from, to, clauses, whereSql, params };
    };
    // Credit notes in the requested date range (credit-note date). Counted only while the original bill is not cancelled.
    const creditNoteTotals = () => {
      const r = parseDateRange('c.date');
      const w = r.clauses.length ? ' AND ' + r.clauses.join(' AND ') : '';
      const live = this.sql.exec(
        `SELECT COUNT(*) AS count, COALESCE(SUM(c.total_p), 0) AS total_p, COALESCE(SUM(c.taxable_p), 0) AS taxable_p,
                COALESCE(SUM(c.tax_p), 0) AS tax_p, COALESCE(SUM(CASE WHEN c.refund <> 'none' THEN c.total_p ELSE 0 END), 0) AS refunded_p
         FROM sync_credit_notes c LEFT JOIN sync_bills b ON b.id = c.bill_id WHERE COALESCE(b.cancelled, 0) = 0 ${w}`, ...r.params).toArray()[0] || {};
      const dead = this.sql.exec(
        `SELECT COUNT(*) AS count, COALESCE(SUM(c.total_p), 0) AS total_p
         FROM sync_credit_notes c JOIN sync_bills b ON b.id = c.bill_id WHERE b.cancelled = 1 ${w}`, ...r.params).toArray()[0] || {};
      return { count: live.count || 0, total_p: live.total_p || 0, taxable_p: live.taxable_p || 0, tax_p: live.tax_p || 0,
        refunded_p: live.refunded_p || 0, adjusted_p: (live.total_p || 0) - (live.refunded_p || 0),
        on_cancelled_count: dead.count || 0, on_cancelled_p: dead.total_p || 0 };
    };

    const limit = Math.min(500, Math.max(1, +(url.searchParams.get('limit') || 50)));
    const offset = Math.max(0, +(url.searchParams.get('offset') || 0));

    // 1. Status & Freshness Monitoring
    if(subpath === 'status' || subpath === ''){
      const curVerRow = this.sql.exec("SELECT value FROM sync_checkpoints WHERE name = 'latest_doc_version'").toArray()[0];
      const curVer = curVerRow ? parseInt(curVerRow.value, 10) || 0 : (this.meta.version || 0);
      const lastOpRow = this.sql.exec("SELECT value FROM sync_checkpoints WHERE name = 'last_sync_op_id'").toArray()[0];
      const lastOp = lastOpRow?.value || '';

      const lastInbox = this.sql.exec('SELECT status, received_at FROM sync_inbox ORDER BY received_at DESC LIMIT 1').toArray()[0];
      // A JSON counter saves whole copies (no sync inbox): its last save counts too
      const docAt = this.account.counterSaveAt || null;
      const lastSyncAt = lastInbox ? Math.max(lastInbox.received_at, docAt || 0) : docAt;
      // No Main Counter PC at all (website / phones only): nothing to wait for, no warning
      const cloudOnly = this.account.plan !== 'counter' && !lastInbox && !docAt && !(this.account.waRelay && this.account.waRelay.at) && !this.account.sqliteCounter;
      const freshnessSeconds = lastSyncAt !== null ? Math.max(0, Math.floor((now - lastSyncAt) / 1000)) : null;

      const unresolvedConflicts = this.sql.exec('SELECT COUNT(*) AS c FROM sync_conflicts WHERE resolved = 0').toArray()[0]?.c || 0;
      const totalConflicts = this.sql.exec('SELECT COUNT(*) AS c FROM sync_conflicts').toArray()[0]?.c || 0;

      let syncStatus = 'unknown';
      let warning = null;
      let isStale = false;

      if(lastSyncAt === null){
        syncStatus = 'never_synced';
        // No Main Counter PC at all (website / phones only): the state stays "never_synced" but there is nothing
        // to warn about, so Reports shows no red banner (BUG-0042)
        isStale = !cloudOnly;
        warning = cloudOnly ? null : 'Hotel counter has never synchronized data with the cloud.';
      } else if(lastInbox && lastInbox.received_at >= (docAt || 0) && (lastInbox.status === 'rejected' || lastInbox.status === 'failed')){
        syncStatus = 'failed';
        isStale = true;
        warning = 'Latest counter synchronization failed or was rejected.';
      } else if(unresolvedConflicts > 0){
        syncStatus = 'conflicted';
        isStale = freshnessSeconds > 900;
        warning = `${unresolvedConflicts} unresolved synchronization conflict(s) detected.`;
      } else if(freshnessSeconds > 900){
        syncStatus = 'delayed';
        isStale = true;
        warning = `Cloud data may be lagging. Local counter has not synchronized in ${Math.round(freshnessSeconds / 60)} minutes.`;
      } else {
        syncStatus = 'fresh';
        isStale = false;
        warning = null;
      }

      const billsCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_bills WHERE cancelled = 0').toArray()[0]?.c || 0;
      const cancelledBillsCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_bills WHERE cancelled = 1').toArray()[0]?.c || 0;
      const vouchersCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_vouchers WHERE cancelled = 0').toArray()[0]?.c || 0;
      const stockCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_stock_items').toArray()[0]?.c || 0;
      const inboxCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_inbox').toArray()[0]?.c || 0;

      return {
        ok: true,
        hotel: { code: this.account.code, name: this.account.name, owner: this.account.owner || '' },
        sync_status: syncStatus,
        has_counter: !cloudOnly,
        latest_doc_version: curVer,
        last_sync_op_id: lastOp,
        last_sync_at: lastSyncAt,
        freshness_seconds: freshnessSeconds,
        is_stale: isStale,
        warning,
        unresolved_conflicts: unresolvedConflicts,
        total_conflicts_recorded: totalConflicts,
        counts: {
          active_bills: billsCount,
          cancelled_bills: cancelledBillsCount,
          active_vouchers: vouchersCount,
          stock_items: stockCount,
          inbox_ops: inboxCount
        }
      };
    }

    // 2. Sales Report
    if(subpath === 'sales'){
      const range = parseDateRange('date');
      const activeRow = this.sql.exec(
        `SELECT COUNT(*) AS bill_count,
                COALESCE(SUM(CAST(ROUND(total * 100) AS INTEGER)), 0) AS gross_sales_p,
                COALESCE(SUM(CAST(ROUND(COALESCE(json_extract(raw_json, '$.taxable'), sub - COALESCE(disc, 0)) * 100) AS INTEGER)), 0) AS net_taxable_p,
                COALESCE(SUM(CAST(ROUND(tax * 100) AS INTEGER)), 0) AS total_tax_p,
                COALESCE(SUM(CAST(ROUND(disc * 100) AS INTEGER)), 0) AS total_discount_p
         FROM sync_bills WHERE cancelled = 0 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || {};

      const cancRow = this.sql.exec(
        `SELECT COUNT(*) AS cancelled_bill_count,
                COALESCE(SUM(CAST(ROUND(total * 100) AS INTEGER)), 0) AS cancelled_amount_p
         FROM sync_bills WHERE cancelled = 1 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || {};

      const cn = creditNoteTotals();

      const totalDaysRow = this.sql.exec(
        `SELECT COUNT(DISTINCT date) AS c FROM sync_bills WHERE cancelled = 0 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || { c: 0 };

      const dailyRows = this.sql.exec(
        `SELECT date, COUNT(*) AS bill_count,
                COALESCE(SUM(CAST(ROUND(total * 100) AS INTEGER)), 0) AS gross_sales_p,
                COALESCE(SUM(CAST(ROUND(COALESCE(json_extract(raw_json, '$.taxable'), sub - COALESCE(disc, 0)) * 100) AS INTEGER)), 0) AS net_taxable_p,
                COALESCE(SUM(CAST(ROUND(tax * 100) AS INTEGER)), 0) AS tax_p,
                COALESCE(SUM(CAST(ROUND(disc * 100) AS INTEGER)), 0) AS discount_p
         FROM sync_bills WHERE cancelled = 0 ${range.whereSql} GROUP BY date ORDER BY date ASC LIMIT ? OFFSET ?`,
        ...range.params, limit, offset
      ).toArray();

      return {
        ok: true,
        hotel: this.account.code,
        from: range.from || null,
        to: range.to || null,
        summary: {
          bill_count: activeRow.bill_count || 0,
          gross_sales: (activeRow.gross_sales_p || 0) / 100,
          gross_sales_p: activeRow.gross_sales_p || 0,
          net_taxable: (activeRow.net_taxable_p || 0) / 100,
          net_taxable_p: activeRow.net_taxable_p || 0,
          total_tax: (activeRow.total_tax_p || 0) / 100,
          total_tax_p: activeRow.total_tax_p || 0,
          total_discount: (activeRow.total_discount_p || 0) / 100,
          total_discount_p: activeRow.total_discount_p || 0,
          cancelled_bill_count: cancRow.cancelled_bill_count || 0,
          cancelled_amount: (cancRow.cancelled_amount_p || 0) / 100,
          cancelled_amount_p: cancRow.cancelled_amount_p || 0,
          // Credit notes (returns / price reductions) by credit-note date: deducted from sales, not a payment mode
          credit_note_count: cn.count,
          credit_note_total_p: cn.total_p,
          credit_note_taxable_p: cn.taxable_p,
          credit_note_tax_p: cn.tax_p,
          credit_note_refunded_p: cn.refunded_p,
          credit_note_adjusted_p: cn.adjusted_p,
          net_sales_after_credit_notes_p: (activeRow.gross_sales_p || 0) - cn.total_p,
          // A credit note on a bill that was later cancelled is not deducted again (the cancellation removed the bill)
          credit_notes_on_cancelled_bills: cn.on_cancelled_count,
          credit_notes_on_cancelled_bills_p: cn.on_cancelled_p
        },
        daily: dailyRows.map(r => ({
          date: r.date,
          bill_count: r.bill_count,
          gross_sales: (r.gross_sales_p || 0) / 100,
          gross_sales_p: r.gross_sales_p || 0,
          net_taxable: (r.net_taxable_p || 0) / 100,
          net_taxable_p: r.net_taxable_p || 0,
          tax: (r.tax_p || 0) / 100,
          tax_p: r.tax_p || 0,
          discount: (r.discount_p || 0) / 100,
          discount_p: r.discount_p || 0
        })),
        pagination: { limit, offset, total_days: totalDaysRow.c || 0 }
      };
    }

    // 3. Payments Collections Report (Credit separated from actual collected money)
    if(subpath === 'payments'){
      const range = parseDateRange('b.date');
      const bWhere = range.clauses.length ? ' AND ' + range.clauses.join(' AND ') : '';
      const rows = this.sql.exec(
        `SELECT p.mode, COUNT(*) AS txn_count,
                COALESCE(SUM(CAST(ROUND(p.amount * 100) AS INTEGER)), 0) AS total_amount_p
         FROM sync_bill_payments p JOIN sync_bills b ON p.bill_id = b.id
         WHERE b.cancelled = 0 ${bWhere}
         GROUP BY p.mode
         ORDER BY total_amount_p DESC`,
        ...range.params
      ).toArray();

      const paymentsMap = {};
      const paymentsMapP = {};
      let totalCollectedP = 0;
      let creditReceivablesP = 0;

      for(const r of rows){
        const mode = r.mode || 'Cash';
        const amtP = r.total_amount_p || 0;
        const isCredit = mode.toLowerCase() === 'credit';

        paymentsMap[mode] = amtP / 100;
        paymentsMapP[mode] = amtP;

        if(isCredit){
          creditReceivablesP += amtP;
        } else {
          totalCollectedP += amtP;
        }
      }

      return {
        ok: true,
        hotel: this.account.code,
        from: range.from || null,
        to: range.to || null,
        total_collected: totalCollectedP / 100,
        total_collected_p: totalCollectedP,
        credit_sales: creditReceivablesP / 100,
        credit_sales_p: creditReceivablesP,
        payments: paymentsMap,
        payments_p: paymentsMapP,
        breakdown: rows.map(r => ({
          mode: r.mode,
          txn_count: r.txn_count,
          amount: (r.total_amount_p || 0) / 100,
          amount_p: r.total_amount_p || 0,
          is_collection: r.mode.toLowerCase() !== 'credit'
        }))
      };
    }

    // 4. GST Summary Report
    // Taxable value = the bill's own `taxable` (after discount; net of GST for inclusive prices), as on the counter's
    // GST report (TD-0014). Older rows without it fall back to sub - disc. Read from raw_json: no migration needed.
    if(subpath === 'gst'){
      const range = parseDateRange('b.date');
      const bWhere = range.clauses.length ? ' AND ' + range.clauses.join(' AND ') : '';
      const totalRow = this.sql.exec(
        `SELECT COUNT(*) AS bill_count,
                COALESCE(SUM(CAST(ROUND(COALESCE(json_extract(b.raw_json, '$.taxable'), b.sub - COALESCE(b.disc, 0)) * 100) AS INTEGER)), 0) AS taxable_amount_p,
                COALESCE(SUM(CAST(ROUND(b.tax * 100) AS INTEGER)), 0) AS gst_amount_p,
                COALESCE(SUM(CAST(ROUND(b.total * 100) AS INTEGER)), 0) AS gross_amount_p
         FROM sync_bills b WHERE b.cancelled = 0 ${bWhere}`,
        ...range.params
      ).toArray()[0] || {};

      const gcn = creditNoteTotals();
      const totalDaysRow = this.sql.exec(
        `SELECT COUNT(DISTINCT b.date) AS c FROM sync_bills b WHERE b.cancelled = 0 ${bWhere}`,
        ...range.params
      ).toArray()[0] || { c: 0 };

      const dailyRows = this.sql.exec(
        `SELECT b.date, COUNT(*) AS bill_count,
                COALESCE(SUM(CAST(ROUND(COALESCE(json_extract(b.raw_json, '$.taxable'), b.sub - COALESCE(b.disc, 0)) * 100) AS INTEGER)), 0) AS taxable_amount_p,
                COALESCE(SUM(CAST(ROUND(b.tax * 100) AS INTEGER)), 0) AS gst_amount_p,
                COALESCE(SUM(CAST(ROUND(b.total * 100) AS INTEGER)), 0) AS gross_amount_p
         FROM sync_bills b WHERE b.cancelled = 0 ${bWhere} GROUP BY b.date ORDER BY b.date ASC LIMIT ? OFFSET ?`,
        ...range.params, limit, offset
      ).toArray();

      return {
        ok: true,
        hotel: this.account.code,
        from: range.from || null,
        to: range.to || null,
        summary: {
          bill_count: totalRow.bill_count || 0,
          total_taxable: (totalRow.taxable_amount_p || 0) / 100,
          total_taxable_p: totalRow.taxable_amount_p || 0,
          total_gst: (totalRow.gst_amount_p || 0) / 100,
          total_gst_p: totalRow.gst_amount_p || 0,
          gross_revenue: (totalRow.gross_amount_p || 0) / 100,
          gross_revenue_p: totalRow.gross_amount_p || 0,
          credit_note_count: gcn.count,
          credit_note_taxable_p: gcn.taxable_p,
          credit_note_gst_p: gcn.tax_p,
          net_gst_after_credit_notes_p: (totalRow.gst_amount_p || 0) - gcn.tax_p
        },
        by_date: dailyRows.map(r => ({
          date: r.date,
          bill_count: r.bill_count,
          taxable_amount: (r.taxable_amount_p || 0) / 100,
          taxable_amount_p: r.taxable_amount_p || 0,
          gst_amount: (r.gst_amount_p || 0) / 100,
          gst_amount_p: r.gst_amount_p || 0,
          gross_amount: (r.gross_amount_p || 0) / 100,
          gross_amount_p: r.gross_amount_p || 0
        })),
        pagination: { limit, offset, total_days: totalDaysRow.c || 0 }
      };
    }

    // 4b. Credit Notes Register (Phase 3.5e)
    if(subpath === 'credit-notes'){
      const r = parseDateRange('c.date');
      const w = r.clauses.length ? ' AND ' + r.clauses.join(' AND ') : '';
      const rows = this.sql.exec(
        `SELECT c.id, c.no, c.date, c.time, c.bill_id, c.bill_no, c.bill_date, c.gstin, c.channel, c.rate, c.taxable_p, c.tax_p, c.total_p,
                c.refund, c.reason, c.issued_by, c.bill_known, COALESCE(b.cancelled, 0) AS bill_cancelled
         FROM sync_credit_notes c LEFT JOIN sync_bills b ON b.id = c.bill_id WHERE 1 = 1 ${w}
         ORDER BY c.date DESC, c.no DESC LIMIT ? OFFSET ?`, ...r.params, limit, offset).toArray();
      const unlinked = this.sql.exec(
        `SELECT COUNT(*) AS n FROM sync_credit_notes c LEFT JOIN sync_bills b ON b.id = c.bill_id WHERE b.id IS NULL ${w}`, ...r.params).toArray()[0] || {};
      return {
        ok: true,
        hotel: this.account.code,
        from: r.from || null,
        to: r.to || null,
        summary: { ...creditNoteTotals(), original_bill_not_in_cloud: unlinked.n || 0 },
        credit_notes: rows.map(x => ({ ...x, total: x.total_p / 100, bill_known: !!x.bill_known, bill_cancelled: !!x.bill_cancelled })),
        pagination: { limit, offset }
      };
    }

    // 5. Cancellations Audit Report
    if(subpath === 'cancellations'){
      const range = parseDateRange('date');
      const summaryRow = this.sql.exec(
        `SELECT COUNT(*) AS c,
                COALESCE(SUM(CAST(ROUND(total * 100) AS INTEGER)), 0) AS total_amount_p
         FROM sync_bills WHERE cancelled = 1 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || {};

      const listRows = this.sql.exec(
        `SELECT id, no, table_name, total, sub, tax, date, time, cancelled_by, updated_at
         FROM sync_bills WHERE cancelled = 1 ${range.whereSql} ORDER BY date DESC, time DESC, id DESC LIMIT ? OFFSET ?`,
        ...range.params, limit, offset
      ).toArray();

      return {
        ok: true,
        hotel: this.account.code,
        from: range.from || null,
        to: range.to || null,
        summary: {
          cancelled_bill_count: summaryRow.c || 0,
          total_cancelled_amount: (summaryRow.total_amount_p || 0) / 100,
          total_cancelled_amount_p: summaryRow.total_amount_p || 0
        },
        cancellations: listRows.map(r => ({
          id: r.id,
          no: r.no,
          table: r.table_name,
          total: Math.round((r.total || 0) * 100) / 100,
          total_p: Math.round((r.total || 0) * 100),
          sub: Math.round((r.sub || 0) * 100) / 100,
          tax: Math.round((r.tax || 0) * 100) / 100,
          date: r.date,
          time: r.time,
          cancelled_by: r.cancelled_by || 'Unknown',
          cancelled_at: r.updated_at
        })),
        pagination: { limit, offset, total: summaryRow.c || 0 }
      };
    }

    // 6. Expenses & Purchases Report
    if(subpath === 'expenses'){
      const range = parseDateRange('date');
      const typeParam = url.searchParams.get('type') || '';
      // Refunds paid against credit notes are not expenses (the credit note already reduced sales); listed separately
      const notRefund = " AND COALESCE(json_extract(raw_json, '$.head'), '') <> 'Customer Refund'";
      const typeClause = (typeParam ? ' AND type = ?' : '') + notRefund;
      const queryParams = typeParam ? [...range.params, typeParam] : range.params;

      const typeRows = this.sql.exec(
        `SELECT type, COUNT(*) AS count,
                COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS total_amount_p
         FROM sync_vouchers WHERE cancelled = 0 ${range.whereSql}${typeClause}
         GROUP BY type ORDER BY total_amount_p DESC`,
        ...queryParams
      ).toArray();

      const catRows = this.sql.exec(
        `SELECT COALESCE(NULLIF(category, ''), json_extract(raw_json, '$.head'), '') AS category, COUNT(*) AS count,
                COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS total_amount_p
         FROM sync_vouchers WHERE cancelled = 0 ${range.whereSql}${typeClause}
         GROUP BY 1 ORDER BY total_amount_p DESC`,
        ...queryParams
      ).toArray();

      const purchRow = this.sql.exec(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(CAST(ROUND(total * 100) AS INTEGER)), 0) AS total_purchases_p
         FROM sync_purchases WHERE 1=1 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || {};

      const totalVouchersRow = this.sql.exec(
        `SELECT COUNT(*) AS c FROM sync_vouchers WHERE cancelled = 0 ${range.whereSql}${typeClause}`,
        ...queryParams
      ).toArray()[0] || { c: 0 };

      const voucherRows = this.sql.exec(
        `SELECT id, type, amount, party, mode, date, time, category, note, doc_version, updated_at
         FROM sync_vouchers WHERE cancelled = 0 ${range.whereSql}${typeClause}
         ORDER BY date DESC, time DESC, id DESC LIMIT ? OFFSET ?`,
        ...queryParams, limit, offset
      ).toArray();

      return {
        ok: true,
        hotel: this.account.code,
        from: range.from || null,
        to: range.to || null,
        by_type: typeRows.map(r => ({
          type: r.type,
          count: r.count,
          total: (r.total_amount_p || 0) / 100,
          total_p: r.total_amount_p || 0
        })),
        by_category: catRows.map(r => ({
          category: r.category || 'General',
          count: r.count,
          total: (r.total_amount_p || 0) / 100,
          total_p: r.total_amount_p || 0
        })),
        credit_note_refunds: (() => {
          const x = this.sql.exec(
            `SELECT COUNT(*) AS count, COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS total_p FROM sync_vouchers
             WHERE cancelled = 0 AND json_extract(raw_json, '$.head') = 'Customer Refund' ${range.whereSql}`, ...range.params).toArray()[0] || {};
          return { count: x.count || 0, total: (x.total_p || 0) / 100, total_p: x.total_p || 0 };
        })(),
        purchases_summary: {
          count: purchRow.count || 0,
          total: (purchRow.total_purchases_p || 0) / 100,
          total_p: purchRow.total_purchases_p || 0
        },
        vouchers: voucherRows.map(v => ({
          id: v.id,
          type: v.type,
          amount: Math.round((v.amount || 0) * 100) / 100,
          amount_p: Math.round((v.amount || 0) * 100),
          party: v.party,
          mode: v.mode,
          date: v.date,
          time: v.time,
          category: v.category,
          note: v.note,
          updated_at: v.updated_at
        })),
        pagination: { limit, offset, total: totalVouchersRow.c || 0 }
      };
    }

    // 7. Stock Inventory & Valuation Report
    if(subpath === 'stock'){
      const range = parseDateRange('date');
      const summaryRow = this.sql.exec(
        `SELECT COUNT(*) AS item_count,
                COALESCE(SUM(CAST(ROUND(qty * cost * 100) AS INTEGER)), 0) AS total_valuation_p,
                COALESCE(SUM(qty), 0) AS total_qty
         FROM sync_stock_items`
      ).toArray()[0] || {};

      const itemRows = this.sql.exec(
        `SELECT id, name, qty, unit, cost,
                CAST(ROUND(qty * cost * 100) AS INTEGER) AS valuation_p,
                doc_version, updated_at
         FROM sync_stock_items ORDER BY name ASC LIMIT ? OFFSET ?`,
        limit, offset
      ).toArray();

      const totalMoveRow = this.sql.exec(
        `SELECT COUNT(*) AS c FROM sync_stock_movements WHERE 1=1 ${range.whereSql}`,
        ...range.params
      ).toArray()[0] || { c: 0 };

      const moveRows = this.sql.exec(
        `SELECT id, sid, name, date, time, type, qty, cost, balance_after, ref_id, doc_version, updated_at
         FROM sync_stock_movements WHERE 1=1 ${range.whereSql} ORDER BY date DESC, time DESC, id DESC LIMIT ? OFFSET ?`,
        ...range.params, limit, offset
      ).toArray();

      return {
        ok: true,
        hotel: this.account.code,
        summary: {
          item_count: summaryRow.item_count || 0,
          total_valuation: (summaryRow.total_valuation_p || 0) / 100,
          total_valuation_p: summaryRow.total_valuation_p || 0,
          total_qty: Math.round((summaryRow.total_qty || 0) * 100) / 100
        },
        items: itemRows.map(it => ({
          id: it.id,
          name: it.name,
          qty: it.qty,
          unit: it.unit,
          cost: it.cost,
          valuation: (it.valuation_p || 0) / 100,
          valuation_p: it.valuation_p || 0,
          updated_at: it.updated_at
        })),
        recent_movements: moveRows.map(m => ({
          id: m.id,
          sid: m.sid,
          name: m.name,
          date: m.date,
          time: m.time,
          type: m.type,
          qty: m.qty,
          cost: m.cost,
          balance_after: m.balance_after,
          ref_id: m.ref_id
        })),
        pagination: { limit, offset, total_items: summaryRow.item_count || 0, total_movements: totalMoveRow.c || 0 }
      };
    }

    // 8. Day Book (Exact integer paise calculation)
    if(subpath === 'daybook'){
      const range = parseDateRange('b.date');
      const bWhere = range.clauses.length ? ' AND ' + range.clauses.join(' AND ') : '';
      
      const billPays = this.sql.exec(
        `SELECT p.mode,
                COALESCE(SUM(CAST(ROUND(p.amount * 100) AS INTEGER)), 0) AS total_p
         FROM sync_bill_payments p JOIN sync_bills b ON p.bill_id = b.id
         WHERE b.cancelled = 0 ${bWhere}
         GROUP BY p.mode`,
        ...range.params
      ).toArray();

      const vRange = parseDateRange('date');
      const receiptVouchers = this.sql.exec(
        `SELECT mode,
                COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS total_p
         FROM sync_vouchers
         WHERE cancelled = 0 AND type = 'Receipt' ${vRange.whereSql}
         GROUP BY mode`,
        ...vRange.params
      ).toArray();

      const expenseVouchers = this.sql.exec(
        `SELECT type, mode,
                COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS total_p
         FROM sync_vouchers
         WHERE cancelled = 0 AND type IN ('Expense', 'Purchase') ${vRange.whereSql}
         GROUP BY type, mode`,
        ...vRange.params
      ).toArray();

      const isCash = (m) => String(m || '').toLowerCase() === 'cash';
      const isBank = (m) => {
        const lower = String(m || '').toLowerCase();
        return lower === 'upi' || lower === 'card' || lower === 'bank' || lower === 'digital' || lower === 'online';
      };
      const isCredit = (m) => String(m || '').toLowerCase() === 'credit';

      let cashInflowP = 0, cashOutflowP = 0;
      let bankInflowP = 0, bankOutflowP = 0;
      let creditSalesP = 0, creditPurchasesP = 0;

      for(const bp of billPays){
        const amtP = bp.total_p || 0;
        if(isCash(bp.mode)) cashInflowP += amtP;
        else if(isBank(bp.mode)) bankInflowP += amtP;
        else if(isCredit(bp.mode)) creditSalesP += amtP;
        else bankInflowP += amtP;
      }

      for(const rv of receiptVouchers){
        const amtP = rv.total_p || 0;
        if(isCash(rv.mode)) cashInflowP += amtP;
        else bankInflowP += amtP;
      }

      for(const ev of expenseVouchers){
        const amtP = ev.total_p || 0;
        if(isCredit(ev.mode) && ev.type === 'Purchase'){
          creditPurchasesP += amtP;
        } else if(isCash(ev.mode)){
          cashOutflowP += amtP;
        } else if(isBank(ev.mode)){
          bankOutflowP += amtP;
        } else {
          bankOutflowP += amtP;
        }
      }

      return {
        ok: true,
        hotel: this.account.code,
        from: vRange.from || null,
        to: vRange.to || null,
        cash_book: {
          inflows: cashInflowP / 100,
          inflows_p: cashInflowP,
          outflows: cashOutflowP / 100,
          outflows_p: cashOutflowP,
          net_cash: (cashInflowP - cashOutflowP) / 100,
          net_cash_p: cashInflowP - cashOutflowP
        },
        bank_book: {
          inflows: bankInflowP / 100,
          inflows_p: bankInflowP,
          outflows: bankOutflowP / 100,
          outflows_p: bankOutflowP,
          net_bank: (bankInflowP - bankOutflowP) / 100,
          net_bank_p: bankInflowP - bankOutflowP
        },
        credit_book: {
          receivables_generated: creditSalesP / 100,
          receivables_generated_p: creditSalesP,
          payables_generated: creditPurchasesP / 100,
          payables_generated_p: creditPurchasesP,
          net_movement: (creditSalesP - creditPurchasesP) / 100,
          net_movement_p: creditSalesP - creditPurchasesP
        }
      };
    }

    // 9. Consolidated Owner Dashboard
    if(subpath === 'dashboard'){
      const st = this.getReportData('status', url, role);
      const sl = this.getReportData('sales', url, role);
      const py = this.getReportData('payments', url, role);
      const db = this.getReportData('daybook', url, role);

      return {
        ok: true,
        hotel: { code: this.account.code, name: this.account.name, owner: this.account.owner || '' },
        status: st,
        sales: sl.summary,
        payments: py,
        daybook: db
      };
    }

    return null;
  }

  handleReports(path, url, role){
    const subpath = path.replace(/^\/api\/reports\/?/, '').split('/')[0];
    const data = this.getReportData(subpath, url, role);
    if(!data) return json(404, { error: 'Unknown report type: ' + path });
    return json(200, data);
  }

    async fetch(request){
    const url = new URL(request.url), path = url.pathname, method = request.method;
    // Always consume the body first: answering a POST before reading it breaks the connection
    const text = method === 'POST' ? await request.text() : '';
    const body = () => { try{ return JSON.parse(text || '{}'); }catch(e){ return {}; } };

    // ----- internal calls from the Worker (never reachable from outside: only /api/* is forwarded) -----
    if(path === '/internal/create'){
      if(this.account) return json(409, { error: 'exists' });
      const b = body();
      const syncKey = randomHex(20);
      this.account = { code: b.code, name: b.name, owner: b.owner, phone: b.phone, email: b.email, installId: b.installId || b.counterId || '',
        ...(b.lifetime ? { lifetime: true } : {}),
        created: Date.now(), paidUntil: b.paidUntil, status: b.status || 'trial', plan: b.plan || 'trial',
        syncHash: await sha256(syncKey), syncKey, pendingKeys: [], config: newConfig(b.businessType, b.tier),
        ...(b.password ? { ownerHash2: await SEC.hashSecret(b.password), initialDays: b.days } : {}),
        ...(b.mustChange ? { mustChange: true } : {}) };
      let trialKey = '';
      if(b.installId && !b.noKey){
        trialKey = await makeLicenseKey(this.env, b.installId, b.days);
        this.sql.exec('INSERT INTO payment (id, plan, days, amount, at, lic) VALUES (?, ?, ?, 0, ?, ?)', 'trial', 'trial', b.days, Date.now(), trialKey);
      } else {
        this.sql.exec('INSERT INTO payment (id, plan, days, amount, at, lic) VALUES (?, ?, ?, 0, ?, ?)', 'start', b.plan || 'trial', b.days, Date.now(), '');
      }
      this.kvSet('account', this.account);
      return json(200, { token: b.installId ? this.newToken('admin', b.owner || 'Manager') : '', syncKey, trialKey, saas: saasView(this.account) });
    }
    if(!this.account) return json(404, { error: 'hotel not found' });
    if(path === '/internal/activate'){
      if(!this.account) return json(404, { error: 'Hotel not found' });
      const b = body();
      this.account.status = 'active';
      this.account.paidUntil = b.paidUntil || Date.now() + (b.days || 365) * DAY;
      if(b.lifetime) this.account.lifetime = true;
      if(b.key){
        this.account.pendingKeys = [...new Set([...(this.account.pendingKeys || []), b.key])];
        this.sql.exec('INSERT INTO payment (id, plan, days, amount, at, lic) VALUES (?, ?, ?, 0, ?, ?)',
          'act_' + Date.now(), 'active', b.days || 365, Date.now(), b.key);
      }
      this.saveAccount();
      // Cloud status updates without a signed key do not grant offline
      // counter licences. They must not produce an un-verifiable event.
      if(b.key){
        this.emitInboundEvent('licence_update', b.key, {
          key: b.key, plan: b.plan || 'active', days: b.days || 365,
          paid_until: this.account.paidUntil,
          status: this.account.status, lifetime: !!this.account.lifetime,
          hotel_id: this.account.code, install_id: b.installId || '',
          at: Date.now()
        });
      }
      await regCall(this.env, '/update', {
        code: this.account.code,
        status: 'active',
        paid_until: this.account.paidUntil,
        lic: b.key || ''
      }).catch(() => {});
      const token = this.newToken('admin', this.account.owner || 'Admin');
      return json(200, {
        ok: true,
        status: 'active',
        token,
        hotelId: this.account.code,
        hotelName: this.account.name,
        paidUntil: this.account.paidUntil,
        syncKey: this.account.syncKey,
        saas: saasView(this.account)
      });
    }

    if(path === '/internal/auth'){
      if(!this.account) return json(404, { error: 'Hotel not found' });
      const b = body();
      const pw = String(b.password || '');
      // Owner sign-in only. It returns an admin token AND the hotel's Sync Key, so a staff / cashier PIN must never pass
      // here (staff sign in with their PIN at /api/login, which gives their own role and no Sync Key). Same wrong-try
      // lock as /api/login; the caller's IP comes from the public route (internal paths are not reachable from outside).
      const ip = String(b.ip || 'unknown'), now0 = Date.now();
      const fails = this.kvGet('fail:' + ip) || { n: 0, at: now0 }, all = this.kvGet('fail:*') || { n: 0, at: now0 };
      if(now0 - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = now0; }
      if(now0 - all.at > FAIL_WINDOW){ all.n = 0; all.at = now0; }
      if(fails.n >= FAIL_LIMIT || all.n >= GLOBAL_FAIL_LIMIT) return json(429, { error: 'Too many wrong tries. Please try again in 15 minutes.' });
      const a = this.account, user = String(b.username || '').trim().toLowerCase();
      const userOk = !user || ['owner', 'admin', 'manager'].includes(user) ||
        [a.owner, a.phone, a.email].some(x => x && String(x).trim().toLowerCase() === user);
      let found = false, viaOwner = false;
      if(userOk && pw){
        if(await this.ownerMatches(pw)) found = viaOwner = true;
        else {
          await this.ensureSecure();
          let d = {};
          try{ d = JSON.parse(this.data()) || {}; }catch(e){}
          found = await SEC.checkMaster(d, pw);       // owner password / manager admin PIN slots only, never staff PINs
        }
      }
      if(!found){
        fails.n++; all.n++;
        this.kvSet('fail:' + ip, fails);
        this.kvSet('fail:*', all);
        return json(401, { error: 'Invalid Hotel ID, Username, or Password.' });
      }
      this.kvDel('fail:' + ip);
      // New owner password: needed after a vendor-issued (temporary) password, allowed for a too-simple one.
      // Only the owner password itself can change it, never the manager PIN slot.
      const newPw = String(b.newPassword || '');
      if(newPw && viaOwner){
        if(passwordProblem(newPw)) return json(400, { error: passwordProblem(newPw), code: 'WEAK_NEW_PASSWORD' });
        if(newPw === pw) return json(400, { error: 'Choose a password different from the temporary one.', code: 'SAME_PASSWORD' });
        await this.setOwnerPassword(newPw, false);
        this.saveAccount();
      } else {
        if(a.mustChange && viaOwner) return json(403, { error: 'MUST_CHANGE_PASSWORD', code: 'MUST_CHANGE_PASSWORD', hotelId: a.code, hotelName: a.name,
          message: 'Please choose your own password to finish signing in.' });
        if(ownerPwShort(pw)) return json(403, { error: 'The owner password is too short. Change it in Settings on the counter, or ask the vendor to reset it.', code: 'WEAK_PASSWORD' });
      }

      if(this.account.status === 'pending'){
        return json(403, {
          error: 'PENDING_ACTIVATION',
          code: 'PENDING_ACTIVATION',
          hotelId: this.account.code,
          hotelName: this.account.name,
          owner: this.account.owner,
          message: 'This hotel is registered but pending activation. Please enter your Activation Key.'
        });
      }

      if(this.account.status === 'suspended'){
        return json(403, {
          error: 'SUSPENDED',
          code: 'SUSPENDED',
          message: 'This hotel account is suspended. Please contact customer support.'
        });
      }

      const now = Date.now();
      if(this.account.paidUntil && this.account.paidUntil < now && !this.account.lifetime){
        return json(402, {
          error: 'EXPIRED',
          code: 'EXPIRED',
          hotelId: this.account.code,
          paidUntil: this.account.paidUntil,
          message: 'Your Foodpiolet subscription has expired. Please renew your licence to continue.'
        });
      }

      const token = this.newToken('admin', this.account.owner || 'Admin');
      const paidUntil = (this.account.paidUntil && this.account.paidUntil > Date.now())
        ? this.account.paidUntil
        : (this.account.status === 'active' ? (Date.now() + 365 * DAY) : (this.account.paidUntil || (Date.now() + 30 * DAY)));
      return json(200, {
        ok: true,
        token,
        role: 'admin',
        hotelId: this.account.code,
        hotelName: this.account.name,
        owner: this.account.owner,
        phone: this.account.phone,
        status: this.account.status,
        paidUntil,
        lifetime: !!this.account.lifetime,
        syncKey: this.account.syncKey,
        saas: saasView(this.account)
      });
    }

    if(path === '/internal/aggregator/order'){
      if(method!=='POST')return json(405,{error:'POST only'});
      if(this.blocked())return json(402,{error:'Hotel account inactive'});
      if(!saasView(this.account).features.online)return json(403,{error:'Online orders are disabled for this hotel'});
      const order=body();
      if(!['zomato','swiggy'].includes(order.platform)||!order.orderId || !order.outletId)
        return json(400,{error:'Invalid verified order'});
      const result=this.aggregatorReceive(order);
      return json(200,{code:200,status:'success',message:'Order received in Setu inbox',
        external_order_id:order.orderId,duplicate:result.duplicate});
    }
    if(path === '/internal/webhook'){
      const b = body();
      if(b.event === 'charged') await this.credit(b.paymentId, b.plan, b.days, b.amount);
      if(b.subStatus){ this.account.rzpStatus = b.subStatus; this.saveAccount(); }
      return json(200, { ok: true });
    }
    if(path === '/internal/remote'){
      // Super Admin → the shop PC, only inside a support session the shop opened, with its 6-digit code
      const b = body();
      const s = this.kvGet('support');
      if(!s || s.exp < Date.now()) return json(403, { error: 'No support session. Ask the shop to press "Allow remote support" and read you the code.', code: 'NO_SESSION' });
      if((await sha256('support|' + String(b.pin || ''))) !== s.h){
        s.fails = (s.fails || 0) + 1;
        if(s.fails >= 5){ this.kvDel('support'); return json(403, { error: 'Wrong code 5 times. The session is closed; ask the shop for a new code.', code: 'NO_SESSION' }); }
        this.kvSet('support', s);
        return json(403, { error: 'Wrong code', code: 'BAD_CODE' });
      }
      rpcInit(this);
      if(!this._pcSeen || Date.now() - this._pcSeen > 45000) return json(503, { error: 'The shop PC is offline or has no internet.', code: 'PC_OFFLINE' });
      const cmd = String(b.cmd || '');
      if(!/^[a-z_]{2,30}$/.test(cmd)) return json(400, { error: 'bad command' });
      const args = JSON.stringify(b.args || {});
      if(args.length > 65536) return json(413, { error: 'too large' });
      const id = randomHex(8);
      return new Promise(resolve => {
        const t = setTimeout(() => { this._rpcPending.delete(id); resolve(json(504, { error: 'The shop PC did not answer. Please try again.' })); }, 25000);
        this._rpcPending.set(id, a => { clearTimeout(t); resolve(new Response(a.body, { status: a.status, headers: { 'content-type': 'application/json' } })); });
        this._rpcQueue.push({ id, method: 'POST', path: '/support/' + cmd, token: s.h, body: args });
        for(const w of this._rpcWaiters.splice(0)) w();
      });
    }
    if(path === '/internal/admin'){
      let notes;
      try{ notes = await this.adminUpdate(body()); }catch(e){ return json(400, { error: e.message }); }
      const syncKey = this.issuedSyncKey, ownerPassword = this.issuedOwnerPassword;
      this.issuedSyncKey = ''; this.issuedOwnerPassword = '';
      return json(200, { ...this.billingInfo(), config: this.account.config, notes, plan: this.account.planKey || null, store: this.account.sqliteCounter ? 'sqlite' : this.account.moveStorage ? 'moving' : 'json', ...(syncKey ? { syncKey } : {}), ...(ownerPassword ? { ownerPassword } : {}), storedSyncKey: this.account.syncKey || '', hasOwnerPass: !!(this.account.ownerHash2 || this.account.ownerHash), mustChange: !!this.account.mustChange });
    }
    if(path === '/internal/errors'){
      let d = null;
      try{ d = JSON.parse(this.data()); }catch(e){}
      const a = this.account, b = body();
      if(b.clear){
        // One error (id) or all of them, as of now; the registry's count follows at once
        if(b.id){
          const h = {...(a.errHide || {})};
          h[String(b.id).slice(0, 80)] = Date.now();
          a.errHide = Object.fromEntries(Object.entries(h).sort((x, y) => y[1] - x[1]).slice(0, 300));
        } else { a.errAck = Date.now(); a.errHide = {}; }
        this.saveAccount();
        if(d){
          const eu = errUsage(d, Date.now(), a);
          this.errPushed = eu.key;
          await regCall(this.env, '/update', { code: a.code, errs: eu.errs, lasterr: eu.lasterr }).catch(() => {});
        }
      }
      const all = (d && Array.isArray(d.errSync) ? d.errSync : []).filter(e => e && +e.at).sort((x, y) => (+y.at || 0) - (+x.at || 0));
      const open = all.filter(e => !errCleared(e, a)), cleared = all.filter(e => errCleared(e, a));
      return json(200, { errors: (b.showCleared ? all : open).slice(0, 100).map(e => ({...e, cleared: errCleared(e, a)})), open: open.length, cleared: cleared.length });
    }
    if(path === '/internal/backup') return rawJson(200, this.dbText(`"hotel": ${JSON.stringify(this.account.code)}, `));
    // newest finished full backup of the shop PC's database (gzip bytes), for the Google Drive copy
    if(path === '/internal/fullbk'){
      const b = this.sql.exec('SELECT id, at, size FROM full_bk WHERE done = 1 ORDER BY at DESC LIMIT 1').toArray()[0];
      if(!b) return new Response(null, { status: 204 });
      return new Response(fullStream(this, b.id), { headers: { 'content-type': 'application/gzip', 'x-backup-at': String(b.at), 'x-backup-size': String(b.size) } });
    }
    // Bulk delete in the hotel's Setu needs a one-time code from the vendor (Super Admin): 6 digits, 30 minutes, one use
    if(path === '/internal/delcode'){
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0'), until = Date.now() + 30 * 60000;
      const a = this.account;
      a.delCodes = [...(a.delCodes || []).filter(c => c.until > Date.now() && !c.used), { hash: await sha256(code), until }].slice(-3);
      this.saveAccount();
      return json(200, { code, until });
    }
    if(path === '/internal/delete'){
      await this.ctx.storage.deleteAll();
      this.account = null; this.meta = { version: 0, savedAt: 0, day: '' }; this.raw = null;
      return json(200, { ok: true });
    }
    if(path === '/internal/support'){
      // Time-limited, read-only support login; the hotel sees it in Settings
      const b = body(), minutes = Math.max(5, Math.min(240, +b.minutes || 60));
      const a = this.account;
      a.supportLog = [{ at: Date.now(), minutes, reason: str(b.reason, 120) }, ...(a.supportLog || [])].slice(0, 20);
      this.saveAccount();
      return json(200, { token: this.newToken('support', 'Setu Support', Date.now() + minutes * 60000), minutes });
    }

    // ----- public API (same as the LAN server) -----
    const locked = request.headers.get('X-Setu-Host-Locked') === '1';
    if(method === 'GET' && path === '/api/ping') return json(200, { setu: true, cloud: true, saas: true, local: false, hotel: this.account.code, name: this.account.name, hostLocked: locked, version: this.meta.version });
    if(method === 'GET' && path === '/api/info') return json(200, { setu: true, cloud: true, saas: true, local: false, ips: [] });
    if(method === 'GET' && path === '/api/wa/balance'){
      const view = saasView(this.account);
      return json(200, {
        ok: true,
        credits: typeof this.account.waCredits === 'number' ? this.account.waCredits : 0,
        totalSent: this.account.waTotalSent || 0,
        seq: this.account.waCreditRechargeSeq || 0,
        enabled: view.features.whatsapp !== false
      });
    }
    if(method === 'POST' && path === '/api/login') return this.login(request, text);
    if(method === 'POST' && path === '/api/counter/restore') return this.counterRestore(request, text);
    // QR self-ordering, guest side: no login, only a table's QR token
    if(path.startsWith('/api/guest/')) return this.guest(request, path, method, body);
    if(path.startsWith('/api/relay/g/')) return relayGuest(this, request, path, method, body);
    // online booking page: public, rate-limited; the hotel PC books the rooms
    if(path.startsWith('/api/relay/b/')) return relayBook(this, request, path, method, body);
    // online check-in page: public, rate-limited; the guest's details wait here only until the hotel PC collects them
    if(path.startsWith('/api/relay/i/')) return relayCheckin(this, request, path, method, body);
    // online table booking page: public, rate-limited; the hotel PC picks the table and confirms
    if(path.startsWith('/api/relay/t/')) return relayTable(this, request, path, method, body);
    // feedback page: public, rate-limited; one rating per link
    if(path.startsWith('/api/relay/f/')) return relayFeedback(this, request, path, method, body);
    // HoReCa One owner view from anywhere: read-only snapshot, opened with a key the shop PC handed to the owner's phone
    if(method === 'GET' && path === '/api/relay/r/snap') return relayOwner(this, request);
    // HoReCa One phone app over the internet: the request waits here until the shop PC (long-polling) answers it
    if(path.startsWith('/api/relay/m/')) return relayPhone(this, request, path, url, text);
    // the same app while the shop PC is off (owner / manager): today's numbers and new bills, kept here for the PC
    if(path.startsWith('/api/relay/c/') && !['/api/relay/c/pending', '/api/relay/c/done'].includes(path)) return relayCloudApp(this, request, path, method, text);
    // A dish photo: public like any picture on the menu; only this hotel's own photos exist here
    const mm = method === 'GET' && /^\/api\/media\/(m_[0-9a-f]{32})(\.t)?$/.exec(path);
    if(mm){
      const row = this.sql.exec('SELECT ct, full, thumb FROM media WHERE id = ?', mm[1]).toArray()[0];
      if(!row) return json(404, { error: 'not found' });
      return new Response(mm[2] ? row.thumb : row.full, { headers: { 'Content-Type': row.ct, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    }

    const role = await this.role(request);
    if(!role) return json(401, { error: 'pin required' });
    const isAdmin = ['sync', 'admin'].includes(role);
    await this.ensureSecure();
    // A counter PC on an older Setu would lose its PINs (they are hashes now): it must update first
    if(this.legacySync(role, request) && path === '/api/db')
      return json(426, { error: 'Update Setu on the main counter PC (Settings → Software Update). Cloud sync waits until then; billing on the PC goes on.' });

    if(path.startsWith('/api/relay/')){
      if(role !== 'sync') return json(403, { error: 'main counter only' });
      if(method !== 'POST') return json(405, { error: 'POST required' });
      return relayStaff(this, path, text);
    }
    // --- Phase 3.1: Secure Cloud Incremental Ingestion ---
    if(path === '/api/sync/ops'){
      if(method === 'GET'){
        const limit = Math.min(100, Math.max(1, +(url.searchParams.get('limit') || 50)));
        const rows = this.sql.exec('SELECT op_id, doc_version, timestamp, event_type, checksum, received_at, status FROM sync_inbox ORDER BY received_at DESC LIMIT ?', limit).toArray();
        return json(200, { ok: true, hotel: this.account.code, ops: rows });
      }
      if(method !== 'POST') return json(405, { error: 'POST required' });
      if(!isAdmin) return json(403, { error: 'Unauthorized: sync or admin credentials required' });
      const why = this.blocked();
      if(why) return json(402, { error: why === 'suspended' ? 'account suspended' : 'subscription expired' });
      let b;
      try{ b = JSON.parse(text || '{}'); }catch(e){ return json(400, { error: 'bad request: invalid json' }); }
      return this.handleSyncOps(b);
    }
    // Restore onto a new SQLite counter PC: the whole bill history in pages (the stored document's bills, then the
    // counter's bills from the sync tables, cancellations applied). Main counter credentials only.
    if(method === 'GET' && path === '/api/sync/bills'){
      if(role !== 'sync') return json(403, { error: 'main counter only' });
      const part = url.searchParams.get('part') === 'doc' ? 'doc' : 'sync';
      const after = Math.max(0, parseInt(url.searchParams.get('after') || '0', 10) || 0);
      const limit = Math.min(5000, Math.max(1, parseInt(url.searchParams.get('limit') || '2000', 10) || 2000));
      if(part === 'doc'){
        let all = [];
        try{ all = (JSON.parse(this.data()) || {}).bills || []; }catch(e){}
        const page = all.slice(after, after + limit);
        return json(200, { bills: page, next: after + page.length < all.length ? after + page.length : 0 });
      }
      const rows = this.sql.exec('SELECT rowid AS r, raw_json, cancelled, cancelled_by FROM sync_bills WHERE rowid > ? ORDER BY rowid LIMIT ?', after, limit).toArray();
      const bills = [];
      for(const r of rows){
        try{
          const b = JSON.parse(r.raw_json);
          if(+r.cancelled){ b.cancelled = true; if(r.cancelled_by) b.cancelledBy = r.cancelled_by; }
          bills.push(b);
        }catch(e){}
      }
      return json(200, { bills, next: rows.length === limit ? Number(rows[rows.length - 1].r) : 0 });
    }
    if(method === 'GET' && path === '/api/sync/state'){
      const latestVer = this.sql.exec("SELECT value FROM sync_checkpoints WHERE name = 'latest_doc_version'").toArray()[0]?.value || this.meta.version;
      const lastOp = this.sql.exec("SELECT value FROM sync_checkpoints WHERE name = 'last_sync_op_id'").toArray()[0]?.value || '';
      const inboxCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_inbox').toArray()[0]?.c || 0;
      const billsCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_bills').toArray()[0]?.c || 0;
      const vouchersCount = this.sql.exec('SELECT COUNT(*) AS c FROM sync_vouchers').toArray()[0]?.c || 0;
      const inboundTotal = this.sql.exec('SELECT COUNT(*) AS c FROM sync_inbound_events').toArray()[0]?.c || 0;
      const inboundPending = this.sql.exec('SELECT COUNT(*) AS c FROM sync_inbound_events WHERE acked = 0').toArray()[0]?.c || 0;
      const latestInboundSeq = this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS s FROM sync_inbound_events').toArray()[0]?.s || 0;
      return json(200, {
        ok: true,
        hotel: this.account.code,
        latest_doc_version: +latestVer,
        last_sync_op_id: lastOp,
        inbox_count: inboxCount,
        bills_count: billsCount,
        vouchers_count: vouchersCount,
        inbound_total: inboundTotal,
        inbound_pending: inboundPending,
        latest_inbound_seq: Number(latestInboundSeq)
      });
    }

    // --- Phase 3.4: Cloud-to-Counter Inbound Change Feed ---
    if(path === '/api/sync/inbound'){
      if(method !== 'GET') return json(405, { error: 'GET required' });
      if(!isAdmin) return json(403, { error: 'Unauthorized: sync or admin credentials required' });
      const why = this.blocked();
      if(why) return json(402, { error: why === 'suspended' ? 'account suspended' : 'subscription expired' });

      const headerHotel = request.headers.get('x-setu-hotel');
      const queryHotel = url.searchParams.get('hotel');
      const reqHotel = (headerHotel || queryHotel || '').trim().toUpperCase();
      if(reqHotel && reqHotel !== this.account.code){
        return json(403, { ok: false, error: 'HOTEL_TENANT_MISMATCH' });
      }

      const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
      const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));

      const rows = this.sql.exec(
        'SELECT id, seq, event_type, entity_id, payload, created_at, acked, acked_at FROM sync_inbound_events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
        since, limit
      ).toArray();

      const events = rows.map(r => {
        let p = r.payload;
        try { p = JSON.parse(r.payload); } catch(e){}
        return {
          id: r.id,
          seq: Number(r.seq),
          event_type: r.event_type,
          entity_id: r.entity_id,
          payload: p,
          created_at: Number(r.created_at),
          acked: Number(r.acked) === 1,
          acked_at: r.acked_at ? Number(r.acked_at) : null
        };
      });

      const nextCursor = events.length > 0 ? events[events.length - 1].seq : since;
      return json(200, {
        ok: true,
        hotel: this.account.code,
        events,
        cursor: nextCursor,
        has_more: events.length === limit
      });
    }

    if(path === '/api/sync/inbound/ack'){
      if(method !== 'POST') return json(405, { error: 'POST required' });
      if(!isAdmin) return json(403, { error: 'Unauthorized: sync or admin credentials required' });
      const why = this.blocked();
      if(why) return json(402, { error: why === 'suspended' ? 'account suspended' : 'subscription expired' });

      let b;
      try { b = JSON.parse(text || '{}'); } catch(e){ return json(400, { error: 'bad request: invalid json' }); }

      const headerHotel = (request.headers.get('x-setu-hotel') || '').trim().toUpperCase();
      const bodyHotel = (b.hotel_id || b.hotel || '').trim().toUpperCase();
      if((headerHotel && headerHotel !== this.account.code) || (bodyHotel && bodyHotel !== this.account.code)){
        return json(403, { ok: false, error: 'HOTEL_TENANT_MISMATCH' });
      }

      const eventIds = Array.isArray(b.event_ids) ? b.event_ids :
                       Array.isArray(b.acks) ? b.acks.map(a => typeof a === 'string' ? a : a?.id) : [];
      if(!eventIds.length || eventIds.length > 100 ||
         eventIds.some(id => typeof id !== 'string' || !/^evt_[0-9]+_[A-Za-z0-9_-]{1,64}$/.test(id))){
        return json(400, { ok: false, error: 'INVALID_EVENT_ACKS' });
      }
      // A missing ID is never "acknowledged": reject the entire request.
      const uniqueIds = [...new Set(eventIds)];
      let ackedCount = 0;
      const now = Date.now();
      try {
        this.ctx.storage.transactionSync(() => {
          for(const id of uniqueIds){
            const row = this.sql.exec(
              'SELECT id, acked FROM sync_inbound_events WHERE id = ?', id
            ).toArray()[0];
            if(!row) throw new Error('UNKNOWN_INBOUND_EVENT_ID');
            if(!Number(row.acked)){
              this.sql.exec(
                'UPDATE sync_inbound_events SET acked = 1, acked_at = ? WHERE id = ? AND acked = 0',
                now, id
              );
              ackedCount++;
            }
          }
        });
      } catch(err) {
        return json(404, { ok: false, error: 'UNKNOWN_INBOUND_EVENT_ID' });
      }
      const pendingCount = this.sql.exec(
        'SELECT COUNT(*) AS c FROM sync_inbound_events WHERE acked = 0'
      ).toArray()[0]?.c || 0;
      return json(200, {
        ok: true,
        hotel: this.account.code,
        acked_count: ackedCount,   // newly changed rows, not submitted count
        acked_ids: uniqueIds,      // includes already-confirmed IDs for retry recovery
        pending_remaining: pendingCount
      });
    }

    // Remote Owner Access & Financial Reporting APIs (Gate 2 & 3)
    if(path.startsWith('/api/reports/') || path === '/api/reports'){
      if(method !== 'GET') return json(405, { error: 'Method Not Allowed: Reports are read-only' });
      // Least privilege: Counter's 'sync' role is for pushing envelopes (/api/sync/ops) only.
      // Remote financial reports strictly require Owner/Manager credentials ('admin', 'owner', 'manager').
      if(!['admin', 'owner', 'manager'].includes(role)){
        return json(403, { error: 'Forbidden: Owner or Manager role required for financial reports' });
      }
      return this.handleReports(path, url, role);
    }

    if(method === 'GET' && path === '/api/version') return json(200, { version: this.meta.version, savedAt: this.meta.savedAt, blocked: this.blocked() });
    if(method === 'GET' && path === '/api/db') return rawJson(200, this.dbFor(role, request));
    if((method === 'POST' && (path === '/api/media' || path === '/api/media-import')) || (method === 'GET' && path === '/api/media-export')){
      if(!isAdmin) return json(403, { error: 'manager only' });
      if(method === 'GET'){
        const after = url.searchParams.get('after') || '';
        const rows = this.sql.exec('SELECT id, full, thumb FROM media WHERE id > ? ORDER BY id LIMIT 41', after).toArray();
        const page = rows.slice(0, 40);
        return json(200, { v: 1, items: page.map(r => ({ id: r.id, full: b64(r.full), thumb: b64(r.thumb) })), next: rows.length > 40 ? page[page.length - 1].id : '' });
      }
      let b;
      try{ b = JSON.parse(text); }catch(e){ return json(400, { error: 'bad request' }); }
      const items = path === '/api/media-import' ? b.items : [b];
      if(!Array.isArray(items) || !items.length || items.length > 50) return json(400, { error: 'bad request' });
      const ids = [];
      for(const it of items){
        const v = await mediaCheck(it);
        if(v.error) return json(400, { error: v.error });
        const have = this.sql.exec('SELECT id FROM media WHERE id = ?', v.id).toArray().length;
        if(!have){
          const u = this.sql.exec('SELECT count(*) AS n, coalesce(sum(length(full) + length(thumb)), 0) AS s FROM media').toArray()[0];
          if(u.n >= MEDIA_MAX_FILES || u.s + v.full.byteLength + v.thumb.byteLength > MEDIA_MAX_BYTES) return json(413, { error: 'Photo storage is full: remove unused photos first' });
          this.sql.exec('INSERT INTO media (id, ct, full, thumb, at) VALUES (?, ?, ?, ?, ?)', v.id, v.ct, v.full, v.thumb, Date.now());
        }
        ids.push(v.id);
      }
      return json(200, { ok: true, id: ids[0], ids });
    }
    if(method === 'POST' && path === '/api/auth/verify'){
      // Manager approval on a staff device: the PIN is checked here, never on the device
      if(role === 'support') return json(403, { error: 'read only' });
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown', now = Date.now();
      const fails = this.kvGet('fail:' + ip) || { n: 0, at: now };
      if(now - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = now; }
      if(fails.n >= FAIL_LIMIT) return json(429, { error: 'Too many wrong PINs. Please wait 15 minutes.' });
      const found = await this.checkPin(body().pin);
      if(!found || found.role !== 'admin'){
        fails.n++; this.kvSet('fail:' + ip, fails);
        return json(403, { ok: false, error: 'wrong pin' });
      }
      this.kvDel('fail:' + ip);
      const gid = randomHex(16);
      this.kvSet('elev:' + gid, { token: request.headers.get('X-Setu-Token') || '', exp: now + 90000, by: found.name });
      return json(200, { ok: true, name: found.name, elev: gid, expiresIn: 90 });
    }
    if(method === 'GET' && path === '/api/billing') return json(200, this.billingInfo());
    if(role === 'support') return json(403, { error: 'read only' });   // support can only look
    if(method === 'POST' && path === '/api/vendor/verify'){
      if(!isAdmin) return json(403, { error: 'manager only' });
      const b = body(), a = this.account, h = await sha256(String(b.code || '').replace(/\D/g, ''));
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown', fails = this.kvGet('dfail:' + ip) || { n: 0, at: Date.now() };
      if(Date.now() - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = Date.now(); }
      if(fails.n >= 5) return json(429, { error: 'Too many wrong codes. Please wait 15 minutes.' });
      const c = (a.delCodes || []).find(x => !x.used && x.until > Date.now() && sameText(x.hash, h));
      if(!c){ fails.n++; this.kvSet('dfail:' + ip, fails); return json(403, { error: 'Wrong or expired code. Ask Aghanya Devanya Enterprises for a new one.' }); }
      c.used = Date.now();
      const ref = 'DEL-' + randomHex(4).toUpperCase();
      a.delLog = [{ ref, at: Date.now(), what: str(b.what, 200) }, ...(a.delLog || [])].slice(0, 30);
      this.saveAccount();
      return json(200, { ok: true, ref });
    }
    // QR self-ordering, staff side (the counter PC through its sync key, or a logged-in device)
    if(path.startsWith('/api/qr/')) return this.qrStaff(request, path, method, body, role, url);
    if(path === '/api/aggregators/inbox' && method === 'GET'){
      if(!saasView(this.account).features.online)return json(403,{error:'Online Orders module disabled'});
      return json(200,{connectedProviders:['zomato','swiggy'].filter(k=>!!this.env['AGGREGATOR_WEBHOOK_SECRET_'+k.toUpperCase()]),
        orders:this.aggregatorList()});
    }
    if(path === '/api/aggregators/ack' && method === 'POST'){
      if(!isAdmin)return json(403,{error:'Manager/main counter only'});
      const b=body();
      const outcome=this.aggregatorAck(String(b.platform||''),String(b.orderId||''),b.action);
      return json(outcome.error?400:200,outcome);
    }
    if(path === '/api/receipt/status' && method === 'GET'){
      const id=String(url.searchParams.get('billId')||'');
      if(!/^[a-zA-Z0-9_-]{4,90}$/.test(id))return json(400,{error:'Invalid bill ID'});
      const {bill,settings}=this.receiptData(id), entry=this.receiptLog(id);
      if(!bill)return json(404,{error:'Bill not yet synced to cloud'});
      return json(200,{configured:this.receiptConf().configured,consent:!!bill.waReceiptConsent,
        mode:settings.waReceiptMode||'manual',status:entry?.status||'not_sent',
        providerId:entry?.provider_id||'',error:entry?.error||''});
    }
    if(path === '/api/receipt/send' && method === 'POST'){
      if(!isAdmin)return json(403,{error:'Manager / Main Counter only'});
      if(this.blocked())return json(402,{error:'Subscription inactive'});
      const id=String(body().billId||'');
      if(!/^[a-zA-Z0-9_-]{4,90}$/.test(id))return json(400,{error:'Invalid bill ID'});
      // No official sender: say so first, so the page sends it through the Main Counter PC instead
      if(!this.receiptConf().configured)return json(503,{status:'not_configured',error:'WhatsApp sender is not configured'});
      const {bill}=this.receiptData(id);
      if(!bill)return json(409,{error:'Wait for cloud sync before sending this bill'});
      const outcome=await this.receiptSend(bill);
      return json(['submitted','sending'].includes(outcome.status)?200:outcome.status==='not_configured'?503:409,outcome);
    }
    if(path === '/api/integrations/whatsapp/webhook' && method === 'GET'){
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      const expected = String(this.env.WHATSAPP_VERIFY_TOKEN || 'setu_verify_token');
      if(mode === 'subscribe' && (!expected || token === expected)){
        return new Response(challenge || '', { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      return json(403, { error: 'Verification failed' });
    }
    if(path === '/api/integrations/whatsapp/webhook' && method === 'POST'){
      const b = body();
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      d.waMessages = d.waMessages || [];
      const entries = b.entry || [];
      const now = Date.now();
      for(const entry of entries){
        for(const change of (entry.changes || [])){
          const statuses = change.value?.statuses || [];
          for(const st of statuses){
            const pid = String(st.id || '');
            const stName = String(st.status || '').toLowerCase();
            const ts = (+st.timestamp || Math.floor(now / 1000)) * 1000;
            const errors = st.errors || [];
            const errCode = errors[0] ? String(errors[0].code || '') : '';
            const errReason = errors[0] ? String(errors[0].message || errors[0].title || '') : '';
            const mapped = {sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED'}[stName] || 'UNKNOWN';
            
            let target = d.waMessages.find(m => m.providerMsgId === pid);
            if(target){
              const ranks = {QUEUED: 1, PROCESSING: 2, SUBMITTED: 3, SENT: 4, DELIVERED: 5, READ: 6, FAILED: 0, UNKNOWN: 0};
              const curRank = ranks[target.status] || 0;
              const newRank = ranks[mapped] || 0;
              if(newRank > curRank || (['FAILED', 'UNKNOWN'].includes(mapped) && !['DELIVERED', 'READ'].includes(target.status))){
                target.status = mapped;
                if(mapped === 'SENT' && !target.sentAt) target.sentAt = ts;
                if(mapped === 'DELIVERED' && !target.deliveredAt) target.deliveredAt = ts;
                if(mapped === 'READ' && !target.readAt) target.readAt = ts;
                if(mapped === 'FAILED'){ target.failedAt = ts; target.retryEligible = true; }
              }
              if(errCode) target.errorCode = errCode;
              if(errReason) target.errorReason = errReason;
              target.events = target.events || [];
              target.events.push({
                status: mapped,
                at: ts,
                provider: 'meta',
                providerMsgId: pid,
                note: `Meta webhook: ${stName}` + (errCode ? ` (${errCode}: ${errReason})` : ''),
                code: errCode,
                error: errReason
              });
            }
          }
        }
      }
      this.commit(d);
      return json(200, { ok: true });
    }
    if(path === '/api/wa/messages' && method === 'GET'){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      let msgs = Array.isArray(d.waMessages) ? [...d.waMessages] : [];
      const maskPhone = ph => {
        const p = String(ph || '').replace(/\D/g, '');
        return p.length >= 10 ? p.slice(-10).slice(0, 2) + '****' + p.slice(-4) : '****';
      };
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      if(q){
        msgs = msgs.filter(m => (
          (m.id || '').toLowerCase().includes(q) ||
          String(m.billNo || '').toLowerCase().includes(q) ||
          (m.customerName || '').toLowerCase().includes(q) ||
          (m.phone || '').toLowerCase().includes(q) ||
          (m.providerMsgId || '').toLowerCase().includes(q)
        ));
      }
      const stFilter = url.searchParams.get('status');
      if(stFilter && stFilter !== 'all'){
        msgs = msgs.filter(m => stFilter === 'PENDING' ? ['QUEUED', 'PROCESSING'].includes(m.status) : m.status === stFilter.toUpperCase());
      }
      const provFilter = url.searchParams.get('provider');
      if(provFilter && provFilter !== 'all'){
        msgs = msgs.filter(m => m.provider === provFilter);
      }
      msgs.sort((a, b) => (+b.requestedAt || 0) - (+a.requestedAt || 0));
      const page = Math.max(1, +url.searchParams.get('page') || 1);
      const limit = Math.min(500, Math.max(1, +url.searchParams.get('limit') || 25));
      const total = msgs.length;
      const paged = msgs.slice((page - 1) * limit, page * limit).map(m => {
        const item = { ...m };
        item.maskedPhone = item.maskedPhone || maskPhone(item.phone);
        if(!isAdmin){
          item.phone = item.maskedPhone;
        }
        return item;
      });
      return json(200, { total, page, limit, totalPages: Math.ceil(total / limit) || 1, messages: paged });
    }
    if(path === '/api/wa/stats' && method === 'GET'){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      const msgs = Array.isArray(d.waMessages) ? d.waMessages : [];
      let totalRequests = msgs.length, submitted = 0, sent = 0, delivered = 0, read = 0, failed = 0, pending = 0, unknown = 0, skipped = 0, cancelled = 0, totalAttempts = 0;
      for(const m of msgs){
        const st = (m.status || 'UNKNOWN').toUpperCase();
        totalAttempts += (+m.attemptCount || 1);
        if(st === 'SUBMITTED') submitted++;
        else if(st === 'SENT') sent++;
        else if(st === 'DELIVERED') delivered++;
        else if(st === 'READ') read++;
        else if(st === 'FAILED') failed++;
        else if(['QUEUED', 'PROCESSING'].includes(st)) pending++;
        else if(st === 'UNKNOWN') unknown++;
        else if(st === 'SKIPPED') skipped++;
        else if(st === 'CANCELLED') cancelled++;
        else unknown++;
      }
      const effective = totalRequests - skipped - cancelled;
      const deliveryRate = effective > 0 ? Math.round(((delivered + read) / effective) * 1000) / 10 : 0.0;
      const failureRate = effective > 0 ? Math.round((failed / effective) * 1000) / 10 : 0.0;
      return json(200, {
        totalRequests, submitted, sent, delivered, read, confirmedDelivered: delivered + read,
        failed, pending, unknown, skipped, cancelled, deliveryRate, failureRate, totalAttempts
      });
    }
    if(path === '/api/wa/retry' && method === 'POST'){
      if(!isAdmin) return json(403, { error: 'PERMISSION_DENIED', message: 'Only Managers/Owners can retry messages' });
      const b = body(), msgId = b.id;
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      d.waMessages = d.waMessages || [];
      const target = d.waMessages.find(m => m.id === msgId);
      if(!target) return json(404, { error: 'NOT_FOUND', message: 'Message not found' });
      if(!['FAILED', 'UNKNOWN'].includes(target.status)){
        return json(400, { error: 'NOT_RETRY_ELIGIBLE', message: `Cannot retry message in ${target.status} status` });
      }
      const rawPhone = String(target.phone || '').replace(/\D/g, '');
      if(rawPhone.length < 10) return json(400, { error: 'INVALID_PHONE', message: 'Cannot retry with invalid phone number' });
      const now = Date.now();
      target.attemptCount = (+target.attemptCount || 1) + 1;
      target.status = 'QUEUED';
      target.errorCode = '';
      target.errorReason = '';
      target.retryEligible = false;
      target.attempts = target.attempts || [];
      target.attempts.push({ attemptNo: target.attemptCount, requestedAt: now, provider: target.provider, status: 'QUEUED', providerMsgId: '', error: '' });
      target.events = target.events || [];
      target.events.push({ status: 'QUEUED', at: now, provider: target.provider, providerMsgId: '', note: `Retry attempt #${target.attemptCount} initiated`, code: '', error: '' });
      this.commit(d);
      return json(200, { ok: true, message: target });
    }
    if(path === '/api/wa/cleanup' && method === 'POST'){
      if(!isAdmin) return json(403, { error: 'Manager permission required' });
      const b = body();
      const retentionDays = Math.max(7, +b.retentionDays || 90);
      const cutoff = Date.now() - retentionDays * 86400000;
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      const orig = d.waMessages || [];
      d.waMessages = orig.filter(m => (+m.requestedAt || 0) >= cutoff);
      const pruned = orig.length - d.waMessages.length;
      this.commit(d);
      return json(200, { ok: true, retentionDays, pruned, remaining: d.waMessages.length });
    }

    // ----- WhatsApp through the Main Counter PC: the counter reports its WhatsApp and sends what the website queued -----
    if(path === '/api/wa/relay' && method === 'GET'){
      if(role !== 'sync') return json(403, { error: 'Main Counter only' });
      const st = String(url.searchParams.get('state') || 'off').slice(0, 20);
      this.account.waRelay = { state: st, me: String(url.searchParams.get('me') || '').slice(0, 40), at: Date.now() };
      this.saveAccount();
      if(url.searchParams.get('claim') !== '1' || st !== 'open') return json(200, { ok: true, messages: [] });
      const now = Date.now();
      // "sending" for 10 minutes without an answer: offered again (the counter remembers what it sent, so no double message)
      // A few at a time (a Day Book PDF can be large)
      const rows = this.sql.exec(`SELECT id, phone, text, bill_id, pdf, file_name FROM wa_relay WHERE status = 'queued' OR (status = 'sending' AND claimed < ?)
        ORDER BY created LIMIT 5`, now - 600000).toArray();
      rows.forEach(r => this.sql.exec(`UPDATE wa_relay SET status = 'sending', claimed = ? WHERE id = ?`, now, r.id));
      return json(200, { ok: true, messages: rows.map(r => ({ id: r.id, phone: r.phone, text: r.text, billId: r.bill_id || '',
        ...(r.pdf ? { pdf: r.pdf, fileName: r.file_name || 'Document.pdf' } : {}) })) });
    }
    if(path === '/api/wa/relay/done' && method === 'POST'){
      if(role !== 'sync') return json(403, { error: 'Main Counter only' });
      const list = Array.isArray(body().results) ? body().results.slice(0, 50) : [];
      for(const x of list){
        const stt = x && x.status === 'SUBMITTED' ? 'submitted' : 'failed';
        this.sql.exec(`UPDATE wa_relay SET status = ?, done = ?, provider_id = ?, error = ?, pdf = NULL WHERE id = ? AND status != 'submitted'`,
          stt, Date.now(), String(x.providerId || '').slice(0, 120), String(x.error || '').slice(0, 200), String(x.id || ''));
      }
      return json(200, { ok: true });
    }
    if(path === '/api/wa/relay/status' && method === 'GET'){
      const id = String(url.searchParams.get('id') || '');
      const r = this.sql.exec('SELECT status, provider_id, error FROM wa_relay WHERE id = ?', id).toArray()[0];
      return json(r ? 200 : 404, r ? { status: r.status, providerId: r.provider_id || '', error: r.error || '' } : { error: 'not found' });
    }

    if(path === '/api/wa/status' && (method === 'GET' || method === 'POST')){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      const c = this.receiptConf();
      if(c.gateway){
        try{
          const r = await fetch(c.gateway + '/health', { signal: AbortSignal.timeout(3000) });
          if(r.ok){
            const j = await r.json().catch(() => ({}));
            return json(200, {
              available: true,
              online: true,
              state: j.connected ? 'connected' : (j.qrReady ? 'qr' : 'idle'),
              connected: !!j.connected,
              qr: j.qr || '',
              me: j.me || (d.settings && d.settings.waPhone) || null,
              limit: 100
            });
          }
        }catch(e){}
      }
      // The Main Counter PC's WhatsApp (reported every few seconds while Setu is open there)
      const cw = this.account.waRelay;
      if(cw && cw.at > Date.now() - 90000 && cw.state === 'open')
        return json(200, { available: true, online: true, state: 'open', connected: true, via: 'counter', qr: '', me: cw.me || null, limit: 100 });
      if(cw && cw.at)
        return json(200, { available: false, online: true, state: 'unavailable', connected: false, qr: '', me: null, via: 'counter',
          reason: cw.at > Date.now() - 90000 ? 'counter_not_linked' : 'counter_offline', counterSeen: cw.at,
          message: cw.at > Date.now() - 90000
            ? 'WhatsApp is not linked on the Main Counter PC yet: open the HoReCa One Desktop App there → WhatsApp → Scan QR.'
            : 'The Main Counter PC is not online right now. Messages from the website wait and go from its WhatsApp when Setu is open there again.' });
      // No WhatsApp sender for the website (or it is not answering): say so, never a made-up state or QR (BUG-0040)
      return json(200, { available: false, online: true, state: 'unavailable', connected: false, qr: '', me: null,
        reason: c.gateway ? 'gateway_down' : 'not_configured', message: 'WhatsApp is linked on the Main Counter PC: open the HoReCa One Desktop App there → WhatsApp → Scan QR. From the website, use the WhatsApp button on a bill.' });
    }

    if(path === '/api/wa/start' && method === 'POST'){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      const c = this.receiptConf();
      if(c.gateway){
        try{
          const r = await fetch(c.gateway + '/health', { signal: AbortSignal.timeout(3000) });
          if(r.ok){
            const j = await r.json().catch(() => ({}));
            return json(200, { ok: true, state: j.connected ? 'connected' : 'qr', qr: j.qr || '' });
          }
        }catch(e){}
      }
      return json(503, { ok: false, state: 'unavailable', error: 'WhatsApp is linked on the Main Counter PC: open the HoReCa One Desktop App there → WhatsApp → Scan QR. From the website, use the WhatsApp button on a bill.' });
    }

    if(path === '/api/wa/pair' && method === 'POST'){
      const b = body();
      const phone = String(b.phone || '').replace(/\D/g, '');
      if(phone.length < 10) return json(400, { ok: false, error: 'Enter a valid 10-digit mobile number' });
      const c = this.receiptConf();
      if(c.gateway){
        try{
          const r = await fetch(c.gateway + '/pair', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + c.gatewaySecret, 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone }),
            signal: AbortSignal.timeout(6000)
          });
          const j = await r.json().catch(() => ({}));
          if(r.ok && j.code) return json(200, { ok: true, code: j.code });
        }catch(e){}
      }
      return json(503, { ok: false, error: 'WhatsApp is linked on the Main Counter PC: open the HoReCa One Desktop App there → WhatsApp → Scan QR. From the website, use the WhatsApp button on a bill.' });
    }

    if(path === '/api/wa/logout' && method === 'POST'){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      d.settings = d.settings || {};
      d.settings.waOnlineState = 'idle';
      d.settings.waOnlineQr = '';
      d.settings.waPhone = '';
      d.settings.waPairingCode = '';
      this.commit(d);
      return json(200, { ok: true });
    }

    if(path === '/api/wa/stop' && method === 'POST'){
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      d.settings = d.settings || {};
      d.settings.waOnlineState = 'idle';
      d.settings.waOnlineQr = '';
      this.commit(d);
      return json(200, { ok: true });
    }

    if(path === '/api/wa/send' && method === 'POST'){
      const b = body();
      const phone = String(b.phone || '').replace(/\D/g, '');
      const text = String(b.text || '').trim();
      if(phone.length < 10) return json(400, { ok: false, error: 'Invalid phone number' });
      if(!text) return json(400, { ok: false, error: 'Empty message' });

      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      d.settings = d.settings || {};
      if(this.account && saasView(this.account).features.whatsapp === false){
        return json(403, { ok: false, error: 'WhatsApp is not enabled for this hotel. Ask your vendor to turn it on.' });
      }

      const c = this.receiptConf();
      if(c.gateway){
        try{
          const r = await fetch(c.gateway + '/send', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + c.gatewaySecret, 'Content-Type': 'application/json' },
            body: JSON.stringify({ hotel: this.account.code, to: phone, text }),
            signal: AbortSignal.timeout(6000)
          });
          const j = await r.json().catch(() => ({}));
          if(r.ok){
            if(d.settings.waCredits > 0) d.settings.waCredits--;
            d.settings.waTotalSent = (d.settings.waTotalSent || 0) + 1;
            this.commit(d);
            return json(200, { ok: true, id: j.id || ('gw_' + Date.now()) });
          }
        }catch(e){}
      }

      // A hotel with a Main Counter PC: queue it, the counter sends it from its linked WhatsApp and counts the credit
      if(this.account.waRelay && this.account.waRelay.at){
        const id = /^[A-Za-z0-9_.:-]{6,120}$/.test(String(b.idemKey || '')) ? String(b.idemKey) : ('wr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
        const prior = this.sql.exec('SELECT status FROM wa_relay WHERE id = ?', id).toArray()[0];
        if(!prior){
          const pending = this.sql.exec(`SELECT COUNT(*) AS n FROM wa_relay WHERE status IN ('queued', 'sending')`).toArray()[0].n;
          if(pending >= 500) return json(429, { ok: false, error: 'Too many messages are waiting for the Main Counter PC. Please try later.' });
          // A PDF (Day Book) up to ~1.5 MB rides along; anything bigger goes as text only
          const pdf = typeof b.pdf === 'string' && b.pdf.length < 1500000 && /^[A-Za-z0-9+/=]+$/.test(b.pdf.slice(0, 200)) ? b.pdf : null;
          this.sql.exec(`INSERT INTO wa_relay (id, phone, text, bill_id, status, created, pdf, file_name) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
            id, phone.slice(-12), text.slice(0, 4000), String(b.billId || '').slice(0, 90), Date.now(), pdf, pdf ? str(b.fileName, 80) || 'Document.pdf' : null);
        }
        const cw = this.account.waRelay;
        return json(202, { ok: true, queued: true, id, status: prior ? prior.status.toUpperCase() : 'QUEUED',
          counterOnline: cw.at > Date.now() - 90000 && cw.state === 'open' });
      }
      // Not sent: no "SENT" record and no credit used (BUG-0040)
      return json(503, { ok: false, error: 'WA_NOT_LINKED', message: 'WhatsApp is linked on the Main Counter PC: open the HoReCa One Desktop App there → WhatsApp → Scan QR. From the website, use the WhatsApp button on a bill.' });
    }
    if(method === 'GET' && path === '/api/printers') return json(200, { printers: [], default: '', cloud: true });
    if(method === 'POST' && path === '/api/print') return json(501, { error: 'Direct printing is not available from the cloud. Please print from the Main Counter PC.' });

    if(method === 'POST' && path === '/api/bill/settle'){
      const why = this.blocked();
      if(why) return json(402, { error: why === 'suspended' ? 'account suspended' : 'subscription expired' });
      let up;
      try{ up = JSON.parse(text); }catch(e){ return json(400, { error: 'bad request' }); }
      const idemKey = up.idemKey, bill = up.bill;
      if(!idemKey || !bill || typeof bill !== 'object') return json(400, { error: 'idemKey and bill required' });
      let db;
      try{ db = JSON.parse(this.dbText()); }catch(e){ db = {}; }
      db.bills = db.bills || [];
      const existing = db.bills.find(b => b.idemKey === idemKey);
      if(existing){
        const isSame = existing.table === bill.table && Math.abs((+existing.total || 0) - (+bill.total || 0)) < 0.01 && existing.mode === bill.mode;
        if(isSame){
          return json(200, { ok: true, alreadySettled: true, bill: existing, version: this.meta.version });
        }
        return json(409, { error: 'IDEMPOTENCY_PAYLOAD_MISMATCH', message: 'Idempotency key already used with different payload' });
      }
      const sessId = bill.orderSessionId, tbl = bill.table;
      if(tbl && sessId){
        const sessExisting = db.bills.find(b => !b.cancelled && b.table === tbl && b.orderSessionId === sessId);
        if(sessExisting){
          return json(200, { ok: true, alreadySettled: true, bill: sessExisting, version: this.meta.version });
        }
      }
      if(bill.mode === 'Split'){
        const pays = Array.isArray(bill.pays) ? bill.pays : [];
        if(!pays.length) return json(400, { error: 'SPLIT_TENDER_EMPTY', message: 'Split payment must have tender amounts' });
        const tenderSum = Math.round(pays.reduce((s, p) => s + (+p.amt || 0), 0) * 100) / 100;
        const billTotal = Math.round((+bill.total || 0) * 100) / 100;
        if(Math.abs(tenderSum - billTotal) > 0.05){
          return json(400, { error: 'SPLIT_TENDER_MISMATCH', message: `Split payment tender sum (${tenderSum}) does not match bill total (${billTotal})` });
        }
      }
      db.seq = db.seq || { bill: 0, kot: 0, token: 0 };
      db.seq.bill = (+db.seq.bill || 0) + 1;
      bill.no = db.seq.bill;
      db.seq.kot = (+db.seq.kot || 0) + 1;
      bill.kot = db.seq.kot;
      bill.idemKey = idemKey;
      bill.paymentStatus = 'recorded';
      if(bill.mode === 'UPI' || (bill.pays || []).some(p => p.mode === 'UPI')) bill.upiVerified = false;
      (bill.used || []).forEach(u => {
        const s = (db.stock || []).find(x => x.id === u.sid);
        if(s) s.qty = +(+s.qty - (+u.qty || 0)).toFixed(3);
      });
      if(tbl && db.kaccha && db.kaccha[tbl]) delete db.kaccha[tbl];
      db.bills.push(bill);
      try{
        await this.prepare(db);
        this.commit(db);
      }catch(e){
        return json(500, { error: 'save failed: ' + e.message });
      }
      return json(200, { ok: true, alreadySettled: false, bill, version: this.meta.version });
    }

    if(method === 'POST' && path === '/api/db'){
      if(text.length > MAX_BODY) return json(413, { error: 'too large' });
      const why = this.blocked();
      if(why) return json(402, { error: why === 'suspended' ? 'account suspended' : 'subscription expired' });
      let up;
      try{ up = JSON.parse(text); }catch(e){ return json(400, { error: 'bad request' }); }
      const data = up.data;
      if(!data || typeof data !== 'object' || Array.isArray(data) || !('settings' in data)) return json(400, { error: 'invalid data' });
      // SQLite counter: the document comes without bills (they arrive through /api/sync/ops); the stored ones stay
      const keepBills = this.noBills(role, request) && !('bills' in data);
      if(this.noBills(role, request) && !this.account.sqliteCounter){ this.account.sqliteCounter = true; this.account.moveStorage = null; this.saveAccount(); }
      // When the Main Counter PC last saved here (Reports shows it; a hotel without a counter PC has none)
      if(role === 'sync' && Date.now() - (this.account.counterSaveAt || 0) > 60000){ this.account.counterSaveAt = Date.now(); this.saveAccount(); }
      if(this.account.sqliteCounter && role !== 'sync' && Array.isArray(data.bills)){
        // The website shows the counter's bills from the sync tables; they are the counter's, never stored here again
        let oldIds = new Set();
        try{ oldIds = new Set(((JSON.parse(this.data()) || {}).bills || []).map(b => b && b.id)); }catch(e){}
        data.bills = data.bills.filter(b => !b || oldIds.has(b.id) || !this.sql.exec('SELECT 1 AS x FROM sync_bills WHERE id = ?', String(b.id || '')).toArray().length);
        // A new bill made here (not on the counter) is a website bill: the counter takes it over once (webBills)
        data.bills.forEach(b => { if(b && b.id && !oldIds.has(b.id) && !b.web) b.web = 1; });
      }
      if(Array.isArray(data.bills)){
        const seenIdem = new Set();
        const deduped = [];
        for(const b of data.bills){
          if(!b || typeof b !== 'object') continue;
          if(b.mode === 'Split'){
            const pays = Array.isArray(b.pays) ? b.pays : [];
            if(!pays.length) return json(400, { error: `Bill #${b.no || '?'} has mode 'Split' but empty pays` });
            const tenderSum = Math.round(pays.reduce((s, p) => s + (+p.amt || 0), 0) * 100) / 100;
            const billTotal = Math.round((+b.total || 0) * 100) / 100;
            if(Math.abs(tenderSum - billTotal) > 0.05){
              return json(400, { error: `Bill #${b.no || '?'} split tender sum (${tenderSum}) does not match bill total (${billTotal})` });
            }
          }
          const ik = b.idemKey || `idem_${b.id || (b.table + '_' + b.no)}`;
          b.idemKey = ik;
          if(seenIdem.has(ik)) continue;
          seenIdem.add(ik);
          if(!b.paymentStatus) b.paymentStatus = 'recorded';
          if(b.mode === 'UPI' || (b.pays || []).some(p => p.mode === 'UPI')){
            if(b.upiVerified === undefined) b.upiVerified = false;
          }
          deduped.push(b);
        }
        data.bills = deduped;
      }
      const force = !!up.force;
      // First upload and forced restore / reset: main counter sync or a Manager login only
      if((this.meta.version === 0 || force) && !isAdmin) return json(403, { error: 'main counter only' });
      if(!force && +up.baseVersion !== this.meta.version) return rawJson(409, this.dbFor(role, request, '"conflict": true, '));
      // Credentials become hashes (manager / counter sync / manager approval only); cashier-type logins cannot
      // change settings, logins, licence, audit or past records (put back from the stored copy)
      let old = {};
      try{ old = this.meta.version ? (JSON.parse(this.data()) || {}) : {}; }catch(e){}
      if(keepBills) data.bills = Array.isArray(old.bills) ? old.bills : [];
      const elev = this.elevated(request);
      const secChanged = await SEC.absorbSecrets(data, old, isAdmin || elev, role === 'sync');
      const blockedW = force ? [] : SEC.sanitizeWrite(role, old, data, elev);
      // Confirmed bills, vouchers and stock movements never vanish in a routine save. The counter PC (sync) is the
      // master copy and runs the same guard on its own server, so its uploads are taken as they are.
      const kept = force || role === 'sync' ? [] : SEC.guardRecords(old, data, up.removed, role === 'admin' || elev);
      if(force && this.meta.version){
        const before = Array.isArray(old.bills) ? old.bills.length : 0, after = Array.isArray(data.bills) ? data.bills.length : 0;
        if(!Array.isArray(data.audit)) data.audit = [];
        data.audit.push({ id: 'restore-' + Date.now(), at: Date.now(), date: istDay(), time: new Date(Date.now() + 330 * 60000).toISOString().slice(11, 16),
          user: role === 'sync' ? 'Main Counter' : role, role, action: 'Data Restore', detail: `Database replaced from a backup: bills ${before} -> ${after}`, amount: 0, ref: '', approvedBy: elev ? 'approved' : '' });
      }
      // Hotel with a counter PC, billing from the website (emergency only): a few bills a day, counted here
      let tagged = false;
      if(this.account.plan === 'counter' && this.meta.version){
        const w = this.webLimit(data, role !== 'sync');
        if(w.error) return json(403, { error: w.error });
        tagged = w.tagged;
      }
      let changed;
      try{ changed = (await this.prepare(data)) || tagged || secChanged || blockedW.length > 0 || kept.length > 0; }catch(e){ return json(500, { error: 'save failed: ' + e.message }); }
      // prepare() awaited: someone may have saved in between
      if(!force && +up.baseVersion !== this.meta.version) return rawJson(409, this.dbFor(role, request, '"conflict": true, '));
      try{
        this.commit(data);
      }catch(e){
        return json(500, { error: 'save failed: ' + e.message });
      }
      if(elev) this.kvDel('elev:' + request.headers.get('X-Setu-Elev'));   // one approval = one save
      // Automatic sending starts only after cloud persistence; failed/outcome-unknown sends are not retried blindly.
      this.ctx.waitUntil(this.receiptDispatch().catch(() => {}));
      return json(200, { version: this.meta.version, savedAt: this.meta.savedAt, ...(changed ? { changed: true } : {}), ...(blockedW.length ? { blocked: blockedW } : {}) });
    }

    if(method === 'POST' && path.startsWith('/api/billing/')){
      if(role !== 'admin') return json(403, { error: 'manager only' });
      const b = body();
      try{
        if(path === '/api/billing/subscribe'){
          const p = plans(this.env)[b.plan];
          if(!p || !p.razorpay) return json(400, { error: 'plan not found' });
          // Reuse an unpaid subscription for the same plan instead of piling up new ones
          if(this.account.rzpSub && this.account.rzpPlan === b.plan && this.account.rzpStatus === 'created'){
            return json(200, { subscriptionId: this.account.rzpSub, keyId: this.env.RAZORPAY_KEY_ID });
          }
          const sub = await razorpay(this.env, 'POST', '/subscriptions', {
            plan_id: p.razorpay, total_count: p.count || (p.days >= 365 ? 10 : 120), quantity: 1, customer_notify: 1,
            notes: { hotel: this.account.code, plan: b.plan }
          });
          Object.assign(this.account, { rzpSub: sub.id, rzpPlan: b.plan, rzpStatus: sub.status });
          this.saveAccount();
          return json(200, { subscriptionId: sub.id, keyId: this.env.RAZORPAY_KEY_ID });
        }
        if(path === '/api/billing/verify'){
          // Checkout success: credit right away (the webhook later finds the payment already counted)
          const a = this.account;
          if(!b.paymentId || b.subscriptionId !== a.rzpSub) return json(400, { error: 'bad payment' });
          const want = await hmac(this.env.RAZORPAY_KEY_SECRET, b.paymentId + '|' + a.rzpSub);
          if(!sameText(want, b.signature)) return json(400, { error: 'signature' });
          const p = plans(this.env)[a.rzpPlan] || {};
          a.rzpStatus = 'active';
          await this.credit(b.paymentId, a.rzpPlan, p.days || 30, (p.price || 0) * 100);
          this.saveAccount();
          return json(200, this.billingInfo());
        }
        if(path === '/api/billing/cancel'){
          if(!this.account.rzpSub) return json(400, { error: 'no auto-pay' });
          await razorpay(this.env, 'POST', `/subscriptions/${this.account.rzpSub}/cancel`, { cancel_at_cycle_end: 1 });
          this.account.rzpStatus = 'cancelling';
          this.saveAccount();
          return json(200, this.billingInfo());
        }
      }catch(e){
        return json(502, { error: e.message });
      }
    }

    // Setu AI: owner / manager (or the counter PC) asks; the Worker adds the hotel's totals and asks Gemini
    if(method === 'POST' && path === '/api/ai'){
      if(!isAdmin) return json(403, { error: 'Setu AI is for the owner / manager only' });
      if(!saasView(this.account).features.ai) return json(403, { error: 'Setu AI is not in your plan. Call the HoReCa One Helpline +91 91941 15127.' });
      const q = str(body().question, 500);
      if(q.length < 3) return json(400, { error: 'Type a question' });
      const c = await aiConf(this.env);
      if(!c.key) return json(503, { error: 'Setu AI is not set up yet (the vendor has not added a key).' });
      const u = await regJson(this.env, '/ai/use', { code: this.account.code, take: true, limit: c.limit });
      if(!u.ok) return json(429, { error: `Today’s ${c.limit} AI questions are used up. Please ask again tomorrow.` });
      let d = {};
      try{ d = JSON.parse(this.data()) || {}; }catch(e){}
      try{
        const answer = await gemini(this.env, c, `Hotel figures:\n${aiContext(d)}\n\nOwner's question: ${q}`, AI_SYSTEM);
        await aiKeepModel(this.env, c).catch(() => {});
        return json(200, { answer, used: u.n, limit: c.limit });
      }catch(e){ return json(502, { error: e.message, used: u.n, limit: c.limit }); }
    }

    // Purchase bill photo → items, supplier, GST (counts as one AI question)
    if(method === 'POST' && path === '/api/ai/bill'){
      if(!isAdmin) return json(403, { error: 'Reading bill photos is for the owner / manager only' });
      if(!saasView(this.account).features.ai) return json(403, { error: 'Setu AI is not in your plan. Call the HoReCa One Helpline +91 91941 15127.' });
      const b = body(), image = String(b.image || ''), mime = ['image/jpeg', 'image/png', 'image/webp'].includes(b.mime) ? b.mime : 'image/jpeg';
      if(image.length < 1000 || image.length > 4000000 || !/^[A-Za-z0-9+/=]+$/.test(image.slice(0, 2000))) return json(400, { error: 'Send a photo of the bill (up to about 3 MB)' });
      const c = await aiConf(this.env);
      if(!c.key) return json(503, { error: 'Setu AI is not set up yet (the vendor has not added a key).' });
      const u = await regJson(this.env, '/ai/use', { code: this.account.code, take: true, limit: c.limit });
      if(!u.ok) return json(429, { error: `Today’s ${c.limit} AI questions are used up. Please try again tomorrow.` });
      try{
        const out = await gemini(this.env, c, [{ inlineData: { mimeType: mime, data: image } }, { text: AI_BILL_PROMPT }], AI_BILL_SYSTEM, { json: true, temp: 0, max: 4000 });
        let bill;
        try{ bill = JSON.parse(out.replace(/^```(json)?|```$/g, '').trim()); }catch(e){ return json(502, { error: 'Setu AI could not read this photo. Try a clearer photo.', used: u.n, limit: c.limit }); }
        await aiKeepModel(this.env, c).catch(() => {});
        return json(200, { bill, used: u.n, limit: c.limit });
      }catch(e){ return json(502, { error: e.message, used: u.n, limit: c.limit }); }
    }

    // Help & Support: the hotel writes to the vendor, the vendor replies from Super Admin
    if(path === '/api/support/tickets' || path === '/api/support/ticket'){
      if(!isAdmin) return json(403, { error: 'manager only' });
      if(path === '/api/support/tickets') return regCall(this.env, '/ticket/list', { code: this.account.code, read: 'hotel' });
      if(method !== 'POST') return json(405, { error: 'POST only' });
      const b = body();
      return regCall(this.env, '/ticket/put', { code: this.account.code, by: 'hotel', id: b.id || '', subject: b.subject, text: b.text, status: b.status === 'resolved' ? 'resolved' : undefined });
    }

    // Counter PC licence renewed (keygen or Super Admin): the cloud period follows the signed key
    if(method === 'POST' && path === '/api/counter/license'){
      if(role !== 'sync') return json(403, { error: 'main counter only' });
      const a = this.account;
      if(a.plan !== 'counter') return json(200, { ok: true, paidUntil: a.paidUntil, ignored: true });
      let lic;
      try{ lic = await verifyLicense(this.env, body().key, a.installId); }catch(e){ return json(400, { error: e.message }); }
      // Each key counts once, with the same rules as activateLicenseKey() on the PC
      a.licUsed = a.licUsed || [];
      if(a.licUsed.includes(lic.id)) return json(200, { ok: true, paidUntil: a.paidUntil, lifetime: !!a.lifetime, already: true });
      if(lic.lifetime) a.lifetime = true;
      else if(lic.set){ a.lifetime = false; a.paidUntil = lic.until; }
      else if(lic.kind === 1){ if(!a.lifetime) a.paidUntil = Math.max(a.paidUntil || 0, Date.now()) + lic.value * DAY; }
      else if(lic.until > (a.paidUntil || 0)) a.paidUntil = lic.until;
      if(a.status !== 'suspended') a.status = 'active';
      a.licUsed = [...a.licUsed, lic.id].slice(-200);
      this.saveAccount();
      return json(200, { ok: true, paidUntil: a.paidUntil, lifetime: !!a.lifetime });
    }

    // New sync key for the counter PC (shown once)
    if(method === 'POST' && path === '/api/synckey'){
      if(role !== 'admin') return json(403, { error: 'manager only' });
      const syncKey = randomHex(20);
      this.account.syncHash = await sha256(syncKey);
      this.account.syncKey = syncKey;
      this.saveAccount();
      return json(200, { syncKey, hotel: this.account.code });
    }

    // Manager / sync only: list and download the end-of-day cloud backups
    if(method === 'GET' && path === '/api/backups'){
      if(!isAdmin) return json(403, { error: 'manager only' });
      return json(200, { days: this.backupDays() });
    }
    if(method === 'GET' && path === '/api/backup'){
      if(!isAdmin) return json(403, { error: 'manager only' });
      const day = url.searchParams.get('day') || '';
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(400, { error: 'day required' });
      const out = await this.readBackup(day);
      if(out === 'null') return json(404, { error: 'not found' });
      return new Response(out, { headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="setu-${this.account.code}-${day}.json"`,
        'Cache-Control': 'no-store'
      } });
    }

    return json(404, { error: 'not found' });
  }
}

// =====================================================================
// Worker entry: sign-up, Razorpay webhook, Super Admin, then route by host / Hotel Code
// =====================================================================
function signupInput(b){
  const out = {
    name: str(b.hotelName || b.name, 80), owner: str(b.ownerName || b.owner, 60),
    phone: String(b.phone || '').replace(/\D/g, '').slice(-10), email: str(b.email, 100),
    password: String(b.password || ''), businessType: TEMPLATES[b.businessType] ? b.businessType : 'restaurant'
  };
  if(out.name.length < 2 || !out.owner) return { error: 'Please enter the hotel and owner names' };
  if(out.phone.length !== 10) return { error: 'Please enter a 10-digit mobile number' };
  if(out.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.email)) return { error: 'Invalid email address' };
  if(passwordProblem(out.password)) return { error: passwordProblem(out.password) };
  return out;
}

async function createHotel(env, input, opts){
  const paidUntil = Date.now() + opts.days * DAY;
  const tier = opts.tier || (TEMPLATES[input.businessType] || TEMPLATES.restaurant).tier;
  const r = await regCall(env, '/reserve', { name: input.name, owner: input.owner, phone: input.phone, email: input.email, paidUntil,
    ip: opts.ip, admin: opts.admin, status: opts.status, plan: opts.plan, tier, btype: input.businessType, iid: opts.counterId || opts.iid || '' });
  if(r.status === 429) return json(429, { error: 'Too many sign-ups from this network. Please try again in an hour.' });
  if(!r.ok) return json(500, { error: 'Could not create the hotel. Please try again.' });
  const { code } = await r.json();
  const h = await hotelStub(env, code).fetch('https://hotel/internal/create', { method: 'POST', body: JSON.stringify({
    code, name: input.name, owner: input.owner, phone: input.phone, email: input.email, businessType: input.businessType, tier,
    installId: opts.installId || '', password: opts.installId ? '' : input.password, days: opts.days, paidUntil,
    status: opts.status, plan: opts.plan, counterId: opts.counterId || '', lifetime: !!opts.lifetime, noKey: !!opts.noKey,
    mustChange: !!opts.mustChange }) });
  if(!h.ok){
    await regCall(env, '/release', { code });
    return json(500, { error: 'Could not create the hotel. Please try again.' });
  }
  return json(200, { code, trialDays: opts.days, ...(await h.json()) });
}


async function hotelRegister(request, env){
  // New hotels are created by the vendor in Super Admin (Hotel ID + temporary password). Open self-registration
  // only when the deployment sets PUBLIC_REGISTRATION = "on".
  if(String(env.PUBLIC_REGISTRATION || '').toLowerCase() !== 'on')
    return json(403, { error: 'New hotels are set up by your HoReCa One provider. Please contact them for your Hotel ID and password (Helpline +91 91941 15127).', code: 'REGISTRATION_CLOSED' });
  let b;
  try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
  const hotelName = String(b.hotelName || b.name || '').trim();
  const ownerName = String(b.ownerName || b.owner || '').trim();
  const phone = String(b.phone || b.mobile || '').replace(/\D/g, '');
  const username = String(b.username || 'owner').trim();
  const password = String(b.password || '').trim();
  const businessType = TEMPLATES[b.businessType] ? b.businessType : 'restaurant';

  if(hotelName.length < 2) return json(400, { error: 'Hotel Name must be at least 2 characters.' });
  if(ownerName.length < 2) return json(400, { error: 'Owner Name must be at least 2 characters.' });
  if(phone.length < 10) return json(400, { error: 'Valid 10-digit mobile number is required.' });
  if(passwordProblem(password)) return json(400, { error: passwordProblem(password) });

  // Generate unique immutable Hotel ID (HOTEL + 4 numeric digits)
  let hotelId = '';
  for(let i = 0; i < 50; i++){
    const code = 'HOTEL' + String(Math.floor(1000 + Math.random() * 9000));
    const exist = await regJson(env, '/hotel/get', { code });
    if(!exist || !exist.hotel){
      hotelId = code;
      break;
    }
  }
  if(!hotelId){
    hotelId = 'HOTEL' + String(Date.now()).slice(-4);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const regRes = await regCall(env, '/reserve', {
    name: hotelName,
    owner: ownerName,
    phone,
    email: b.email || '',
    paidUntil: 0,
    status: 'pending',
    plan: 'pending',
    tier: 'premium',
    btype: businessType,
    customCode: hotelId,
    ip
  });
  if(!regRes.ok){
    const err = await regRes.json().catch(() => ({}));
    return json(regRes.status || 500, { error: err.error || 'Failed to register hotel in registry.' });
  }

  const stub = hotelStub(env, hotelId);
  const hRes = await stub.fetch('https://hotel/internal/create', {
    method: 'POST',
    body: JSON.stringify({
      code: hotelId,
      name: hotelName,
      owner: ownerName,
      phone,
      email: b.email || '',
      businessType,
      tier: 'premium',
      password,
      days: 0,
      paidUntil: 0,
      status: 'pending',
      plan: 'pending',
      noKey: true
    })
  });

  if(!hRes.ok){
    await regCall(env, '/release', { code: hotelId }).catch(() => {});
    return json(500, { error: 'Could not initialize hotel data.' });
  }

  return json(200, {
    ok: true,
    hotelId,
    hotelName,
    owner: ownerName,
    status: 'pending',
    message: 'Hotel registered successfully. Please enter your Activation Key to activate.'
  });
}

async function hotelActivate(request, env){
  let b;
  try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
  const hotelId = String(b.hotelId || b.code || request.headers.get('X-Setu-Hotel') || '').trim().toUpperCase();
  const key = String(b.key || b.activationKey || '').trim().toUpperCase();
  const installId = String(b.installId || '').trim().toUpperCase();

  if(!hotelId) return json(400, { error: 'Hotel ID is required.' });
  if(!key) return json(400, { error: 'Activation Key is required.' });

  const regCheck = await regJson(env, '/hotel/get', { code: hotelId });
  if(!regCheck || !regCheck.hotel){
    return json(404, { error: 'Hotel ID not found.' });
  }

  let lic;
  try {
    lic = await verifyLicense(env, key, installId || hotelId);
  } catch(e) {
    const msg = /expired/i.test(e.message)
      ? 'This Activation Key has expired. Please call the HoReCa One Helpline +91 91941 15127 for a valid key.'
      : 'Invalid Activation Key. Please verify the key or call the HoReCa One Helpline +91 91941 15127.';
    return json(400, { ok: false, error: msg });
  }

  const days = lic.lifetime ? 3650 : Math.max(1, Math.ceil((lic.until - Date.now()) / DAY));
  const paidUntil = lic.lifetime ? Date.now() + 3650 * DAY : lic.until;

  const stub = hotelStub(env, hotelId);
  const actRes = await stub.fetch('https://hotel/internal/activate', {
    method: 'POST',
    body: JSON.stringify({
      key,
      days,
      paidUntil,
      lifetime: !!lic.lifetime
    })
  });

  if(!actRes.ok){
    const err = await actRes.json().catch(() => ({}));
    return json(actRes.status || 500, { error: err.error || 'Activation failed.' });
  }

  const j = await actRes.json();
  return json(200, {
    ok: true,
    hotelId,
    status: 'active',
    token: j.token,
    hotelName: j.hotelName,
    paidUntil,
    days,
    syncKey: j.syncKey,
    saas: j.saas,
    message: 'Hotel successfully activated!'
  });
}

async function hotelLogin(request, env){
  let b;
  try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
  const hotelId = String(b.hotelId || '').trim().toUpperCase();
  const username = String(b.username || 'owner').trim().slice(0, 100);
  const password = String(b.password || '').trim();

  if(!hotelId) return json(400, { error: 'Please enter Hotel ID or mobile number.' });
  if(!password) return json(400, { error: 'Please enter Password.' });
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const newPassword = String(b.newPassword || '').trim();
  const auth = (code, probe) => hotelStub(env, code).fetch('https://hotel/internal/auth', { method: 'POST',
    body: JSON.stringify({ username, password, newPassword: probe ? '' : newPassword, ip }) });

  // Mobile number instead of a Hotel ID: the registry finds the hotels on that number, the password is checked in each
  const phone = asPhone(hotelId);
  if(phone && !(await regJson(env, '/hotel/get', { code: hotelId })).hotel){
    const list = ((await regJson(env, '/byphone', { phone })).hotels || []).slice(0, 10);
    if(!list.length) return json(404, { error: 'No hotel is registered on this mobile number. Sign in with your Hotel ID, or ask your HoReCa One provider (Helpline +91 91941 15127).', code: 'PHONE_NOT_FOUND' });
    const pick = String(b.chooseHotel || '').trim().toUpperCase();
    const tryList = pick ? list.filter(h => h.code === pick) : list;
    if(!tryList.length) return json(401, { error: 'Invalid Hotel ID, Username, or Password.' });
    const hits = [];
    let last = null;
    // Several hotels on the number: only find which accept this password (a new password is set once one is chosen)
    const probe = tryList.length > 1 && !!newPassword;
    for(const h of tryList){
      const r = await auth(h.code, probe);
      const j = await r.json().catch(() => ({}));
      last = { status: r.status, j };
      if(r.status === 401 || r.status === 404) continue;
      if(r.status === 429) return json(429, j);
      hits.push({ ...h, status: r.status, j });
    }
    if(!hits.length) return json(last ? last.status : 401, last ? last.j : { error: 'Invalid Hotel ID, Username, or Password.' });
    if(hits.length > 1) return json(409, { error: 'This mobile number has more than one hotel. Choose the hotel to open.', code: 'CHOOSE_HOTEL',
      hotels: hits.map(h => ({ code: h.code, name: h.name })) });
    let one = hits[0];
    if(probe){ const r = await auth(one.code); one = { ...one, status: r.status, j: await r.json().catch(() => ({})) }; }
    return json(one.status, { ...one.j, hotelId: one.j.hotelId || one.j.hotel || one.code, viaPhone: true });
  }

  const regCheck = await regJson(env, '/hotel/get', { code: hotelId });
  if(!regCheck || !regCheck.hotel){
    return json(404, { error: 'Hotel ID not found. Please check the Hotel ID from your HoReCa One provider (Helpline +91 91941 15127).' });
  }

  const authRes = await auth(hotelId);
  const j = await authRes.json().catch(() => ({}));
  return json(authRes.status, j);
}

async function signup(request, env){
  let b;
  try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
  const input = signupInput(b);
  if(input.error) return json(400, input);
  const installId = String(b.installId || '').toUpperCase();
  if(!/^SETU-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(installId)) return json(400, { error: 'install id' });
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown', tier = TIERS[env.TRIAL_TIER] ? env.TRIAL_TIER : 'premium';
  // Phone-only hotel signing up in the Setu POS app: the vendor's Master Key (or another key the vendor made) is the proof,
  // like the counter PC's sign-up. One hotel per phone (Install ID); the vendor then gives the real days from Super Admin.
  if(b.key){
    let lic;
    try{ lic = await verifyLicense(env, b.key, installId); }catch(e){
      return json(403, { error: /expired/.test(e.message) ? 'This Master Key has expired. Get a new one from your vendor.' : 'The key is not valid. Paste the full Master Key from your vendor.' });
    }
    if((await regJson(env, '/blocked/check', { iid: installId })).blocked) return json(403, { error: 'This phone has been blocked. Call the HoReCa One Helpline +91 91941 15127.' });
    const have = (await regJson(env, '/byiid', { iid: installId })).code;
    if(have) return json(409, { error: `A hotel was already created from this phone (Hotel Code ${have}). Please sign in.`, code: have });
    const days = lic.lifetime ? 3650 : Math.max(1, Math.ceil((lic.until - Date.now()) / DAY));
    return createHotel(env, input, { days, installId, iid: installId, noKey: true, ip, tier, status: 'active', lifetime: lic.lifetime });
  }
  if(!env.LICENSE_PRIVATE_KEY) return json(400, { error: 'Enter the Master Key from your vendor.' });
  return createHotel(env, input, { days: +env.TRIAL_DAYS || 7, installId, ip, tier });
}

// Library-ERP style: a licensed counter PC joins the cloud by itself, no codes to type.
// The signed licence key (tied to this Install ID) is the proof; one hotel per Install ID.
async function counterLink(request, env){
  let b;
  try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
  const installId = String(b.installId || '').toUpperCase();
  if(!/^SETU-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(installId)) return json(400, { error: 'install id' });
  let lic;
  try{ lic = await verifyLicense(env, b.key, installId); }catch(e){ return json(403, { error: e.message }); }
  if((await regJson(env, '/blocked/check', { iid: installId })).blocked) return json(403, { error: 'This computer has been blocked. Call the HoReCa One Helpline +91 91941 15127.' });
  // Already joined (setu-cloud.json lost, Windows reinstalled): only the owner password may take it over
  const have = (await regJson(env, '/byiid', { iid: installId })).code;
  if(have) return json(409, { error: 'linked', code: have });
  const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const input = { name: str(b.name, 80) || 'Setu Hotel', owner: str(b.owner, 60) || 'Owner', phone, email: '',
    businessType: TEMPLATES[b.businessType] ? b.businessType : 'restaurant' };
  const days = Math.max(1, Math.ceil((lic.until - Date.now()) / DAY));
  return createHotel(env, input, { days, counterId: installId, lifetime: lic.lifetime, status: 'active', plan: 'counter',
    ip: request.headers.get('CF-Connecting-IP') || 'unknown' });
}

async function webhook(request, env){
  const raw = await request.text();
  if(!env.RAZORPAY_WEBHOOK_SECRET) return json(503, { error: 'webhook secret missing' });
  const sig = request.headers.get('X-Razorpay-Signature') || '';
  if(!sameText(await hmac(env.RAZORPAY_WEBHOOK_SECRET, raw), sig)) return json(400, { error: 'signature' });
  const ev = JSON.parse(raw);
  const sub = ev.payload && ev.payload.subscription && ev.payload.subscription.entity;
  const pay = ev.payload && ev.payload.payment && ev.payload.payment.entity;
  const code = sub && sub.notes && sub.notes.hotel;
  if(!code) return json(200, { ignored: true });
  const planId = sub.notes.plan, p = plans(env)[planId] || {};
  const msg = { subStatus: sub.status };
  if(ev.event === 'subscription.charged' && pay){
    Object.assign(msg, { event: 'charged', paymentId: pay.id, plan: planId, days: p.days || 30, amount: pay.amount });
  }
  const r = await hotelStub(env, code).fetch('https://hotel/internal/webhook', { method: 'POST', body: JSON.stringify(msg) });
  // Non-2xx makes Razorpay retry later, which is what we want if signing failed
  return r.ok ? json(200, { ok: true }) : json(500, { error: 'retry' });
}

// ----- Google Drive: every hotel's backup also goes to the vendor's own Google Drive -----
// The Super Admin saves a Google OAuth client and presses "Connect Google Drive" once; the refresh
// token stays only in the Registry (never in any hotel's app). Scope drive.file: the cloud can see
// and change only the files it made itself, not the rest of the Drive.
// Each night a cron puts one gzip file per hotel in "HoReCa One Backups/<CODE> - <name>/" and keeps
// DRIVE_KEEP_DAYS days. Free Cloudflare plans allow ~50 outside calls per run, so each run does a
// small batch (DRIVE_BATCH) and the cron repeats every 15 minutes through the night.
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_ROOT = 'HoReCa One Backups';
const GTOKEN = env => (env.GOOGLE_OAUTH_BASE || 'https://oauth2.googleapis.com') + '/token';   // overridable only for local tests
const driveConf = async env => (await regJson(env, '/conf/get', { k: 'gdrive' })).v || {};
const driveSave = (env, v) => regCall(env, '/conf/set', { k: 'gdrive', v });

async function driveToken(env, c){
  const r = await fetch(GTOKEN(env), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.cid, client_secret: c.csec, refresh_token: c.refresh, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if(!r.ok || !j.access_token) throw new Error(j.error === 'invalid_grant' ? 'Google access was removed. Connect Google Drive again.' : 'Google login failed: ' + (j.error_description || j.error || r.status));
  return j.access_token;
}

let GAPI = 'https://www.googleapis.com';
async function gapi(tok, url, opt = {}){
  const r = await fetch(url.startsWith('http') ? url : GAPI + '/drive/v3/' + url,
    { ...opt, headers: { authorization: 'Bearer ' + tok, ...(opt.json ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) }, body: opt.json ? JSON.stringify(opt.json) : opt.body });
  if(!r.ok){ const t = await r.text().catch(() => ''); const e = new Error(`Google Drive ${r.status}: ${t.slice(0, 160)}`); e.status = r.status; throw e; }
  return r;
}

async function driveFolder(tok, name, parent){
  const j = await (await gapi(tok, 'files?fields=id', { method: 'POST', json: { name, mimeType: 'application/vnd.google-apps.folder', ...(parent ? { parents: [parent] } : {}) } })).json();
  return j.id;
}

// Resumable upload: works for any size (a big hotel can be tens of MB)
async function driveUpload(tok, name, parent, bytes, length){
  const len = length ?? bytes.length;
  const start = await gapi(tok, GAPI + '/upload/drive/v3/files?uploadType=resumable&fields=id',
    { method: 'POST', json: { name, parents: [parent], mimeType: 'application/gzip' }, headers: { 'X-Upload-Content-Type': 'application/gzip', 'X-Upload-Content-Length': String(len) } });
  const loc = start.headers.get('location');
  if(!loc) throw new Error('Google Drive did not start the upload');
  return (await (await gapi(tok, loc, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/gzip' } })).json()).id;
}

// Which backup files stay in Drive: name "<CODE> YYYY-MM-DD.json.gz"; files with another name are never deleted
function driveKeepFile(name, today, keep = 30){
  const m = /\s(\d{4}-\d{2}-\d{2})\.(?:json|setu\.db)\.gz$/.exec(String(name || ''));
  if(!m) return true;
  const age = Math.round((Date.parse(today) - Date.parse(m[1])) / DAY);
  if(age < keep) return true;
  if(age < 92 && new Date(m[1] + 'T00:00:00Z').getUTCDay() === 0) return true;
  return age < 400 && m[1].endsWith('-01');
}

const gzipBytes = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

// One run of the nightly job: the next batch of hotels not yet backed up today
async function driveBackupRun(env, opts = {}){
  if(env.GOOGLE_API_BASE) GAPI = env.GOOGLE_API_BASE;
  const c = await driveConf(env);
  if(!c.refresh) return { skipped: 'Google Drive is not connected' };
  const day = istDay(), keep = Math.max(3, +env.DRIVE_KEEP_DAYS || 30), batch = Math.max(1, Math.min(50, +opts.batch || +env.DRIVE_BATCH || 6));
  const done = c.done && c.doneDay === day ? c.done : {};
  const all = ((await regJson(env, '/list', {})).hotels || []).filter(h => h.code && h.status !== 'deleted');
  const todo = all.filter(h => !done[h.code]).slice(0, batch);
  const out = { day, total: all.length, done: Object.keys(done).length, now: [], errors: [] };
  if(!todo.length){ return out; }
  let tok;
  try{ tok = await driveToken(env, c); }
  catch(e){ await driveSave(env, { ...(await driveConf(env)), last: { at: Date.now(), ok: false, error: e.message } }); throw e; }
  const folders = { ...(c.folders || {}) };
  let root = c.root;
  for(const h of todo){
    try{
      const text = await (await hotelStub(env, h.code).fetch('https://hotel/internal/backup', { method: 'POST', body: '{}' })).text();
      const bytes = await gzipBytes(text);
      const put = async () => {
        if(!root) root = await driveFolder(tok, DRIVE_ROOT);
        if(!folders[h.code]) folders[h.code] = await driveFolder(tok, `${h.code} - ${String(h.name || '').replace(/[\\/]/g, ' ').slice(0, 60)}`, root);
        return driveUpload(tok, `${h.code} ${day}.json.gz`, folders[h.code], bytes);
      };
      try{ await put(); }
      catch(e){ if(e.status !== 404) throw e; root = root && e.message.includes(root) ? null : root; delete folders[h.code]; await put(); }   // folder was deleted in Drive: make it again
      // HoReCa One: the shop PC's whole database too, on Sundays and the 1st (the days the retention keeps longest)
      const dow = new Date(day + 'T00:00:00Z').getUTCDay();
      if(dow === 0 || day.endsWith('-01') || opts.full){
        const fr = await hotelStub(env, h.code).fetch('https://hotel/internal/fullbk', { method: 'POST', body: '{}' });
        if(fr.status === 200){
          // streamed from the hotel's storage straight to Google Drive (a big copy never sits in memory)
          const size = +fr.headers.get('x-backup-size') || 0;
          if(size > 0){
            const { readable, writable } = new FixedLengthStream(size);
            fr.body.pipeTo(writable).catch(() => {});
            await driveUpload(tok, `${h.code} ${day}.setu.db.gz`, folders[h.code], readable, size);
          } else {
            await driveUpload(tok, `${h.code} ${day}.setu.db.gz`, folders[h.code], new Uint8Array(await fr.arrayBuffer()));
          }
        }
      }
      // Retention (a year of history): every day for `keep` days, every Sunday for 3 months, the 1st of every month for 13 months
      const old = await (await gapi(tok, 'files?fields=files(id,name)&pageSize=100&q=' + encodeURIComponent(`'${folders[h.code]}' in parents and trashed = false`))).json();
      for(const f of (old.files || []).filter(f => !driveKeepFile(f.name, day, keep)).slice(0, 5)) await gapi(tok, 'files/' + f.id, { method: 'DELETE' }).catch(() => {});
      done[h.code] = bytes.length;
      out.now.push({ code: h.code, kb: Math.round(bytes.length / 1024) });
    }catch(e){
      out.errors.push({ code: h.code, error: e.message });
      done[h.code] = -1;   // try again tomorrow; one broken hotel must not block the others
    }
  }
  out.done = Object.keys(done).length;
  const latest = await driveConf(env);
  if(latest.refresh) await driveSave(env, { ...latest, root, folders, done, doneDay: day,
    last: { at: Date.now(), ok: !out.errors.length, day, sent: Object.values(done).filter(n => n > 0).length, failed: Object.values(done).filter(n => n < 0).length, total: all.length, error: out.errors.length ? `${out.errors[0].code}: ${out.errors[0].error}` : '' } });
  return out;
}

async function driveAdmin(request, env, body){
  const c = await driveConf(env);
  const redirect = new URL(request.url).origin + '/api/drive/callback';
  const view = v => json(200, { hasClient: !!(v.cid && v.csec), clientEnd: v.cid ? v.cid.slice(0, 12) : '', connected: !!v.refresh, email: v.email || '',
    last: v.last || null, redirect, keepDays: Math.max(3, +env.DRIVE_KEEP_DAYS || 30), batch: Math.max(1, +env.DRIVE_BATCH || 6) });
  if(body.set){
    const cid = String(body.clientId || '').trim(), csec = String(body.clientSecret || '').trim();
    if(cid && !/^[0-9]+-[a-z0-9_]+\.apps\.googleusercontent\.com$/.test(cid)) return json(400, { error: 'This does not look like a Google OAuth Client ID (…apps.googleusercontent.com)' });
    if(csec && !/^[A-Za-z0-9_-]{20,80}$/.test(csec)) return json(400, { error: 'This does not look like a Google Client Secret' });
    const nv = { ...c, cid: cid || c.cid || '', csec: csec || c.csec || '' };
    if(cid && cid !== c.cid){ delete nv.refresh; delete nv.email; }   // new client: connect again
    await driveSave(env, nv);
    return view(nv);
  }
  if(body.start){
    if(!c.cid || !c.csec) return json(400, { error: 'Save the Client ID and Client Secret first' });
    const state = [...crypto.getRandomValues(new Uint8Array(18))].map(b => b.toString(16).padStart(2, '0')).join('');
    await driveSave(env, { ...c, state, stateUntil: Date.now() + 15 * 60000 });
    const q = new URLSearchParams({ client_id: c.cid, redirect_uri: redirect, response_type: 'code', scope: DRIVE_SCOPE, access_type: 'offline', prompt: 'consent', state });
    return json(200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q });
  }
  if(body.disconnect){
    const nv = { cid: c.cid, csec: c.csec };
    await driveSave(env, nv);
    return view(nv);
  }
  if(body.run){
    try{ const r = await driveBackupRun(env, { batch: body.batch }); return json(200, { ...r, status: JSON.parse(await (await view(await driveConf(env))).text()) }); }
    catch(e){ return json(400, { error: e.message }); }
  }
  return view(c);
}

// Google sends the browser back here after "Allow". The one-time state proves the Super Admin started it.
async function driveCallback(request, env){
  if(env.GOOGLE_API_BASE) GAPI = env.GOOGLE_API_BASE;
  const url = new URL(request.url), c = await driveConf(env);
  const page = (ok, msg) => new Response(`<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;padding:32px;max-width:520px;margin:auto"><h2 style="color:${ok ? '#15803d' : '#b91c1c'}">${ok ? 'Google Drive connected' : 'Not connected'}</h2><p>${msg.replace(/[<>&]/g, '')}</p><p><a href="/admin.html">Back to Super Admin</a></p></body>`, { status: ok ? 200 : 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  const state = url.searchParams.get('state') || '';
  if(!c.state || !sameText(state, c.state) || Date.now() > (+c.stateUntil || 0)) return page(false, 'This link is old or was not started from Super Admin. Press "Connect Google Drive" again.');
  if(url.searchParams.get('error')) { await driveSave(env, { ...c, state: '', stateUntil: 0 }); return page(false, 'Google access was not allowed.'); }
  const r = await fetch(GTOKEN(env), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: c.cid, client_secret: c.csec, redirect_uri: url.origin + '/api/drive/callback', grant_type: 'authorization_code' }) });
  const j = await r.json().catch(() => ({}));
  if(!r.ok || !j.refresh_token) return page(false, 'Google did not give access: ' + (j.error_description || j.error || r.status));
  let email = '';
  try{ email = ((await (await gapi(j.access_token, 'about?fields=user(emailAddress)')).json()).user || {}).emailAddress || ''; }catch(e){}
  await driveSave(env, { cid: c.cid, csec: c.csec, refresh: j.refresh_token, email, connectedAt: Date.now() });
  return page(true, `Backups of every hotel will go to ${email || 'this Google account'} every night, in the folder "${DRIVE_ROOT}".`);
}

// ----- Cloud QR for the HoReCa One desktop app: guests order over their own internet -----
// The desktop PC publishes its menu and table tokens (sync key), pulls new orders and calls every few seconds,
// and sends back each table's order status. Guests open /o/<HOTEL>/<table token>. Prices and items always come
// from the published menu; the PC still accepts or rejects each order.
// Owner view page (source: cloud/src/owner-page.html), served at /r/<HOTEL>; the key arrives once in the link's #fragment.
const OWNER_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#F5F5F7\">\n<meta name=\"robots\" content=\"noindex\">\n<title>HoReCa One</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--line:#E8E8ED;--blue:#0071E3;--soft:#E8F2FD;--green:#1A7F37;--gsoft:#E8F5EC;--red:#D70015;--rsoft:#FDECEE;--amber:#C93400;--asoft:#FFF4E5}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nheader{position:sticky;top:0;z-index:5;background:rgba(245,245,247,.92);backdrop-filter:blur(16px);padding:calc(14px + env(safe-area-inset-top)) 18px 10px}\nh1{margin:0;font-size:28px;font-weight:800;letter-spacing:-.035em}\n.sub{color:var(--mute);font-size:14px;font-weight:600;margin-top:2px}\nmain{padding:6px 14px 40px;max-width:640px;margin:0 auto}\n.card{background:var(--card);border-radius:20px;padding:16px;margin-bottom:12px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05)}\n.card h3{margin:0 0 10px;font-size:15px;color:var(--mute);font-weight:700}\n.big{font-size:34px;font-weight:800;letter-spacing:-.04em}\n.row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 0;font-size:15px}\n.row+.row{border-top:1px solid var(--line)}\n.muted{color:var(--mute)} .b{font-weight:700}\n.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}\n.two .card{margin:0 0 12px}\n.mid{font-size:22px;font-weight:800;letter-spacing:-.03em}\n.badge{font-size:11px;font-weight:700;border-radius:999px;padding:3px 9px;white-space:nowrap}\n.badge.g{background:var(--gsoft);color:var(--green)} .badge.r{background:var(--rsoft);color:var(--red)} .badge.a{background:var(--asoft);color:var(--amber)}\n.strike{text-decoration:line-through;color:var(--mute)}\n.warn{background:var(--asoft);color:var(--amber);border-radius:16px;padding:12px 14px;font-weight:600;font-size:14px;margin-bottom:12px}\n.msg{text-align:center;padding:70px 24px}\n.msg b{display:block;font-size:22px;margin-bottom:8px}\n.msg p{color:var(--mute);line-height:1.5}\n.link{border:0;background:none;color:var(--blue);font-weight:600;font-size:14px;padding:0}\n.foot{text-align:center;color:var(--mute);font-size:12px;margin-top:20px}\n</style>\n</head>\n<body>\n<header><div class=\"sub\" id=\"sub\">HoReCa One</div><h1 id=\"shop\">Today</h1></header>\n<main id=\"main\"><div class=\"msg\"><b>Loading\u2026</b></div></main>\n<script>\nconst hotel = (location.pathname.split('/').filter(Boolean)[1] || '').toUpperCase()\nconst KEY = 'ho_owner_' + hotel\nconst store = { get: () => { try { return localStorage.getItem(KEY) || '' } catch { return '' } }, set: (v) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY) } catch {} } }\n// the key comes once in the link (#...), then lives only on this phone\nconst fromLink = location.hash.slice(1)\nif (/^[0-9a-f]{64}$/.test(fromLink)) { store.set(fromLink); history.replaceState(null, '', location.pathname) }\nconst $ = (id) => document.getElementById(id)\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]))\nconst rs = (p) => '\u20b9' + ((p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })\nconst time = (iso) => iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : ''\nconst ago = (iso) => { const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago` }\nfunction closed(title, text) {\n  $('main').innerHTML = `<div class=\"msg\"><b>${esc(title)}</b><p>${text}</p></div><div class=\"foot\">HoReCa One \u00b7 Help 92772 08955</div>`\n}\nasync function load() {\n  const key = store.get()\n  if (!key) return closed('Open this from the phone app', 'In the HoReCa One app on the shop Wi-Fi, go to <b>Me \u2192 See the shop from anywhere</b>.')\n  let r, d = {}\n  try { r = await fetch('/api/relay/r/snap', { headers: { 'X-Setu-Hotel': hotel, 'X-Remote-Key': key }, cache: 'no-store' }); d = await r.json() } catch { return }\n  if (r.status === 401) { store.set(''); return closed('This link is closed', 'The phone was signed out on the shop PC. Open it again from the app: <b>Me \u2192 See the shop from anywhere</b>.') }\n  if (!r.ok) return closed('Not available', esc(d.error || 'Please try again in a minute.'))\n  draw(d.snap, d.at)\n}\nfunction draw(s, at) {\n  $('shop').textContent = s.shop || 'Today'; document.title = s.shop || 'HoReCa One'\n  $('sub').textContent = `Updated ${ago(at)} \u00b7 ${new Date(s.today + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}`\n  const b = s.day_book, sm = s.summary\n  const stale = Date.now() - new Date(at).getTime() > 5 * 60000\n  let h = stale ? `<div class=\"warn\">Last update ${ago(at)}. The shop PC may be off or without internet; numbers may be old.</div>` : ''\n  h += `<div class=\"card\"><h3>Sale today</h3><div class=\"big\">${rs(b.sales)}</div>\n    <div class=\"muted b\" style=\"margin-top:2px\">${b.bills} bills \u00b7 GST ${rs(b.gst)}${b.discount ? ' \u00b7 Discount ' + rs(b.discount) : ''}</div>\n    <div style=\"margin-top:10px\">${b.by_mode.map(([m, n, a]) => `<div class=\"row\"><span>${esc(m === 'Credit' ? 'Due' : m)} <span class=\"muted\">\u00b7 ${n}</span></span><b>${rs(a)}</b></div>`).join('')}</div>\n    ${sm.cancelled[0] || sm.deleted[0] ? `<div class=\"row\"><span class=\"muted\">Not in sale: Cancelled ${sm.cancelled[0]} (${rs(sm.cancelled[1])}) \u00b7 Deleted ${sm.deleted[0]} (${rs(sm.deleted[1])})</span></div>` : ''}\n    <div class=\"row\"><span>Cash in hand</span><b>${rs(b.cash_in_hand)}</b></div>\n    <div class=\"row\"><span>Expenses</span><b>${rs(b.expense)}</b></div></div>`\n  if (s.hotel) { const x = s.hotel; h += `<div class=\"card\"><h3>Rooms</h3><div class=\"big\">${x.occupied} / ${x.rooms}</div><div class=\"muted b\" style=\"margin-top:2px\">occupied \u00b7 ${x.rooms ? Math.round(x.occupied / x.rooms * 100) : 0}%</div><div class=\"row\"><span>Arriving today</span><b>${x.arrivals}</b></div><div class=\"row\"><span>Check-out today</span><b>${x.departures}</b></div><div class=\"row\"><span>Free \u00b7 cleaning \u00b7 maintenance</span><b>${x.available} \u00b7 ${x.cleaning} \u00b7 ${x.maintenance}</b></div><div class=\"row\"><span>Room rent tonight</span><b>${rs(x.tonight)}</b></div></div>` }\n  h += `<div class=\"two\"><div class=\"card\"><h3>Yesterday</h3><div class=\"mid\">${rs(s.yesterday.total)}</div><div class=\"muted b\">${s.yesterday.bills} bills</div></div>\n    <div class=\"card\"><h3>This month</h3><div class=\"mid\">${rs(s.month.total)}</div><div class=\"muted b\">${s.month.bills} bills</div></div></div>`\n  h += `<div class=\"card\"><h3>Running now</h3>${s.open.length ? s.open.map((t) => `<div class=\"row\"><span><b>${esc(t.name)}</b> <span class=\"muted\">${t.since ? 'since ' + time(t.since) : ''}</span></span><b>${rs(t.amount)}</b></div>`).join('') : '<div class=\"muted\">No table running</div>'}\n    ${s.calls ? `<div class=\"row\"><span class=\"badge a\">${s.calls} guest call${s.calls > 1 ? 's' : ''} waiting</span></div>` : ''}</div>`\n  h += `<div class=\"card\"><h3>Bills today</h3>${s.bills.length ? s.bills.map((x) => {\n    const gone = x.mode === 'Cancelled' || x.mode === 'Deleted'\n    return `<div class=\"row\"><span><b class=\"${gone ? 'strike' : ''}\">${esc(x.no)}</b><br><span class=\"muted\" style=\"font-size:13px\">${time(x.created_at)}${x.customer ? ' \u00b7 ' + esc(x.customer) : ''}${x.user ? ' \u00b7 ' + esc(x.user) : ''}</span></span>\n      <span style=\"text-align:right\"><b class=\"${gone ? 'strike' : ''}\">${rs(x.total)}</b><br><span class=\"badge ${gone ? 'r' : x.mode.includes('Credit') ? 'a' : 'g'}\">${esc(x.mode.replace(/Credit/g, 'Due'))}</span></span></div>`\n  }).join('') : '<div class=\"muted\">No bills yet today</div>'}</div>`\n  h += `<div class=\"foot\">Read only \u00b7 updates by itself<br><button class=\"link\" type=\"button\" id=\"forget\">Remove from this phone</button><br><br>HoReCa One \u00b7 Help 92772 08955</div>`\n  $('main').innerHTML = h\n  $('forget').onclick = () => { store.set(''); load() }\n}\nload()\nsetInterval(load, 30000)\ndocument.addEventListener('visibilitychange', () => { if (!document.hidden) load() })\n</script>\n</body>\n</html>\n";
const RELAY_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<title>Menu</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--line:#E8E8ED;--blue:#0071E3;--green:#1A7F37;--red:#D70015}\n*{box-sizing:border-box}\nbody{margin:0;font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nheader{position:sticky;top:0;z-index:5;background:rgba(245,245,247,.9);backdrop-filter:blur(16px);padding:16px 18px 10px}\nh1{margin:0;font-size:26px;font-weight:800;letter-spacing:-.03em}\n.sub{color:var(--mute);font-size:14px;font-weight:600;margin-top:2px}\n.cats{display:flex;gap:8px;overflow-x:auto;padding:12px 0 4px;scrollbar-width:none}\n.cats button{flex:0 0 auto;height:34px;padding:0 14px;border:0;border-radius:999px;background:#fff;color:var(--mute);font-family:inherit;font-weight:600;font-size:13px;box-shadow:0 1px 2px rgba(0,0,0,.06)}\n.cats button.on{background:var(--ink);color:#fff}\nmain{padding:4px 14px 140px}\nh2{font-size:15px;color:var(--mute);margin:18px 6px 8px}\n.item{display:flex;align-items:center;gap:12px;background:var(--card);border-radius:18px;padding:14px;margin-bottom:10px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05)}\n.dot{width:14px;height:14px;border:2px solid var(--green);border-radius:3px;display:flex;align-items:center;justify-content:center;flex:0 0 auto}\n.dot i{width:6px;height:6px;border-radius:50%;background:var(--green)}\n.dot.nv{border-color:var(--red)} .dot.nv i{background:var(--red)}\n.nm{flex:1;min-width:0}.nm b{display:block;font-size:15px}.nm span{font-size:14px;color:var(--mute)}\n.add{height:36px;min-width:76px;border:0;border-radius:999px;background:#E8F2FD;color:var(--blue);font-family:inherit;font-weight:700;font-size:14px}\n.qty{display:flex;align-items:center;background:#F2F2F7;border-radius:999px}\n.qty button{width:36px;height:36px;border:0;background:none;font-family:inherit;font-weight:700;font-size:18px;color:var(--ink)}\n.qty b{min-width:22px;text-align:center}\n.bar{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));display:none}\n.bar button{width:100%;height:56px;border:0;border-radius:18px;background:var(--blue);color:#fff;font-family:inherit;font-weight:700;font-size:16px;box-shadow:0 10px 24px -10px var(--blue)}\n.sheet{position:fixed;inset:0;background:rgba(0,0,0,.35);display:none;align-items:flex-end;z-index:10}\n.panel{background:#fff;width:100%;border-radius:24px 24px 0 0;padding:20px 18px calc(20px + env(safe-area-inset-bottom));max-height:88vh;overflow:auto}\n.panel h3{margin:0 0 12px;font-size:20px}\n.row{display:flex;justify-content:space-between;font-size:15px;padding:6px 0}\nlabel{display:block;font-size:13px;font-weight:600;color:var(--mute);margin-top:12px}\ninput{width:100%;height:46px;border:0;border-radius:12px;background:#F2F2F7;padding:0 14px;font-family:inherit;font-weight:500;font-size:16px;margin-top:6px}\n.total{font-size:22px;font-weight:800;border-top:1px dashed var(--line);margin-top:8px;padding-top:10px}\n.note{font-size:12px;color:var(--mute);margin-top:4px}\n.msg{text-align:center;padding:60px 24px}\n.msg b{display:block;font-size:22px;margin-bottom:8px}\n.err{color:var(--red);font-size:14px;font-weight:600;margin-top:10px;min-height:18px}\nmain{padding-bottom:190px}\n.mine{background:var(--card);border-radius:18px;padding:14px 16px;margin:10px 0 4px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05);display:none}\n.mine h4{margin:0 0 6px;font-size:15px}.mine .row{font-size:14px;padding:4px 0}\n.st{font-size:11px;font-weight:700;border-radius:999px;padding:2px 8px;margin-left:6px}\n.st.kitchen{background:#E8F5EC;color:var(--green)}.st.added{background:#E8F2FD;color:var(--blue)}.st.waiting{background:#FFF4E5;color:#C93400}\n.svc{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));display:grid;grid-template-columns:repeat(3,1fr);gap:8px;z-index:4}\n.svc button{height:48px;border:0;border-radius:16px;background:#fff;color:var(--ink);font-family:inherit;font-weight:700;font-size:14px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 8px 20px rgba(0,0,0,.08)}\n.svc button.on{background:#E8F5EC;color:var(--green)}\n.bar{bottom:calc(70px + env(safe-area-inset-bottom))!important}\n.toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);background:#1D1D1F;color:#fff;border-radius:999px;padding:10px 18px;font-weight:600;font-size:14px;display:none;z-index:20}\n</style>\n</head>\n<body>\n<header><h1 id=\"shop\">Menu</h1><div class=\"sub\" id=\"table\">Loading\u2026</div><div class=\"cats\" id=\"cats\"></div></header>\n<main><div class=\"mine\" id=\"mine\"></div><div id=\"list\"></div></main>\n<div class=\"svc\" id=\"svc\"><button type=\"button\" data-call=\"waiter\">Call waiter</button><button type=\"button\" data-call=\"water\">Water</button><button type=\"button\" data-call=\"bill\">Bill please</button></div>\n<div class=\"toast\" id=\"toast\"></div>\n<div class=\"bar\" id=\"bar\"><button id=\"view\" type=\"button\">View order</button></div>\n<div class=\"sheet\" id=\"sheet\">\n  <div class=\"panel\">\n    <h3>Your order</h3>\n    <div id=\"lines\"></div>\n    <div class=\"row total\"><span>Total</span><span id=\"tot\"></span></div>\n    <div class=\"note\">Includes GST. Pay at the counter or to your waiter.</div>\n    <label for=\"nm\">Your name (optional)</label><input id=\"nm\" autocomplete=\"name\" maxlength=\"60\">\n    <label for=\"ph\">Mobile for your bill on WhatsApp (optional)</label><input id=\"ph\" inputmode=\"tel\" autocomplete=\"tel\" maxlength=\"14\">\n    <div class=\"err\" id=\"err\"></div>\n    <button id=\"send\" type=\"button\" style=\"width:100%;height:56px;border:0;border-radius:18px;background:var(--blue);color:#fff;font-family:inherit;font-weight:700;font-size:16px;margin-top:6px\">Send order</button>\n    <button id=\"close\" type=\"button\" style=\"width:100%;height:46px;border:0;background:none;color:var(--mute);font-family:inherit;font-weight:600;font-size:15px;margin-top:6px\">Add more items</button>\n  </div>\n</div>\n<script>\nconst parts = location.pathname.split('/').filter(Boolean), token = parts[2] || '', hotel = (parts[1] || '').toUpperCase()\nconst H = { 'X-Setu-Hotel': hotel }\nconst JH = { 'Content-Type': 'application/json', 'X-Setu-Hotel': hotel }\nconst rs = p => '\u20b9' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })\nlet items = [], cart = {}, activeCat = 'All'\nlet orderId = ''\nconst cid = () => (orderId ||= Math.random().toString(36).slice(2) + Date.now().toString(36))\nconst $ = id => document.getElementById(id)\nfunction esc(s){return String(s).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]))}\nasync function load(){\n  try{\n    const r = await fetch('/api/relay/g/menu?t=' + encodeURIComponent(token), { headers: H }); const d = await r.json()\n    if(!r.ok) throw new Error(d.error || 'Menu not available')\n    items = d.items; $('shop').textContent = d.shop || 'Menu'; $('table').textContent = 'Table ' + d.table; document.title = d.shop || 'Menu'\n    render()\n  }catch(e){ $('list').innerHTML = '<div class=\"msg\"><b>Menu not available</b>' + esc(e.message) + '</div>'; $('table').textContent='' }\n}\nfunction render(){\n  const cats = ['All', ...new Set(items.map(i => i.cat))]\n  $('cats').innerHTML = cats.map(c => `<button type=\"button\" class=\"${c===activeCat?'on':''}\" data-c=\"${esc(c)}\">${esc(c)}</button>`).join('')\n  const shown = items.filter(i => activeCat==='All' || i.cat===activeCat)\n  let html = '', last = ''\n  for(const i of shown){\n    if(i.cat !== last){ html += `<h2>${esc(i.cat)}</h2>`; last = i.cat }\n    const q = cart[i.id] || 0\n    html += `<div class=\"item\"><span class=\"dot ${i.veg?'':'nv'}\" aria-label=\"${i.veg?'Veg':'Non-veg'}\"><i></i></span><div class=\"nm\"><b>${esc(i.name)}</b><span>${rs(i.price)}</span></div>` +\n      (q ? `<div class=\"qty\"><button type=\"button\" aria-label=\"Remove one\" data-m=\"${i.id}\">\u2212</button><b>${q}</b><button type=\"button\" aria-label=\"Add one\" data-p=\"${i.id}\">+</button></div>`\n         : `<button class=\"add\" type=\"button\" data-p=\"${i.id}\">Add</button>`) + '</div>'\n  }\n  $('list').innerHTML = html\n  const n = Object.values(cart).reduce((a,b)=>a+b,0)\n  $('bar').style.display = n ? 'block' : 'none'\n  $('view').textContent = `View order \u00b7 ${n} item${n>1?'s':''} \u00b7 ${rs(total())}`\n}\nfunction total(){ return Math.round(items.reduce((s,i)=> s + (cart[i.id]||0) * i.price * (1 + i.gst/100), 0)) }\ndocument.addEventListener('click', e => {\n  const t = e.target.closest('button'); if(!t) return\n  if(t.dataset.c){ activeCat = t.dataset.c; render() }\n  if(t.dataset.p){ const id=+t.dataset.p; cart[id]=Math.min((cart[id]||0)+1,20); render() }\n  if(t.dataset.m){ const id=+t.dataset.m; cart[id]=(cart[id]||0)-1; if(cart[id]<=0) delete cart[id]; render() }\n})\n$('view').onclick = () => {\n  $('lines').innerHTML = items.filter(i=>cart[i.id]).map(i=>`<div class=\"row\"><span>${cart[i.id]} \u00d7 ${esc(i.name)}</span><span>${rs(cart[i.id]*i.price)}</span></div>`).join('')\n  $('tot').textContent = rs(total()); $('err').textContent=''; $('sheet').style.display='flex'\n}\n$('close').onclick = () => $('sheet').style.display='none'\n$('send').onclick = async () => {\n  const btn = $('send'); btn.disabled = true; btn.textContent = 'Sending\u2026'\n  try{\n    const lines = Object.entries(cart).map(([id,qty])=>({item_id:+id, qty, note:''}))\n    const r = await fetch('/api/relay/g/order', {method:'POST', headers:JH, body: JSON.stringify({t:token, cid: cid(), name:$('nm').value, phone:$('ph').value, lines})})\n    const d = await r.json(); if(!r.ok) throw new Error(d.error || 'Could not send')\n    cart = {}; orderId = ''; $('sheet').style.display='none'; render(); status()\n    toast('Order sent. Staff will confirm it shortly.'); window.scrollTo({top:0,behavior:'smooth'})\n  }catch(e){ $('err').textContent = e.message } finally { btn.disabled=false; btn.textContent='Send order' }\n}\nconst LBL = { kitchen: 'In kitchen', added: 'Added', waiting: 'Waiting for staff' }\nfunction toast(t){ const x=$('toast'); x.textContent=t; x.style.display='block'; clearTimeout(toast.t); toast.t=setTimeout(()=>x.style.display='none',2600) }\nasync function status(){\n  try{\n    const r = await fetch('/api/relay/g/status?t=' + encodeURIComponent(token), { headers: H }); if(!r.ok) return\n    const d = await r.json()\n    const m = $('mine')\n    if(!d.lines.length){ m.style.display='none' } else {\n      m.innerHTML = '<h4>Your order so far</h4>' + d.lines.map(l=>`<div class=\"row\"><span>${l.qty} \u00d7 ${esc(l.name)}<span class=\"st ${l.status}\">${LBL[l.status]||''}</span></span><span>${rs(l.amount)}</span></div>`).join('') + `<div class=\"row total\"><span>Total so far</span><span>${rs(d.total)}</span></div>`\n      m.style.display='block'\n    }\n    document.querySelectorAll('[data-call]').forEach(b=>b.classList.toggle('on', d.calls.includes(b.dataset.call)))\n  }catch(e){}\n}\ndocument.addEventListener('click', async e => {\n  const b = e.target.closest('[data-call]'); if(!b) return\n  try{\n    const r = await fetch('/api/relay/g/call', {method:'POST', headers:JH, body: JSON.stringify({t:token, kind:b.dataset.call})})\n    const d = await r.json(); if(!r.ok) throw new Error(d.error || 'Could not send')\n    toast({waiter:'Waiter is on the way', water:'Water is on the way', bill:'Your bill is being prepared'}[b.dataset.call]); status()\n  }catch(err){ toast(err.message) }\n})\nload(); status(); setInterval(status, 8000)\n</script>\n</body>\n</html>\n";
const RELAY_PUBLISH_MAX = 600_000;
// HoReCa One online booking page (/book/<HOTEL>): room types, free rooms and rates come from the hotel's PC
const BOOK_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#F5F5F7\">\n<title>Book a room</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--line:#E8E8ED;--blue:#0071E3;--soft:#E8F2FD;--green:#1A7F37;--gsoft:#E8F5EC;--red:#D70015;--rsoft:#FDECEE}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nheader{padding:calc(18px + env(safe-area-inset-top)) 18px 6px;max-width:640px;margin:0 auto}\nh1{margin:0;font-size:28px;font-weight:800;letter-spacing:-.035em}\n.sub{color:var(--mute);font-size:14px;font-weight:600;margin-top:4px;line-height:1.45}\nmain{padding:8px 14px 40px;max-width:640px;margin:0 auto}\n.card{background:var(--card);border-radius:20px;padding:16px;margin-bottom:12px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05)}\n.card h3{margin:0 0 10px;font-size:15px;color:var(--mute);font-weight:700}\nlabel{display:block;font-size:13px;font-weight:600;color:var(--mute);margin:10px 0 6px}\ninput,select,textarea{width:100%;height:46px;border:0;border-radius:14px;background:#F0F0F3;padding:0 14px;font:inherit;font-size:16px;color:var(--ink)}\ntextarea{height:70px;padding:12px 14px}\n.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.room{display:flex;align-items:center;gap:12px;padding:14px;border-radius:16px;border:2px solid transparent;background:#F7F7F9;margin-bottom:8px;cursor:pointer}\n.room.on{border-color:var(--blue);background:var(--soft)}\n.room.off{opacity:.45;cursor:default}\n.room b{font-size:16px}.room .muted{font-size:13px}\n.price{margin-left:auto;text-align:right;font-weight:800}\n.muted{color:var(--mute)}\n.btn{width:100%;height:54px;border:0;border-radius:18px;background:var(--blue);color:#fff;font:inherit;font-weight:700;font-size:16px;margin-top:14px;cursor:pointer}\n.btn:disabled{opacity:.5}\n.err{color:var(--red);font-weight:600;font-size:14px;margin-top:10px}\n.ok{background:var(--gsoft);color:var(--green)}\n.msg{text-align:center;padding:60px 24px}.msg b{display:block;font-size:22px;margin-bottom:8px}.msg p{color:var(--mute);line-height:1.5}\n.foot{text-align:center;color:var(--mute);font-size:12px;margin-top:20px}\n</style>\n</head>\n<body>\n<header><h1 id=\"shop\">Book a room</h1><div class=\"sub\" id=\"sub\"></div></header>\n<main id=\"main\"><div class=\"msg\"><b>Loading\u2026</b></div></main>\n<script>\nconst hotel = (location.pathname.split('/').filter(Boolean)[1] || '').toUpperCase()\nconst $ = (id) => document.getElementById(id)\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]))\nconst rs = (p) => '\u20b9' + Math.round((p || 0) / 100).toLocaleString('en-IN')\nconst api = async (p, body) => {\n  const r = await fetch('/api/relay/b/' + p, { method: body ? 'POST' : 'GET', headers: { 'X-Setu-Hotel': hotel, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })\n  const d = await r.json().catch(() => ({}))\n  if (!r.ok) throw new Error(d.error || 'Please try again')\n  return d\n}\nlet info = null, pick = '', mine = null\ntry { mine = JSON.parse(localStorage.getItem('ho_book_' + hotel) || 'null') } catch {}\nconst addDays = (d, n) => { const x = new Date(d + 'T00:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA') }\nfunction closed(t, p) { $('main').innerHTML = `<div class=\"msg\"><b>${esc(t)}</b><p>${p}</p></div>` }\nasync function load() {\n  try { info = await api('info') } catch (e) { return closed('Online booking is not open', esc(e.message)) }\n  if (!info.on) return closed('Online booking is closed', 'Please call the hotel to book.' + (info.phone ? ` <a href=\"tel:${esc(info.phone)}\">${esc(info.phone)}</a>` : ''))\n  $('shop').textContent = info.shop || 'Book a room'; document.title = 'Book \u00b7 ' + (info.shop || '')\n  $('sub').innerHTML = esc(info.address || '') + (info.phone ? ` \u00b7 <a href=\"tel:${esc(info.phone)}\">${esc(info.phone)}</a>` : '')\n  if (mine && mine.id) return status()\n  form()\n}\nfunction form() {\n  const today = new Date().toLocaleDateString('en-CA')\n  const from = info.from > today ? info.from : today\n  $('main').innerHTML = `<div class=\"card\"><h3>Your stay</h3>\n    <div class=\"two\"><div><label for=\"in\">Check-in</label><input id=\"in\" type=\"date\" min=\"${from}\" max=\"${addDays(info.from, 119)}\" value=\"${from}\"></div>\n    <div><label for=\"n\">Nights</label><select id=\"n\">${Array.from({ length: 14 }, (_, i) => `<option>${i + 1}</option>`).join('')}</select></div></div>\n    <div class=\"two\"><div><label for=\"rc\">Rooms</label><select id=\"rc\">${[1, 2, 3, 4, 5].map((i) => `<option>${i}</option>`).join('')}</select></div>\n    <div><label for=\"g\">Guests</label><select id=\"g\">${Array.from({ length: 10 }, (_, i) => `<option ${i === 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select></div></div></div>\n    <div class=\"card\"><h3>Choose a room</h3><div id=\"types\"></div></div>\n    <div class=\"card\"><h3>Your details</h3>\n    <label for=\"nm\">Name</label><input id=\"nm\" autocomplete=\"name\">\n    <label for=\"ph\">Mobile (confirmation on WhatsApp)</label><input id=\"ph\" inputmode=\"numeric\" maxlength=\"10\" autocomplete=\"tel\">\n    <label for=\"nt\">Note (optional)</label><textarea id=\"nt\" maxlength=\"200\" placeholder=\"Arrival time, extra bed\u2026\"></textarea>\n    ${info.note ? `<p class=\"muted\" style=\"font-size:13px;line-height:1.45\">${esc(info.note)}</p>` : ''}\n    <div class=\"err\" id=\"err\"></div>\n    <button class=\"btn\" id=\"go\" type=\"button\">Send booking request</button>\n    <p class=\"muted\" style=\"font-size:12px;text-align:center\">Pay at the hotel. Check-in from ${esc(info.checkin || '12:00')}.</p></div>\n    <div class=\"foot\">Powered by HoReCa One</div>`\n  ;['in', 'n', 'rc'].forEach((id) => ($(id).onchange = types))\n  $('ph').oninput = (e) => (e.target.value = e.target.value.replace(/\\D/g, '').slice(0, 10))\n  $('go').onclick = send\n  types()\n}\nfunction quote(t) {\n  const k = Math.round((new Date($('in').value + 'T00:00:00') - new Date(info.from + 'T00:00:00')) / 864e5), n = +$('n').value, rc = +$('rc').value\n  if (isNaN(k) || k < 0 || k + n > t.free.length) return null\n  const free = Math.min(...t.free.slice(k, k + n))\n  const base = t.rates.slice(k, k + n).reduce((a, b) => a + b, 0)\n  return { free, total: Math.round(base * (100 + t.gst) / 100) * rc, perNight: Math.round(base / n * (100 + t.gst) / 100) }\n}\nfunction types() {\n  const rc = +$('rc').value\n  $('types').innerHTML = info.types.map((t) => {\n    const q = quote(t)\n    const ok = q && q.free >= rc\n    if (!ok && pick === t.type) pick = ''\n    return `<div class=\"room ${ok ? (pick === t.type ? 'on' : '') : 'off'}\" data-t=\"${esc(t.type)}\"><div><b>${esc(t.type)}</b><div class=\"muted\">Up to ${t.capacity} guests \u00b7 ${q ? (q.free ? q.free + ' free' : 'Sold out') : 'Not open yet'}</div></div>\n      <div class=\"price\">${q ? rs(q.perNight) + '<div class=\"muted\" style=\"font-weight:600;font-size:12px\">per night incl. GST</div>' : ''}${ok && rc * +$('n').value > 1 ? `<div style=\"font-size:13px\">${rs(q.total)} total</div>` : ''}</div></div>`\n  }).join('') || '<div class=\"muted\">No rooms are listed.</div>'\n  document.querySelectorAll('.room').forEach((el) => { if (!el.classList.contains('off')) el.onclick = () => { pick = el.dataset.t; types() } })\n}\nasync function send() {\n  $('err').textContent = ''\n  if (!pick) return ($('err').textContent = 'Choose a room')\n  const name = $('nm').value.trim(), phone = $('ph').value\n  if (name.length < 2) return ($('err').textContent = 'Enter your name')\n  if (!/^[6-9]\\d{9}$/.test(phone)) return ($('err').textContent = 'Enter a 10-digit mobile number')\n  $('go').disabled = true\n  try {\n    const cid = Math.random().toString(36).slice(2) + Date.now().toString(36)\n    const r = await api('request', { cid, type: pick, start: $('in').value, nights: +$('n').value, rooms: +$('rc').value, guests: +$('g').value, guest: name, phone, note: $('nt').value })\n    mine = { id: r.id, at: Date.now() }\n    try { localStorage.setItem('ho_book_' + hotel, JSON.stringify(mine)) } catch {}\n    status()\n  } catch (e) { $('err').textContent = e.message; $('go').disabled = false }\n}\nasync function status() {\n  let d\n  try { d = await api('status?id=' + encodeURIComponent(mine.id)) } catch (e) { mine = null; try { localStorage.removeItem('ho_book_' + hotel) } catch {} ; return form() }\n  const again = `<button class=\"btn\" id=\"new\" type=\"button\" style=\"background:#E8E8ED;color:var(--ink)\">Make another booking</button>`\n  if (d.status === 'confirmed') $('main').innerHTML = `<div class=\"card ok\"><b style=\"font-size:20px\">Booking confirmed</b><p>${esc(d.type)} \u00b7 ${esc(d.start)} \u00b7 ${d.nights} night${d.nights > 1 ? 's' : ''}${d.rooms && d.rooms.length ? ' \u00b7 Room ' + d.rooms.map(esc).join(', ') : ''}<br>About ${rs(d.total)} incl. GST, pay at the hotel. The confirmation comes on WhatsApp.</p></div>${again}`\n  else if (d.status === 'declined') $('main').innerHTML = `<div class=\"card\"><b style=\"font-size:20px\">Not booked</b><p>${esc(d.msg || 'Sorry, these dates are not available.')}</p></div>${again}`\n  else { $('main').innerHTML = `<div class=\"card\"><b style=\"font-size:20px\">Request sent</b><p class=\"muted\">The hotel is confirming your room. This page updates by itself; the confirmation also comes on WhatsApp.</p></div>${again}`; setTimeout(status, 8000) }\n  $('new').onclick = () => { mine = null; try { localStorage.removeItem('ho_book_' + hotel) } catch {}; form() }\n}\nload()\n</script>\n</body>\n</html>\n";
// Online check-in page (/ci/<HOTEL>/<token>, source: cloud/src/checkin-page.html; embed again after editing it)
const CHECKIN_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#F5F5F7\">\n<meta name=\"robots\" content=\"noindex\">\n<title>Online check-in</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--line:#E8E8ED;--blue:#0071E3;--soft:#E8F2FD;--green:#1A7F37;--gsoft:#E8F5EC;--red:#D70015}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nheader{padding:calc(18px + env(safe-area-inset-top)) 18px 6px;max-width:640px;margin:0 auto}\nh1{margin:0;font-size:28px;font-weight:800;letter-spacing:-.035em}\n.sub{color:var(--mute);font-size:14px;font-weight:600;margin-top:4px;line-height:1.45}\nmain{padding:8px 14px 40px;max-width:640px;margin:0 auto}\n.card{background:var(--card);border-radius:20px;padding:16px;margin-bottom:12px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05)}\n.card h3{margin:0 0 4px;font-size:15px;color:var(--mute);font-weight:700}\nlabel{display:block;font-size:13px;font-weight:600;color:var(--mute);margin:12px 0 6px}\ninput,select,textarea{width:100%;height:46px;border:0;border-radius:14px;background:#F0F0F3;padding:0 14px;font:inherit;font-size:16px;color:var(--ink)}\ntextarea{height:70px;padding:12px 14px;resize:vertical}\n.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}\n.two>div{min-width:0} input{min-width:0;-webkit-appearance:none;appearance:none}\n.hint{font-size:12px;color:var(--mute);margin-top:6px;line-height:1.4}\n.photo{display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;height:150px;border-radius:16px;background:var(--soft);color:var(--blue);font-weight:700;cursor:pointer;margin-top:8px;overflow:hidden}\n.photo img{max-width:100%;max-height:150px;object-fit:contain}\n.check{display:flex;gap:10px;align-items:flex-start;font-size:14px;line-height:1.45;margin-top:4px}\n.check input{width:22px;height:22px;flex:0 0 auto;margin-top:1px}\n.btn{width:100%;height:54px;border:0;border-radius:18px;background:var(--blue);color:#fff;font:inherit;font-weight:700;font-size:16px;margin-top:14px;cursor:pointer}\n.btn:disabled{opacity:.5}\n.err{color:var(--red);font-weight:600;font-size:14px;margin-top:10px;min-height:18px}\n.msg{text-align:center;padding:60px 24px}.msg b{display:block;font-size:22px;margin-bottom:8px}.msg p{color:var(--mute);line-height:1.5}\n.ok{width:64px;height:64px;border-radius:50%;background:var(--gsoft);color:var(--green);display:flex;align-items:center;justify-content:center;font-size:32px;margin:0 auto 14px}\n.foot{text-align:center;color:var(--mute);font-size:12px;margin-top:20px}\n.hide{display:none}\n</style>\n</head>\n<body>\n<header><div class=\"sub\" id=\"shop\">Online check-in</div><h1>Online check-in</h1><div class=\"sub\" id=\"stay\"></div></header>\n<main id=\"main\"><div class=\"msg\"><b>Loading\u2026</b></div></main>\n<script>\nconst parts = location.pathname.split('/').filter(Boolean), hotel = (parts[1] || '').toUpperCase(), token = parts[2] || ''\nconst $ = (id) => document.getElementById(id)\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]))\nconst H = { 'X-Setu-Hotel': hotel, 'Content-Type': 'application/json' }\nlet info = null, photo = ''\nconst day = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })\nfunction done(title, text, good) {\n  $('main').innerHTML = `<div class=\"msg\">${good ? '<div class=\"ok\">\u2713</div>' : ''}<b>${esc(title)}</b><p>${text}</p></div><div class=\"foot\">Powered by HoReCa One</div>`\n}\nasync function load() {\n  let r, d = {}\n  try { r = await fetch('/api/relay/i/info?t=' + encodeURIComponent(token), { headers: H, cache: 'no-store' }); d = await r.json() } catch { return done('No internet', 'Please check your internet and open the link again.') }\n  if (!r.ok) return done('Link not open', esc(d.error || 'Please check in at the front desk.'))\n  info = d\n  $('shop').textContent = d.shop || 'Hotel'; document.title = 'Check-in \u00b7 ' + (d.shop || '')\n  $('stay').textContent = `${day(d.start)} \u00b7 ${d.nights} night${d.nights > 1 ? 's' : ''}${d.type ? ' \u00b7 ' + d.type : ''} \u00b7 check-in from ${d.checkin || '12:00'}`\n  if (d.status === 'done') return done('Details received', 'The hotel already has your check-in details. See you soon!', true)\n  form()\n}\nconst opt = (list, sel) => list.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('')\nfunction form() {\n  $('main').innerHTML = `\n  <div class=\"card\"><h3>Your details</h3>\n    <label for=\"nm\">Full name (as on ID)</label><input id=\"nm\" autocomplete=\"name\" maxlength=\"80\" value=\"${esc(info.guest)}\">\n    <div class=\"two\"><div><label for=\"ph\">Mobile</label><input id=\"ph\" inputmode=\"numeric\" maxlength=\"10\" autocomplete=\"tel\"></div>\n      <div><label for=\"gs\">Guests</label><select id=\"gs\">${opt(['1','2','3','4','5','6','7','8','9','10'], '2')}</select></div></div>\n    <div class=\"two\"><div><label for=\"gd\">Gender</label><select id=\"gd\"><option value=\"\">Choose</option>${opt(['Male','Female','Other'])}</select></div>\n      <div><label for=\"ag\">Age</label><input id=\"ag\" inputmode=\"numeric\" maxlength=\"3\"></div></div>\n    <label for=\"nt\">Nationality</label><select id=\"nt\">${opt(['Indian','Other country'], 'Indian')}</select>\n    <div id=\"ntx\" class=\"hide\"><label for=\"ntc\">Country</label><input id=\"ntc\" maxlength=\"40\" placeholder=\"For example: Nepal, Germany\"></div>\n    <label for=\"ad\">Home address</label><textarea id=\"ad\" maxlength=\"200\" autocomplete=\"street-address\" placeholder=\"House, street, city, state, PIN\"></textarea>\n  </div>\n  <div class=\"card\"><h3>ID proof</h3>\n    <div class=\"two\"><div><label for=\"it\">ID type</label><select id=\"it\">${opt(['Aadhaar','Passport','Driving licence','Voter ID','PAN','Other'])}</select></div>\n      <div><label for=\"in\">ID number</label><input id=\"in\" maxlength=\"40\"></div></div>\n    <div class=\"hint\" id=\"inh\">Aadhaar: the last 4 digits are enough.</div>\n    <label>Photo of the ID</label>\n    <label class=\"photo\" id=\"pp\" for=\"pf\"><span>\ud83d\udcf7</span><span id=\"ppt\">Take or choose a photo</span></label>\n    <input id=\"pf\" type=\"file\" accept=\"image/*\" capture=\"environment\" class=\"hide\">\n  </div>\n  <div class=\"card\"><h3>Your trip</h3>\n    <div class=\"two\"><div><label for=\"cf\">Coming from</label><input id=\"cf\" maxlength=\"60\" placeholder=\"City\"></div>\n      <div><label for=\"gt\">Going next to</label><input id=\"gt\" maxlength=\"60\" placeholder=\"City\"></div></div>\n    <div class=\"two\"><div><label for=\"pu\">Purpose</label><select id=\"pu\">${opt(['Business','Tourism','Personal','Wedding / event','Medical','Other'])}</select></div>\n      <div><label for=\"et\">Arrival time</label><input id=\"et\" type=\"time\"></div></div>\n  </div>\n  <div class=\"card hide\" id=\"fg\"><h3>Passport and visa (Form C)</h3>\n    <div class=\"two\"><div><label for=\"db\">Date of birth</label><input id=\"db\" type=\"date\"></div><div><label for=\"pn\">Passport number</label><input id=\"pn\" maxlength=\"20\"></div></div>\n    <div class=\"two\"><div><label for=\"pi\">Passport issued on</label><input id=\"pi\" type=\"date\"></div><div><label for=\"pe\">Passport valid till</label><input id=\"pe\" type=\"date\"></div></div>\n    <label for=\"pl\">Passport issued at (city, country)</label><input id=\"pl\" maxlength=\"40\">\n    <div class=\"two\"><div><label for=\"vn\">Visa number</label><input id=\"vn\" maxlength=\"25\"></div><div><label for=\"vt\">Visa type</label><input id=\"vt\" maxlength=\"30\" placeholder=\"Tourist, Business, e-Visa\"></div></div>\n    <div class=\"two\"><div><label for=\"vi\">Visa issued on</label><input id=\"vi\" type=\"date\"></div><div><label for=\"ve\">Visa valid till</label><input id=\"ve\" type=\"date\"></div></div>\n    <label for=\"vp\">Visa issued at</label><input id=\"vp\" maxlength=\"40\">\n    <div class=\"two\"><div><label for=\"ai\">Arrived in India on</label><input id=\"ai\" type=\"date\"></div><div><label for=\"af\">Arrived from (country)</label><input id=\"af\" maxlength=\"60\"></div></div>\n    <label for=\"ca\">Contact address abroad</label><input id=\"ca\" maxlength=\"120\">\n  </div>\n  <div class=\"card\">\n    <label class=\"check\"><input type=\"checkbox\" id=\"ok\"><span>I agree to share these details and my ID with ${esc(info.shop || 'the hotel')} for the guest register that the law requires.</span></label>\n    <div class=\"err\" id=\"err\"></div>\n    <button class=\"btn\" id=\"go\" type=\"button\">Send check-in details</button>\n    <div class=\"hint\" style=\"text-align:center\">Your details go only to the hotel. Bring the same ID with you.</div>\n  </div>\n  <div class=\"foot\">Powered by HoReCa One</div>`\n  $('ph').oninput = (e) => (e.target.value = e.target.value.replace(/\\D/g, '').slice(0, 10))\n  $('ag').oninput = (e) => (e.target.value = e.target.value.replace(/\\D/g, '').slice(0, 3))\n  $('it').onchange = () => { $('inh').style.display = $('it').value === 'Aadhaar' ? '' : 'none'; if ($('it').value === 'Passport' && $('nt').value === 'Indian') {} }\n  $('nt').onchange = () => { const f = $('nt').value !== 'Indian'; $('ntx').className = f ? '' : 'hide'; $('fg').className = f ? 'card' : 'card hide' }\n  $('pf').onchange = pick\n  $('go').onclick = send\n}\n// the ID photo is made smaller on the phone (under about 1 MB) before it is sent\nfunction pick() {\n  const f = $('pf').files[0]; if (!f) return\n  const img = new Image(), u = URL.createObjectURL(f)\n  img.onload = () => {\n    let out = ''\n    for (const [max, q] of [[1600, 0.8], [1280, 0.7], [1000, 0.6]]) {\n      const k = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement('canvas')\n      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)\n      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)\n      out = c.toDataURL('image/jpeg', q)\n      if (out.length < 1_300_000) break\n    }\n    URL.revokeObjectURL(u)\n    photo = out.split(',')[1] || ''\n    $('pp').innerHTML = `<img src=\"${out}\" alt=\"ID photo\">`\n  }\n  img.onerror = () => { $('err').textContent = 'This photo could not be read. Take it again.' }\n  img.src = u\n}\nconst v = (id) => ($(id) ? $(id).value.trim() : '')\nasync function send() {\n  const err = (t) => ($('err').textContent = t)\n  err('')\n  const foreign = $('nt').value !== 'Indian'\n  if (v('nm').length < 2) return err('Enter your full name')\n  if (!/^[6-9]\\d{9}$/.test(v('ph'))) return err('Enter a 10-digit mobile number')\n  if (!v('gd')) return err('Choose your gender')\n  if (!v('ag') && !(foreign && v('db'))) return err('Enter your age')\n  if (v('ad').length < 5) return err('Enter your home address')\n  if (!v('in') && !photo) return err('Enter the ID number or add a photo of the ID')\n  if (foreign && !v('ntc')) return err('Enter your country')\n  if (foreign && !v('pn')) return err('Enter your passport number')\n  if (!$('ok').checked) return err('Tick the box to agree')\n  const data = {\n    guest: v('nm'), phone: v('ph'), guests: +v('gs'), address: v('ad'), id_type: v('it'), id_proof: v('in'), eta: v('et'),\n    reg: { gender: v('gd'), age: +v('ag') || 0, nationality: foreign ? v('ntc') : 'Indian', coming_from: v('cf'), going_to: v('gt'), purpose: v('pu'),\n      foreign: foreign ? { dob: v('db'), passport_no: v('pn'), passport_place: v('pl'), passport_issued: v('pi'), passport_expiry: v('pe'), visa_no: v('vn'), visa_type: v('vt'), visa_place: v('vp'), visa_issued: v('vi'), visa_expiry: v('ve'), arrived_india: v('ai'), arrived_from: v('af'), contact_abroad: v('ca') } : {} },\n  }\n  $('go').disabled = true; $('go').textContent = 'Sending\u2026'\n  try {\n    const r = await fetch('/api/relay/i/submit', { method: 'POST', headers: H, body: JSON.stringify({ t: token, data, photo }) })\n    const d = await r.json().catch(() => ({}))\n    if (!r.ok) throw new Error(d.error || 'Please try again')\n    window.scrollTo(0, 0)\n    done('Thank you!', `Your check-in details are with ${esc(info.shop || 'the hotel')}. At arrival, just show your ID and collect your key.`, true)\n  } catch (e) { err(e.message); $('go').disabled = false; $('go').textContent = 'Send check-in details' }\n}\nload()\n</script>\n</body>\n</html>\n";
// Online table booking page (/table/<HOTEL>, source: cloud/src/table-page.html; embed again after editing it)
const TABLE_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#F5F5F7\">\n<title>Book a table</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--blue:#0071E3;--soft:#E8F2FD;--green:#1A7F37;--gsoft:#E8F5EC;--red:#D70015}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nheader{padding:calc(18px + env(safe-area-inset-top)) 18px 6px;max-width:640px;margin:0 auto}\nh1{margin:0;font-size:28px;font-weight:800;letter-spacing:-.035em}\n.sub{color:var(--mute);font-size:14px;font-weight:600;margin-top:4px;line-height:1.45}\nmain{padding:8px 14px 40px;max-width:640px;margin:0 auto}\n.card{background:var(--card);border-radius:20px;padding:16px;margin-bottom:12px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05)}\n.card h3{margin:0 0 10px;font-size:15px;color:var(--mute);font-weight:700}\nlabel{display:block;font-size:13px;font-weight:600;color:var(--mute);margin:12px 0 6px}\ninput,textarea{width:100%;min-width:0;height:46px;border:0;border-radius:14px;background:#F0F0F3;padding:0 14px;font:inherit;font-size:16px;color:var(--ink)}\ntextarea{height:64px;padding:12px 14px;resize:vertical}\n.row{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px;scrollbar-width:none}\n.chip{flex:0 0 auto;border:0;border-radius:14px;background:#F0F0F3;color:var(--ink);font:inherit;font-weight:700;font-size:14px;padding:10px 14px;cursor:pointer;text-align:center;line-height:1.2}\n.chip small{display:block;font-size:11px;font-weight:600;color:var(--mute)}\n.chip.on{background:var(--blue);color:#fff}.chip.on small{color:#dbe9ff}\n.chip:disabled{opacity:.35;cursor:default}\n.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}\n.party{display:flex;align-items:center;gap:14px}\n.party button{width:46px;height:46px;border:0;border-radius:14px;background:var(--soft);color:var(--blue);font-size:22px;font-weight:700;cursor:pointer}\n.party b{font-size:24px;min-width:40px;text-align:center}\n.btn{width:100%;height:54px;border:0;border-radius:18px;background:var(--blue);color:#fff;font:inherit;font-weight:700;font-size:16px;margin-top:14px;cursor:pointer}\n.btn:disabled{opacity:.5}\n.err{color:var(--red);font-weight:600;font-size:14px;margin-top:10px;min-height:18px}\n.hint{font-size:13px;color:var(--mute);line-height:1.45;margin-top:8px}\n.msg{text-align:center;padding:50px 24px}.msg b{display:block;font-size:22px;margin-bottom:8px}.msg p{color:var(--mute);line-height:1.5}\n.ok{width:64px;height:64px;border-radius:50%;background:var(--gsoft);color:var(--green);display:flex;align-items:center;justify-content:center;font-size:32px;margin:0 auto 14px}\n.foot{text-align:center;color:var(--mute);font-size:12px;margin-top:20px}\n</style>\n</head>\n<body>\n<header><div class=\"sub\" id=\"addr\"></div><h1 id=\"shop\">Book a table</h1><div class=\"sub\" id=\"note\"></div></header>\n<main id=\"main\"><div class=\"msg\"><b>Loading\u2026</b></div></main>\n<script>\nconst hotel = (location.pathname.split('/').filter(Boolean)[1] || '').toUpperCase()\nconst $ = (id) => document.getElementById(id)\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]))\nconst H = { 'X-Setu-Hotel': hotel, 'Content-Type': 'application/json' }\nlet info = null, day = 0, time = '', party = 2\nconst KEY = 'table-req-' + hotel\nconst dayOf = (i) => { const d = new Date(info.from + 'T00:00:00'); d.setDate(d.getDate() + i); return d }\nconst ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`\nconst ampm = (t) => { const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` }\nfunction done(title, text, good) { $('main').innerHTML = `<div class=\"msg\">${good ? '<div class=\"ok\">\u2713</div>' : ''}<b>${esc(title)}</b><p>${text}</p></div><div class=\"foot\">Powered by HoReCa One</div>` }\nasync function load() {\n  let d\n  try { d = await (await fetch('/api/relay/t/info', { headers: H, cache: 'no-store' })).json() } catch { return done('No internet', 'Please check your internet and open the page again.') }\n  if (!d.on) return done('Online booking is closed', d.phone ? `Please call <a href=\"tel:${esc(d.phone)}\">${esc(d.phone)}</a> to book.` : 'Please call us to book.')\n  info = d\n  $('shop').textContent = d.shop || 'Book a table'; document.title = 'Book a table \u00b7 ' + (d.shop || '')\n  $('addr').textContent = d.address || ''; $('note').textContent = d.note || ''\n  const last = localStorage.getItem(KEY)\n  if (last) return status(last)\n  form()\n}\nfunction firstFree() { for (let i = 0; i < info.free.length; i++) if (info.free[i].some((n) => n >= party)) return i; return 0 }\nfunction form() {\n  day = Math.min(day, info.free.length - 1); if (!info.free[day].some((n) => n >= party)) day = firstFree()\n  const days = info.free.map((f, i) => { const d = dayOf(i); const any = f.some((n) => n >= party)\n    return `<button class=\"chip ${i === day ? 'on' : ''}\" ${any ? '' : 'disabled'} data-day=\"${i}\">${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString('en-IN', { weekday: 'short' })}<small>${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</small></button>` }).join('')\n  if (!info.times.includes(time) || (info.free[day][info.times.indexOf(time)] || 0) < party) time = ''\n  const times = info.times.map((t, i) => `<button class=\"chip ${t === time ? 'on' : ''}\" ${info.free[day][i] >= party ? '' : 'disabled'} data-time=\"${t}\">${ampm(t)}</button>`).join('')\n  $('main').innerHTML = `\n  <div class=\"card\"><h3>How many people?</h3><div class=\"party\"><button id=\"pm\" aria-label=\"Fewer\">\u2212</button><b id=\"pn\">${party}</b><button id=\"pp\" aria-label=\"More\">+</button></div></div>\n  <div class=\"card\"><h3>Day</h3><div class=\"row\">${days}</div></div>\n  <div class=\"card\"><h3>Time</h3><div class=\"grid\">${times}</div>${info.times.length ? '' : '<p class=\"hint\">No times set.</p>'}</div>\n  <div class=\"card\"><h3>Your details</h3>\n    <label for=\"nm\">Name</label><input id=\"nm\" maxlength=\"60\" autocomplete=\"name\" value=\"${esc(sessionStorage.nm || '')}\">\n    <label for=\"ph\">Mobile (confirmation on WhatsApp)</label><input id=\"ph\" inputmode=\"numeric\" maxlength=\"10\" autocomplete=\"tel\" value=\"${esc(sessionStorage.ph || '')}\">\n    <label for=\"nt\">Note (optional)</label><textarea id=\"nt\" maxlength=\"200\" placeholder=\"Birthday, high chair, near a window\u2026\">${esc(sessionStorage.nt || '')}</textarea>\n    <div class=\"err\" id=\"err\"></div>\n    <button class=\"btn\" id=\"go\">Book table${time ? ' for ' + ampm(time) : ''}</button>\n    ${info.phone ? `<p class=\"hint\" style=\"text-align:center\">Large group? Call <a href=\"tel:${esc(info.phone)}\">${esc(info.phone)}</a></p>` : ''}\n  </div><div class=\"foot\">Powered by HoReCa One</div>`\n  const keep = () => { sessionStorage.nm = $('nm').value; sessionStorage.ph = $('ph').value; sessionStorage.nt = $('nt').value }\n  $('pm').onclick = () => { keep(); party = Math.max(1, party - 1); form() }\n  $('pp').onclick = () => { keep(); party = Math.min(20, party + 1); form() }\n  document.querySelectorAll('[data-day]').forEach((b) => (b.onclick = () => { keep(); day = +b.dataset.day; form() }))\n  document.querySelectorAll('[data-time]').forEach((b) => (b.onclick = () => { keep(); time = b.dataset.time; form() }))\n  $('ph').oninput = (e) => (e.target.value = e.target.value.replace(/\\D/g, '').slice(0, 10))\n  $('go').onclick = send\n}\nasync function send() {\n  const err = (t) => ($('err').textContent = t)\n  const nm = $('nm').value.trim(), ph = $('ph').value.trim()\n  if (!time) return err('Choose a time')\n  if (nm.length < 2) return err('Enter your name')\n  if (!/^[6-9]\\d{9}$/.test(ph)) return err('Enter a 10-digit mobile number')\n  $('go').disabled = true; $('go').textContent = 'Booking\u2026'\n  const cid = Math.random().toString(36).slice(2) + Date.now().toString(36)\n  try {\n    const r = await fetch('/api/relay/t/request', { method: 'POST', headers: H, body: JSON.stringify({ cid, day: ymd(dayOf(day)), time, party, guest: nm, phone: ph, note: $('nt').value.trim() }) })\n    const d = await r.json().catch(() => ({}))\n    if (!r.ok) throw new Error(d.error || 'Please try again')\n    localStorage.setItem(KEY, d.id); status(d.id)\n  } catch (e) { err(e.message); $('go').disabled = false; $('go').textContent = 'Book table for ' + ampm(time) }\n}\nasync function status(id, n = 0) {\n  let d\n  try { const r = await fetch('/api/relay/t/status?id=' + encodeURIComponent(id), { headers: H, cache: 'no-store' }); if (r.status === 404) { localStorage.removeItem(KEY); return form() } d = await r.json() } catch { d = { status: 'pending' } }\n  const again = '<p><button class=\"btn\" id=\"new\">Book another table</button></p>'\n  if (d.status === 'confirmed') done('Table booked!', `${esc(d.party)} people \u00b7 ${new Date(d.day + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })} \u00b7 ${ampm(d.time)}${d.table ? ' \u00b7 Table ' + esc(d.table) : ''}.<br>The confirmation is on your WhatsApp. See you soon!${again}`, true)\n  else if (d.status === 'declined') done('Not booked', `${esc(d.msg || 'That time is not free.')}${again}`)\n  else { done('Booking\u2026', 'The restaurant is confirming your table. This takes about a minute; keep this page open.'); if (n < 60) setTimeout(() => status(id, n + 1), 8000) ; return }\n  $('new').onclick = () => { localStorage.removeItem(KEY); time = ''; form() }\n}\nload()\n</script>\n</body>\n</html>\n";
// Feedback page (/fb/<HOTEL>/<token>, source: cloud/src/feedback-page.html; embed again after editing it)
const FEEDBACK_PAGE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#F5F5F7\">\n<meta name=\"robots\" content=\"noindex\">\n<title>Rate your visit</title>\n<style>\n:root{--bg:#F5F5F7;--card:#fff;--ink:#1D1D1F;--mute:#6E6E73;--blue:#0071E3;--gold:#FF9F0A;--green:#1A7F37;--gsoft:#E8F5EC;--red:#D70015}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}\nmain{padding:calc(28px + env(safe-area-inset-top)) 16px 40px;max-width:520px;margin:0 auto}\n.card{background:var(--card);border-radius:22px;padding:22px 18px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 6px 18px rgba(0,0,0,.05);text-align:center}\nh1{margin:0 0 4px;font-size:26px;font-weight:800;letter-spacing:-.03em}\n.sub{color:var(--mute);font-size:15px;font-weight:600}\n.stars{display:flex;justify-content:center;gap:6px;margin:22px 0 8px}\n.stars button{border:0;background:none;font-size:46px;line-height:1;cursor:pointer;color:#D2D2D7;padding:4px;transition:transform .1s}\n.stars button.on{color:var(--gold)}\n.stars button:active{transform:scale(.9)}\n.word{height:20px;font-weight:700;color:var(--mute)}\ntextarea{width:100%;min-width:0;height:90px;border:0;border-radius:14px;background:#F0F0F3;padding:12px 14px;font:inherit;font-size:16px;color:var(--ink);margin-top:14px;resize:vertical}\n.btn{display:block;width:100%;height:54px;line-height:54px;border:0;border-radius:18px;background:var(--blue);color:#fff;font:inherit;font-weight:700;font-size:16px;margin-top:14px;cursor:pointer;text-decoration:none;line-height:54px}\n.btn:disabled{opacity:.45}\n.err{color:var(--red);font-weight:600;font-size:14px;margin-top:10px;min-height:18px}\n.ok{width:64px;height:64px;border-radius:50%;background:var(--gsoft);color:var(--green);display:flex;align-items:center;justify-content:center;font-size:32px;margin:0 auto 14px}\np{color:var(--mute);line-height:1.5}\n.foot{text-align:center;color:var(--mute);font-size:12px;margin-top:20px}\n</style>\n</head>\n<body>\n<main id=\"main\"><div class=\"card\"><h1>Loading\u2026</h1></div></main>\n<script>\nconst parts = location.pathname.split('/').filter(Boolean), hotel = (parts[1] || '').toUpperCase(), token = parts[2] || ''\nconst $ = (id) => document.getElementById(id)\nconst esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]))\nconst H = { 'X-Setu-Hotel': hotel, 'Content-Type': 'application/json' }\nconst WORDS = ['', 'Very bad', 'Not good', 'Okay', 'Good', 'Excellent!']\nlet info = null, stars = 0\nfunction thanks(review) {\n  $('main').innerHTML = `<div class=\"card\"><div class=\"ok\">\u2713</div><h1>Thank you!</h1><p>${review ? 'We are so glad you liked it. Would you share it on Google? It helps us a lot.' : 'Your feedback goes straight to the owner. We will do better.'}</p>${review ? `<a class=\"btn\" href=\"${esc(review)}\" target=\"_blank\" rel=\"noopener\">Write a Google review</a>` : ''}</div><div class=\"foot\">Powered by HoReCa One</div>`\n}\nfunction ended(t) { $('main').innerHTML = `<div class=\"card\"><h1>Thank you!</h1><p>${esc(t)}</p></div><div class=\"foot\">Powered by HoReCa One</div>` }\nasync function load() {\n  let r, d\n  try { r = await fetch('/api/relay/f/info?t=' + encodeURIComponent(token), { headers: H, cache: 'no-store' }); d = await r.json() } catch { return ended('Please check your internet and open the link again.') }\n  if (!r.ok) return ended(d.error || 'This feedback link has ended.')\n  info = d; document.title = 'Rate ' + (d.shop || 'us')\n  if (d.done) return thanks(d.review)\n  draw()\n}\nfunction draw() {\n  $('main').innerHTML = `<div class=\"card\">\n    <h1>${esc(info.shop || 'Thank you')}</h1>\n    <div class=\"sub\">How was your ${info.kind === 'stay' ? 'stay' : 'visit'}?</div>\n    <div class=\"stars\" role=\"radiogroup\" aria-label=\"Rating\">${[1,2,3,4,5].map((n) => `<button role=\"radio\" aria-checked=\"${n === stars}\" aria-label=\"${n} star${n > 1 ? 's' : ''}\" class=\"${n <= stars ? 'on' : ''}\" data-n=\"${n}\">\u2605</button>`).join('')}</div>\n    <div class=\"word\">${WORDS[stars]}</div>\n    <textarea id=\"cm\" maxlength=\"500\" placeholder=\"${stars && stars <= 3 ? 'What went wrong? The owner reads this.' : 'Anything you want to tell us? (optional)'}\"></textarea>\n    <div class=\"err\" id=\"err\"></div>\n    <button class=\"btn\" id=\"go\" ${stars ? '' : 'disabled'}>Send</button>\n  </div><div class=\"foot\">Powered by HoReCa One</div>`\n  document.querySelectorAll('[data-n]').forEach((b) => (b.onclick = () => { const c = $('cm').value; stars = +b.dataset.n; draw(); $('cm').value = c }))\n  $('go').onclick = send\n}\nasync function send() {\n  $('go').disabled = true; $('go').textContent = 'Sending\u2026'\n  try {\n    const r = await fetch('/api/relay/f/submit', { method: 'POST', headers: H, body: JSON.stringify({ t: token, stars, comment: $('cm').value.trim() }) })\n    const d = await r.json().catch(() => ({}))\n    if (r.status === 409) return ended(d.error)\n    if (!r.ok) throw new Error(d.error || 'Please try again')\n    thanks(d.review)\n  } catch (e) { $('err').textContent = e.message; $('go').disabled = false; $('go').textContent = 'Send' }\n}\nload()\n</script>\n</body>\n</html>\n";

async function relayGuest(self, request, path, method, body){
  const url = new URL(request.url), b = method === 'POST' ? body() : {};
  const token = String((method === 'POST' ? b.t : url.searchParams.get('t')) || '');
  const conf = self.kvGet('relay') || {};
  const table = (conf.tables || []).find(t => t && t.token === token);
  if(!table) return json(410, { error: 'This QR code is not active. Please ask the staff.' });
  if(method === 'GET' && path === '/api/relay/g/menu'){
    if(conf.on === false) return json(403, { error: 'Ordering by QR is closed right now. Please ask your waiter.' });
    return json(200, { shop: str(conf.shop, 80), table: table.name, items: conf.items || [] });
  }
  if(method === 'GET' && path === '/api/relay/g/status'){
    const st = (self.kvGet('relay_st') || {})[token] || { lines: [], total: 0, calls: [] };
    const menu = new Map((conf.items || []).map(i => [i.id, i]));
    const lines = [...(st.lines || [])], calls = new Set(st.calls || []);
    let total = +st.total || 0;
    for(const r of self.sql.exec('SELECT kind, body FROM relay_inbox WHERE token = ? ORDER BY at', token).toArray()){
      let x = {}; try{ x = JSON.parse(r.body); }catch(e){}
      if(r.kind === 'order') for(const l of x.lines || []){
        const m = menu.get(l.item_id); if(!m) continue;
        const amount = Math.round(l.qty * m.price * (100 + (+m.gst || 0)) / 100);
        lines.push({ name: m.name, qty: l.qty, amount, status: 'waiting' }); total += amount;
      } else calls.add(r.kind);
    }
    return json(200, { table: table.name, lines, total, calls: [...calls] });
  }
  if(method !== 'POST') return json(405, { error: 'POST required' });
  if(conf.on === false) return json(403, { error: 'Ordering by QR is closed right now. Please ask your waiter.' });
  // fake / prank orders: per-IP and per-table limits
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const hit = self.kvGet('rip:' + ip) || { n: 0, at: Date.now() };
  if(Date.now() - hit.at > 3600e3){ hit.n = 0; hit.at = Date.now(); }
  if(hit.n >= 40) return json(429, { error: 'Too many requests. Please ask the staff.' });
  if(path === '/api/relay/g/order'){
    const cid = String(b.cid || '');
    if(!/^[a-z0-9]{6,40}$/.test(cid)) return json(400, { error: 'bad order' });
    if(self.sql.exec('SELECT 1 FROM relay_inbox WHERE id = ?', 'o' + cid).toArray().length) return json(200, { ok: true, again: true });
    const pend = self.sql.exec("SELECT COUNT(*) AS n FROM relay_inbox WHERE token = ? AND kind = 'order'", token).toArray()[0].n;
    if(pend >= 5) return json(429, { error: 'Your earlier orders are still waiting for staff. Please ask your waiter.' });
    const ids = new Set((conf.items || []).map(i => i.id));
    const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 30).map(l => ({ item_id: +l.item_id, qty: Math.round(+l.qty || 0), note: str(l.note, 80) }))
      .filter(l => ids.has(l.item_id) && l.qty >= 1 && l.qty <= 20);
    if(!lines.length) return json(400, { error: 'Please add an item' });
    hit.n++; self.kvSet('rip:' + ip, hit);
    self.sql.exec("INSERT INTO relay_inbox (id, kind, token, body, at) VALUES (?, 'order', ?, ?, ?)", 'o' + cid, token, JSON.stringify({ lines, name: str(b.name, 60), phone: str(b.phone, 14) }), Date.now());
    return json(200, { ok: true });
  }
  if(path === '/api/relay/g/call'){
    const kind = ['waiter', 'water', 'bill'].includes(b.kind) ? b.kind : 'waiter';
    if(!self.sql.exec('SELECT 1 FROM relay_inbox WHERE token = ? AND kind = ?', token, kind).toArray().length){
      hit.n++; self.kvSet('rip:' + ip, hit);
      self.sql.exec('INSERT INTO relay_inbox (id, kind, token, body, at) VALUES (?, ?, ?, ?, ?)', 'c' + randomHex(8), kind, token, '{}', Date.now());
    }
    return json(200, { ok: true });
  }
  return json(404, { error: 'not found' });
}

// Desktop PC side (sync key only)
const FULL_PART = 1048576;            // 1 MB parts (a Durable Object row holds up to 2 MB)
const FULL_MAX = 1024 * FULL_PART;     // one backup at most 1 GB (gzip): 10+ years of a busy restaurant
const FULL_WHOLE_MAX = 48 * FULL_PART; // older PCs (no part hashes) are checked whole, so only up to 48 MB
function fullBytes(self, id){
  const rows = self.sql.exec('SELECT data FROM full_part WHERE id = ? ORDER BY n', id).toArray();
  const total = rows.reduce((a, r) => a + r.data.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for(const r of rows){ out.set(new Uint8Array(r.data), at); at += r.data.byteLength; }
  return out;
}
// the copy as a stream, one part at a time (never the whole copy in memory)
function fullStream(self, id){
  const n = self.sql.exec('SELECT COUNT(*) AS c FROM full_part WHERE id = ?', id).one().c;
  let i = 0;
  return new ReadableStream({
    pull(ctl){
      if(i >= n){ ctl.close(); return; }
      const r = self.sql.exec('SELECT data FROM full_part WHERE id = ? AND n = ?', id, i++).toArray()[0];
      if(!r){ ctl.error(new Error('backup part missing')); return; }
      ctl.enqueue(new Uint8Array(r.data));
    },
  });
}
async function sha256hex(bytes){ return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join(''); }
function fullDrop(self, id){
  self.sql.exec('DELETE FROM full_part WHERE id = ?', id);
  self.sql.exec('DELETE FROM full_bk WHERE id = ?', id);
}

function rpcInit(self){
  if(self._rpcQueue) return;
  self._rpcQueue = []; self._rpcWaiters = []; self._rpcPending = new Map(); self._rpcIp = new Map(); self._pcSeen = 0;
}

const PHONE_OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HoReCa One</title></head>
<body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#F5F5F7;color:#1D1D1F;text-align:center;padding:70px 24px;margin:0">
<h2 style="font-size:24px">Shop PC is offline</h2><p style="color:#6E6E73;font-size:16px;line-height:1.5">HoReCa One on the shop PC is closed or has no internet.<br>Open it on the PC, or use the app on the shop Wi-Fi.</p>
<button onclick="location.reload()" style="width:100%;max-width:320px;height:52px;background:#0071E3;color:#fff;border:0;border-radius:16px;font-size:16px;font-weight:700;margin-top:10px">Try again</button>
<p style="margin-top:40px;color:#6E6E73;font-size:13px">HoReCa One &middot; Help 92772 08955</p></body></html>`;

// Phone app over the internet: /api/relay/m/<call> is handed to the shop PC (which runs it on its own phone-app
// server, with the phone's own sign-in token) and the answer comes back here. '__page' = the app page itself.
async function relayPhone(self, request, path, url, text){
  rpcInit(self);
  const rest = path.slice('/api/relay/m/'.length);
  const page = rest === '__page';
  if(!page && !/^[A-Za-z0-9/_.-]{1,120}$/.test(rest)) return json(404, { error: 'not found' });
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  const r = self._rpcIp.get(ip);
  const fresh = r && Date.now() - r.at < 3600000;
  if(fresh && r.n >= 1500) return json(429, { error: 'Too many requests. Please wait a while.' });
  self._rpcIp.set(ip, { n: (fresh ? r.n : 0) + 1, at: fresh ? r.at : Date.now() });
  if(self._rpcIp.size > 5000) self._rpcIp.clear();
  const offline = () => {
    if(!page) return json(503, { error: 'The shop PC is offline or has no internet.', code: 'PC_OFFLINE' });
    // the last page the PC sent: the owner keeps working on today's numbers and bills here
    const pg = self.kvGet('phone_page');
    if(pg && pg.html) return new Response(pg.html.replace('<head>', `<head><script>window.HO_CLOUD=${JSON.stringify({ hotel: String(request.headers.get('X-Setu-Hotel') || ''), offline: true })}</script>`),
      { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
    return new Response(PHONE_OFFLINE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  };
  if(!self._pcSeen || Date.now() - self._pcSeen > 45000) return offline();
  const method = page ? 'GET' : request.method;
  if(!['GET', 'POST'].includes(method)) return json(405, { error: 'method' });
  const body = method === 'POST' ? String(text || '') : '';
  if(body.length > 65536) return json(413, { error: 'too large' });
  if(self._rpcPending.size > 200) return json(503, { error: 'Busy, please try again' });
  const id = randomHex(8);
  const hotel = String(request.headers.get('X-Setu-Hotel') || '');
  return new Promise(resolve => {
    const t = setTimeout(() => { self._rpcPending.delete(id); resolve(page ? offline() : json(504, { error: 'The shop PC did not answer. Please try again.' })); }, 25000);
    self._rpcPending.set(id, a => {
      clearTimeout(t);
      let out = a.body;
      // the page learns it runs over the internet (its calls then go to /api/relay/m/...)
      if(page && a.status === 200) out = out.replace('<head>', `<head><script>window.HO_CLOUD=${JSON.stringify({ hotel })}</script>`);
      resolve(new Response(out, { status: a.status, headers: { 'content-type': a.ctype || (page ? 'text/html; charset=utf-8' : 'application/json'), 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } }));
    });
    self._rpcQueue.push({ id, method, path: page ? '/m' : '/m/api/' + rest + url.search, token: String(request.headers.get('X-Setu-Token') || '').slice(0, 128), body });
    for(const w of self._rpcWaiters.splice(0)) w();
  });
}

const IST = () => new Date(Date.now() + 330 * 60000).toISOString().replace('Z', '+05:30');
const APP_MODES = ['Cash', 'UPI', 'Card', 'Credit'];
// Bill totals exactly as the PC (db::compute_totals): discount before GST, total rounded to the rupee. Paise.
function appTotals(lines, discount){
  const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0);
  const d = Math.max(0, Math.min(discount, subtotal));
  const factor = subtotal > 0 ? (subtotal - d) / subtotal : 0;
  const gst = Math.round(lines.reduce((a, l) => a + l.price * l.qty * l.gst / 100, 0) * factor);
  const raw = subtotal - d + gst;
  const total = Math.round(raw / 100) * 100;
  return { subtotal, discount: d, gst, round_off: total - raw, total };
}

// The phone app while the shop PC is off. The sign-in is the phone's own token: its hash must be one the PC sent
// (owner / manager phones only). New bills get the APP/26-27/00001 series and wait here for the PC.
async function relayCloudApp(self, request, path, method, text){
  rpcInit(self);
  const pcOn = !!self._pcSeen && Date.now() - self._pcSeen <= 45000;
  if(path === '/api/relay/c/state') return json(200, { pc: pcOn });
  const view = self.kvGet('owner_view') || {};
  if(method === 'POST' && path === '/api/relay/c/owner-login'){
    // Owner sign-in while the shop PC is off: the account's mobile number + the cloud (owner) password.
    // Same wrong-try lock as the owner panel; manager PINs and staff PINs never pass here.
    let b = {};
    try { b = JSON.parse(text || '{}'); } catch { return json(400, { error: 'bad json' }); }
    const a = self.account || {};
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown', now0 = Date.now();
    const fails = self.kvGet('fail:' + ip) || { n: 0, at: now0 };
    if(now0 - fails.at > FAIL_WINDOW){ fails.n = 0; fails.at = now0; }
    if(fails.n >= FAIL_LIMIT) return json(429, { error: 'Too many wrong tries. Please try again in 15 minutes.' });
    const phone = asPhone(b.phone);
    const okPhone = !!phone && phone === asPhone(a.phone);
    if(!okPhone || !(await self.ownerMatches(String(b.password || '')))){
      fails.n++; self.kvSet('fail:' + ip, fails);
      return json(401, { error: 'Wrong mobile number or password. Use the owner mobile number and the cloud password.' });
    }
    self.kvDel('fail:' + ip);
    const tok = randomHex(32);
    const list = (self.kvGet('app_owner') || []).filter(x => x.exp > now0).slice(-9);
    list.push({ h: await sha256('mobile|' + tok), exp: now0 + 90 * DAY });
    self.kvSet('app_owner', list);
    return json(200, { token: tok, name: a.owner || 'Owner', role: 'owner', shop: (view.snap && view.snap.shop) || a.name || '' });
  }
  const token = String(request.headers.get('X-Setu-Token') || '');
  const h = token.length >= 32 ? await sha256('mobile|' + token) : '';
  let me = (view.sessions || []).find(x => x.h === h);
  if(!me && h && (self.kvGet('app_owner') || []).some(x => x.h === h && x.exp > Date.now())) me = { h, name: (self.account || {}).owner || 'Owner', role: 'owner', perms: [] };
  if(!me) return json(401, { error: 'While the shop PC is off only the owner or a manager can use the app. Sign in once while the PC is on.' });
  const may = (p) => me.role === 'owner' || (me.perms || []).includes(p);
  const snap = view.snap || {};
  const appBills = (day) => self.sql.exec('SELECT id, no, body, status, done_at, error FROM app_bill WHERE day = ? ORDER BY at DESC', day).toArray()
    .map(r => { const x = JSON.parse(r.body); return { id: r.id, no: r.no, created_at: x.at, customer: x.customer, mode: x.split && x.split.length > 1 ? x.split.map(p => p.mode + ' ' + (p.amount / 100).toFixed(2)).join(' + ') : x.mode, total: x.total, gst: x.gst, status: r.status, error: r.error || '', done_at: r.done_at || 0, user: x.user }; });
  if(method === 'GET' && path === '/api/relay/c/home'){
    const today = IST().slice(0, 10);
    // bills made here that the PC's last numbers do not include yet
    const snapAt = Date.parse(view.at || 0) || 0;
    const fresh = appBills(today).filter(x => x.status === 'pending' || x.done_at > snapAt);
    return json(200, { me: { name: me.name, role: me.role, perms: me.perms }, at: view.at || null, today, pc: pcOn,
      snap: may('reports') ? { ...snap, menu: undefined } : { shop: snap.shop, today: snap.today, open: snap.open },
      app: { bills: fresh.length, total: fresh.reduce((a, x) => a + x.total, 0), list: appBills(today) } });
  }
  if(method === 'GET' && path === '/api/relay/c/menu') return json(200, { items: Array.isArray(snap.menu) ? snap.menu : [] });
  if(method === 'POST' && path === '/api/relay/c/bill'){
    if(!may('billing')) return json(403, { error: 'Not allowed for your role: Billing' });
    let b = {};
    try { b = JSON.parse(text || '{}'); } catch { return json(400, { error: 'bad json' }); }
    const cid = str(b.cid, 40);
    if(!/^[A-Za-z0-9-]{8,40}$/.test(cid)) return json(400, { error: 'Please update the app' });
    const again = self.sql.exec('SELECT no, body FROM app_bill WHERE id = ?', cid).toArray()[0];
    if(again) return json(200, { ...JSON.parse(again.body), again: true });
    const menu = new Map((Array.isArray(snap.menu) ? snap.menu : []).map(i => [i.id, i]));
    const lines = [];
    for(const l of (Array.isArray(b.lines) ? b.lines : []).slice(0, 200)){
      const it = menu.get(+l.item_id); const q = Math.floor(+l.qty);
      if(!it || !(q >= 1 && q <= 999)) return json(400, { error: 'An item is not on the menu' });
      if(it.off) return json(400, { error: `${it.name} is sold out` });
      // size / add-ons, priced from the menu the PC last sent (as the PC prices them)
      const all = Array.isArray(it.opts) ? it.opts : [];
      const ids = [...new Set((Array.isArray(l.opts) ? l.opts : []).map(Number))].sort((a, c) => a - c);
      const os = ids.map(id => all.find(o => +o.id === id));
      if(os.some(o => !o)) return json(400, { error: `An option of ${it.name} was changed. Pick it again.` });
      const sizes = os.filter(o => o.kind === 'size'), adds = os.filter(o => o.kind === 'addon');
      if(sizes.length > 1 || (all.some(o => o.kind === 'size') && !sizes.length)) return json(400, { error: `Choose a size for ${it.name}` });
      let name = sizes.length ? `${it.name} (${sizes[0].name})` : it.name;
      if(adds.length) name += ' + ' + adds.map(o => o.name).join(', ');
      const price = (sizes.length ? +sizes[0].base : +it.base || 0) + adds.reduce((a, o) => a + (+o.base || 0), 0);
      lines.push({ item_id: it.id, name, qty: q, price, gst: +it.gst || 0, opts: ids.join(',') });
    }
    if(!lines.length) return json(400, { error: 'Add items first' });
    const discount = Math.max(0, Math.round(+b.discount || 0));
    if(discount > 0 && !may('discount')) return json(403, { error: 'Not allowed for your role: Discount' });
    const t = appTotals(lines, discount);
    let split = (Array.isArray(b.split) ? b.split : []).map(p => ({ mode: String(p.mode), amount: Math.round(+p.amount || 0) })).filter(p => p.amount > 0);
    if(split.some(p => !APP_MODES.includes(p.mode))) return json(400, { error: 'Choose how the guest paid' });
    const merged = [];
    for(const p of split){ const m = merged.find(x => x.mode === p.mode); if(m) m.amount += p.amount; else merged.push({ ...p }); }
    merged.sort((a, c) => c.amount - a.amount);
    if(merged.length > 1 && merged.reduce((a, p) => a + p.amount, 0) !== t.total) return json(400, { error: `The split must add up to ₹${t.total / 100}` });
    split = merged.length > 1 ? merged : [];
    const mode = merged.length ? merged[0].mode : String(b.mode || '');
    if(!APP_MODES.includes(mode)) return json(400, { error: 'Choose how the guest paid' });
    const customer = str(b.customer, 60).trim();
    const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
    if(phone && phone.length !== 10) return json(400, { error: 'Enter a 10-digit mobile number' });
    const due = mode === 'Credit' || split.some(p => p.mode === 'Credit');
    if(due){
      if(!may('due')) return json(403, { error: 'Not allowed for your role: Due' });
      if(!customer || !phone) return json(400, { error: "For Due, enter the customer's name and mobile number" });
    }
    const at = IST(), day = at.slice(0, 10);
    const y = +day.slice(0, 4), m = +day.slice(5, 7), start = m >= 4 ? y : y - 1;
    const fy = `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`;
    const seqKey = 'app_seq_' + start;
    const n = (+(self.kvGet(seqKey) || 0)) + 1;
    self.kvSet(seqKey, n);
    const no = `APP/${fy}/${String(n).padStart(5, '0')}`;
    const bill = { no, day, at, user: me.name, role: me.role, mode, discount: t.discount, customer, phone, split, lines, total: t.total, subtotal: t.subtotal, gst: t.gst, round_off: t.round_off };
    self.sql.exec("INSERT INTO app_bill (id, no, day, body, status, at) VALUES (?, ?, ?, ?, 'pending', ?)", cid, no, day, JSON.stringify(bill), Date.now());
    return json(200, bill);
  }
  if(method === 'GET' && path.startsWith('/api/relay/c/bill/')){
    const no = decodeURIComponent(path.slice('/api/relay/c/bill/'.length));
    const r = self.sql.exec('SELECT body, status FROM app_bill WHERE no = ?', no).toArray()[0];
    if(!r) return json(404, { error: 'Bill not found' });
    return json(200, { ...JSON.parse(r.body), status: r.status, shop: snap.shop, bill: snap.bill || {} });
  }
  return json(404, { error: 'not found' });
}

// Owner view (HoReCa One desktop): GET with X-Remote-Key; the key's hash must be one the shop PC sent. Wrong keys
// from one IP are limited (20 per 15 minutes).
async function relayOwner(self, request){
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  self._ownerFails = self._ownerFails || new Map();
  const f = self._ownerFails.get(ip);
  if(f && f.n >= 20 && Date.now() - f.at < 15 * 60000) return json(429, { error: 'Too many tries. Please wait 15 minutes.' });
  const key = String(request.headers.get('X-Remote-Key') || '');
  const view = self.kvGet('owner_view') || { keys: [] };
  const ok = /^[0-9a-f]{64}$/.test(key) && (view.keys || []).includes(await sha256('remote|' + key));
  if(!ok){
    self._ownerFails.set(ip, { n: (f && Date.now() - f.at < 15 * 60000 ? f.n : 0) + 1, at: Date.now() });
    return json(401, { error: 'This link is closed' });
  }
  return new Response(JSON.stringify({ snap: view.snap, at: view.at }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

/** Online booking page: room info, a booking request (rate-limited), and the answer from the hotel PC. */
async function relayBook(self, request, path, method, body){
  const url = new URL(request.url);
  const info = self.kvGet('book_info') || { on: false };
  if(method === 'GET' && path === '/api/relay/b/info'){
    if(!info.on) return json(200, { on: false, shop: '', phone: '' });
    return json(200, { on: true, shop: info.shop, phone: info.phone, address: info.address, checkin: info.checkin, note: info.note, from: info.from, types: info.types });
  }
  if(method === 'GET' && path === '/api/relay/b/status'){
    const id = String(url.searchParams.get('id') || '');
    const r = /^w[a-z0-9]{6,40}$/.test(id) ? self.sql.exec('SELECT body, status, result FROM book_req WHERE id = ?', id).toArray()[0] : null;
    if(!r) return json(404, { error: 'not found' });
    const x = JSON.parse(r.body), res = r.result ? JSON.parse(r.result) : {};
    return json(200, { status: r.status, type: x.type, start: x.start, nights: x.nights, rooms: res.rooms || [], total: res.total || 0, msg: res.msg || '' });
  }
  if(method !== 'POST' || path !== '/api/relay/b/request') return json(404, { error: 'not found' });
  if(!info.on) return json(403, { error: 'Online booking is closed. Please call the hotel.' });
  const b = body();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const hit = self.kvGet('bip:' + ip) || { n: 0, at: Date.now() };
  if(Date.now() - hit.at > 86400e3){ hit.n = 0; hit.at = Date.now(); }
  if(hit.n >= 5) return json(429, { error: 'Too many booking requests from this phone today. Please call the hotel.' });
  const cid = String(b.cid || '');
  if(!/^[a-z0-9]{6,40}$/.test(cid)) return json(400, { error: 'bad request' });
  const id = 'w' + cid;
  if(self.sql.exec('SELECT 1 FROM book_req WHERE id = ?', id).toArray().length) return json(200, { ok: true, id });
  const type = str(b.type, 40), start = String(b.start || ''), nights = Math.round(+b.nights || 0), rooms = Math.round(+b.rooms || 0);
  const guest = str(b.guest, 60).trim(), phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  if(!info.types.some(t => t.type === type)) return json(400, { error: 'Choose a room' });
  if(!/^\d{4}-\d{2}-\d{2}$/.test(start) || nights < 1 || nights > 30 || rooms < 1 || rooms > 10) return json(400, { error: 'Choose the dates and rooms' });
  if(guest.length < 2 || !/^[6-9]\d{9}$/.test(phone)) return json(400, { error: 'Enter your name and a 10-digit mobile number' });
  const pending = self.sql.exec("SELECT COUNT(*) AS n FROM book_req WHERE status = 'pending'").toArray()[0].n;
  if(pending >= 50) return json(429, { error: 'The hotel has many requests waiting. Please call the hotel.' });
  hit.n++; self.kvSet('bip:' + ip, hit);
  self.sql.exec("INSERT INTO book_req (id, body, at) VALUES (?, ?, ?)", id,
    JSON.stringify({ type, start, nights, rooms, guests: Math.max(1, Math.min(40, Math.round(+b.guests || 1))), guest, phone, note: str(b.note, 200) }), Date.now());
  return json(200, { ok: true, id });
}

// Feedback page (/fb/<HOTEL>/<token>, source: cloud/src/feedback-page.html): 1–5 stars and a comment. Only the token's
// hash is stored; the rating waits until the hotel PC collects it. A good rating is offered the hotel's Google review link.
async function relayFeedback(self, request, path, method, body){
  const url = new URL(request.url);
  const find = async (t) => {
    if(!/^[A-Za-z0-9]{20,40}$/.test(String(t || ''))) return null;
    const h = await sha256hex(new TextEncoder().encode('feedback|' + t));
    const r = self.sql.exec('SELECT h, info, status, stars, exp FROM fb_req WHERE h = ?', h).toArray()[0];
    return r && r.exp > Date.now() ? r : null;
  };
  if(method === 'GET' && path === '/api/relay/f/info'){
    const r = await find(url.searchParams.get('t'));
    if(!r) return json(404, { error: 'This feedback link has ended. Thank you!' });
    const i = JSON.parse(r.info);
    return json(200, { shop: i.shop, kind: i.kind, done: r.status !== 'open', stars: r.stars, review: r.stars >= 4 ? i.review : '' });
  }
  if(method !== 'POST' || path !== '/api/relay/f/submit') return json(404, { error: 'not found' });
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const hit = self.kvGet('fip:' + ip) || { n: 0, at: Date.now() };
  if(Date.now() - hit.at > 86400e3){ hit.n = 0; hit.at = Date.now(); }
  if(hit.n >= 30) return json(429, { error: 'Too many tries today. Thank you!' });
  hit.n++; self.kvSet('fip:' + ip, hit);
  const b = body();
  const r = await find(b.t);
  if(!r) return json(404, { error: 'This feedback link has ended. Thank you!' });
  if(r.status !== 'open') return json(409, { error: 'You have already rated us. Thank you!' });
  const stars = Math.round(+b.stars || 0);
  if(stars < 1 || stars > 5) return json(400, { error: 'Choose 1 to 5 stars' });
  self.sql.exec("UPDATE fb_req SET stars = ?, comment = ?, status = 'answered', at = ? WHERE h = ? AND status = 'open'", stars, str(b.comment, 500), Date.now(), r.h);
  const i = JSON.parse(r.info);
  return json(200, { ok: true, review: stars >= 4 ? i.review : '' });
}

// Online table booking (/table/<HOTEL>, source: cloud/src/table-page.html): the guest picks a day, time and party
// size from the free seats the PC published; the PC books the smallest free table and sends the WhatsApp confirmation.
async function relayTable(self, request, path, method, body){
  const url = new URL(request.url);
  const info = self.kvGet('table_info') || { on: false };
  if(method === 'GET' && path === '/api/relay/t/info'){
    if(!info.on) return json(200, { on: false, shop: '', phone: '' });
    return json(200, { on: true, shop: info.shop, phone: info.phone, address: info.address, note: info.note, from: info.from, times: info.times, free: info.free });
  }
  if(method === 'GET' && path === '/api/relay/t/status'){
    const id = String(url.searchParams.get('id') || '');
    const r = /^t[a-z0-9]{6,40}$/.test(id) ? self.sql.exec('SELECT body, status, result FROM book_req WHERE id = ?', id).toArray()[0] : null;
    if(!r) return json(404, { error: 'not found' });
    const x = JSON.parse(r.body), res = r.result ? JSON.parse(r.result) : {};
    return json(200, { status: r.status, day: x.day, time: x.time, party: x.party, table: (res.rooms || [])[0] || '', msg: res.msg || '' });
  }
  if(method !== 'POST' || path !== '/api/relay/t/request') return json(404, { error: 'not found' });
  if(!info.on) return json(403, { error: 'Online table booking is closed. Please call us.' });
  const b = body();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const hit = self.kvGet('tip:' + ip) || { n: 0, at: Date.now() };
  if(Date.now() - hit.at > 86400e3){ hit.n = 0; hit.at = Date.now(); }
  if(hit.n >= 5) return json(429, { error: 'Too many booking requests from this phone today. Please call us.' });
  const cid = String(b.cid || '');
  if(!/^[a-z0-9]{6,40}$/.test(cid)) return json(400, { error: 'bad request' });
  const id = 't' + cid;
  if(self.sql.exec('SELECT 1 FROM book_req WHERE id = ?', id).toArray().length) return json(200, { ok: true, id });
  const day = String(b.day || ''), time = String(b.time || ''), party = Math.round(+b.party || 0);
  const guest = str(b.guest, 60).trim(), phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
  const di = info.from ? Math.round((Date.parse(day + 'T00:00:00Z') - Date.parse(info.from + 'T00:00:00Z')) / 864e5) : -1;
  const ti = (info.times || []).indexOf(time);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day) || di < 0 || di >= (info.free || []).length || ti < 0) return json(400, { error: 'Choose a day and time' });
  if(party < 1 || party > 50) return json(400, { error: 'Choose how many people' });
  if((info.free[di][ti] || 0) < party) return json(409, { error: 'That time is full for your party. Please choose another time.' });
  if(guest.length < 2 || !/^[6-9]\d{9}$/.test(phone)) return json(400, { error: 'Enter your name and a 10-digit mobile number' });
  const pending = self.sql.exec("SELECT COUNT(*) AS n FROM book_req WHERE status = 'pending'").toArray()[0].n;
  if(pending >= 50) return json(429, { error: 'Many requests are waiting. Please call us.' });
  hit.n++; self.kvSet('tip:' + ip, hit);
  self.sql.exec("INSERT INTO book_req (id, body, at) VALUES (?, ?, ?)", id, JSON.stringify({ kind: 'table', day, time, party, guest, phone, note: str(b.note, 200) }), Date.now());
  return json(200, { ok: true, id });
}

// Online check-in page (/ci/<HOTEL>/<token>, source: cloud/src/checkin-page.html): the guest fills the police register
// details and adds an ID photo before arriving. Only the token's hash is stored; details wait only until the hotel PC
// collects them (then they are wiped), and every link ends 4 days after the arrival date.
async function relayCheckin(self, request, path, method, body){
  const url = new URL(request.url);
  const tokenOf = (t) => /^[A-Za-z0-9]{20,40}$/.test(String(t || '')) ? String(t) : '';
  const find = async (t) => {
    const tok = tokenOf(t);
    if(!tok) return null;
    const h = await sha256hex(new TextEncoder().encode('checkin|' + tok));
    const r = self.sql.exec('SELECT h, info, status, exp FROM ci_req WHERE h = ?', h).toArray()[0];
    return r && r.exp > Date.now() ? r : null;
  };
  if(method === 'GET' && path === '/api/relay/i/info'){
    const r = await find(url.searchParams.get('t'));
    if(!r) return json(404, { error: 'This check-in link has ended. Please check in at the front desk.' });
    return json(200, { ...JSON.parse(r.info), status: r.status });
  }
  if(method !== 'POST' || path !== '/api/relay/i/submit') return json(404, { error: 'not found' });
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const hit = self.kvGet('cip:' + ip) || { n: 0, at: Date.now() };
  if(Date.now() - hit.at > 86400e3){ hit.n = 0; hit.at = Date.now(); }
  if(hit.n >= 20) return json(429, { error: 'Too many tries from this phone today. Please check in at the front desk.' });
  hit.n++; self.kvSet('cip:' + ip, hit);
  const b = body();
  const r = await find(b.t);
  if(!r) return json(404, { error: 'This check-in link has ended. Please check in at the front desk.' });
  if(r.status === 'done') return json(409, { error: 'The hotel already has your details. Any change: please tell the front desk.' });
  const d = b.data && typeof b.data === 'object' ? b.data : {};
  const data = JSON.stringify(d);
  if(data.length > 8000) return json(413, { error: 'Too much text' });
  if(str(d.guest, 80).length < 2 || !/^[6-9]\d{9}$/.test(String(d.phone || '').replace(/\D/g, '').slice(-10))) return json(400, { error: 'Enter your name and a 10-digit mobile number' });
  const photo = String(b.photo || '');
  if(photo.length > 1_500_000) return json(413, { error: 'The photo is too large. Take it again.' });
  if(photo && !/^\/9j\/[A-Za-z0-9+/=]+$/.test(photo)) return json(400, { error: 'Add the ID as a photo' });
  self.sql.exec("UPDATE ci_req SET data = ?, photo = ?, status = 'filled', at = ? WHERE h = ?", data, photo, Date.now(), r.h);
  return json(200, { ok: true });
}

async function relayStaff(self, path, text){
  let b = {};
  try{ b = JSON.parse(text || '{}'); }catch(e){ return json(400, { error: 'bad request' }); }
  if(path === '/api/relay/publish'){
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'menu too large' });
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 2000).map(i => ({ id: +i.id, name: str(i.name, 80), cat: str(i.cat, 40) || 'Menu', price: Math.max(0, Math.round(+i.price || 0)), gst: Math.max(0, Math.min(28, +i.gst || 0)), veg: i.veg !== false }));
    const tables = (Array.isArray(b.tables) ? b.tables : []).slice(0, 300).filter(t => t && /^[A-Za-z0-9_-]{8,64}$/.test(t.token)).map(t => ({ token: t.token, name: str(t.name, 20) }));
    self.kvSet('relay', { shop: str(b.shop, 80), on: b.on !== false, items, tables, at: Date.now() });
    return json(200, { ok: true, items: items.length, tables: tables.length });
  }
  if(path === '/api/relay/pull'){
    const items = self.sql.exec('SELECT id, kind, token, body, at FROM relay_inbox ORDER BY at LIMIT 50').toArray();
    return json(200, { items });
  }
  if(path === '/api/relay/ack'){
    for(const id of (Array.isArray(b.ids) ? b.ids : []).slice(0, 100)) self.sql.exec('DELETE FROM relay_inbox WHERE id = ?', String(id));
    return json(200, { ok: true });
  }
  // ---- Full backup of the shop PC's database (HoReCa One): start → parts → finish; latest / part to restore
  if(path === '/api/relay/full/start'){
    const size = Math.floor(+b.size || 0), parts = Math.floor(+b.parts || 0);
    const tree = /^[0-9a-f]{64}$/.test(String(b.tree || '')) ? String(b.tree) : null;
    if(!(size > 0 && size <= FULL_MAX) || parts !== Math.ceil(size / FULL_PART) || !/^[0-9a-f]{64}$/.test(String(b.sha || ''))) return json(400, { error: 'bad backup' });
    if(!tree && size > FULL_WHOLE_MAX) return json(400, { error: 'This backup is too big for this HoReCa One version. Update HoReCa One.' });
    // unfinished uploads older than a day are dropped
    for(const r of self.sql.exec('SELECT id FROM full_bk WHERE done = 0 AND at < ?', Date.now() - 86400000).toArray()) fullDrop(self, r.id);
    const id = randomHex(8);
    const meta = { version: str(b.version, 20), bills: Math.max(0, +b.bills || 0), last_bill: str(b.last_bill, 40), shop: str(b.shop, 80), raw: Math.max(0, +b.raw || 0) };
    self.sql.exec('INSERT INTO full_bk (id, at, size, sha, parts, meta, tree) VALUES (?, ?, ?, ?, ?, ?, ?)', id, Date.now(), size, b.sha, parts, JSON.stringify(meta), tree);
    return json(200, { id, part: FULL_PART });
  }
  if(path === '/api/relay/full/part'){
    const r = self.sql.exec('SELECT parts, done FROM full_bk WHERE id = ?', str(b.id, 20)).toArray()[0];
    const n = Math.floor(+b.n);
    if(!r || r.done || !(n >= 0 && n < r.parts)) return json(400, { error: 'bad part' });
    let bytes;
    try { bytes = unb64(String(b.data || '')); } catch { return json(400, { error: 'bad part' }); }
    if(!bytes.length || bytes.length > FULL_PART) return json(400, { error: 'bad part' });
    let psha = null;
    if(b.psha !== undefined){
      psha = await sha256hex(bytes);
      if(psha !== String(b.psha)) return json(400, { error: 'part damaged on the way, try again' });
    }
    self.sql.exec('INSERT OR REPLACE INTO full_part (id, n, data, psha) VALUES (?, ?, ?, ?)', str(b.id, 20), n, bytes, psha);
    return json(200, { ok: true });
  }
  if(path === '/api/relay/full/finish'){
    const id = str(b.id, 20);
    const r = self.sql.exec('SELECT size, sha, parts, done, tree FROM full_bk WHERE id = ?', id).toArray()[0];
    if(!r) return json(404, { error: 'no such backup' });
    const have = self.sql.exec('SELECT COUNT(*) AS c FROM full_part WHERE id = ?', id).one().c;
    if(have !== r.parts) return json(400, { error: `missing parts (${have}/${r.parts})` });
    let whole = false;
    if(r.tree){
      // each part was checked when it came; now the list of part hashes and the total size
      const rows = self.sql.exec('SELECT psha, length(data) AS len FROM full_part WHERE id = ? ORDER BY n', id).toArray();
      const size = rows.reduce((a, x) => a + x.len, 0);
      const tree = rows.every(x => x.psha) ? await sha256hex(new TextEncoder().encode(rows.map(x => x.psha).join(''))) : '';
      whole = size === r.size && tree === r.tree;
    } else {
      const all = fullBytes(self, id);
      whole = all.length === r.size && (await sha256hex(all)) === r.sha;
    }
    if(!whole){ fullDrop(self, id); return json(400, { error: 'backup did not arrive whole, try again' }); }
    self.sql.exec('UPDATE full_bk SET done = 1, at = ? WHERE id = ?', Date.now(), id);
    for(const o of self.sql.exec('SELECT id FROM full_bk WHERE done = 1 ORDER BY at DESC LIMIT -1 OFFSET 3').toArray()) fullDrop(self, o.id);
    return json(200, { ok: true });
  }
  if(path === '/api/relay/full/latest'){
    const r = self.sql.exec('SELECT id, at, size, sha, parts, meta FROM full_bk WHERE done = 1 ORDER BY at DESC LIMIT 1').toArray()[0];
    return json(200, r ? { id: r.id, at: new Date(r.at).toISOString(), size: r.size, sha: r.sha, parts: r.parts, part: FULL_PART, ...JSON.parse(r.meta) } : { id: null });
  }
  if(path === '/api/relay/full/get'){
    const r = self.sql.exec('SELECT data FROM full_part WHERE id = ? AND n = ?', str(b.id, 20), Math.floor(+b.n)).toArray()[0];
    if(!r) return json(404, { error: 'no such part' });
    return json(200, { data: b64(r.data) });
  }
  if(path === '/api/relay/rpc/wait'){
    // the shop PC waits here (up to 20 s) for phone-app requests that came over the internet
    rpcInit(self);
    self._pcSeen = Date.now();
    if(!self._rpcQueue.length) await new Promise(res => { self._rpcWaiters.push(res); setTimeout(res, 20000); });
    self._pcSeen = Date.now();
    return json(200, { items: self._rpcQueue.splice(0, 20) });
  }
  if(path === '/api/relay/rpc/reply'){
    rpcInit(self);
    const done = self._rpcPending.get(String(b.id || ''));
    if(done){ self._rpcPending.delete(String(b.id)); done({ status: Math.max(200, Math.min(599, +b.status || 200)), body: String(b.body || '').slice(0, 2000000), ctype: str(b.ctype, 80) }); }
    return json(200, { ok: !!done });
  }
  if(path === '/api/relay/support/open'){
    // the shop said "Allow remote support": a 6-digit code (only its hash is kept here) for 30 minutes
    if(!/^[0-9a-f]{64}$/.test(String(b.h || ''))) return json(400, { error: 'bad code' });
    self.kvSet('support', { h: String(b.h), exp: Date.now() + 30 * 60000, fails: 0, at: Date.now() });
    return json(200, { ok: true, minutes: 30 });
  }
  if(path === '/api/relay/support/close'){ self.kvDel('support'); return json(200, { ok: true }); }
  if(path === '/api/relay/plan'){
    // The shop PC asks for its plan key (every 2 minutes) and reports once per key whether it applied (or why not),
    // so Super Admin can show: waiting for the PC / reached the PC / applied / the error
    const pk = (self.account || {}).planKey;
    if(pk){
      const now = Date.now();
      if(b.report && typeof b.report === 'object'){
        pk.report = { at: now, ok: !!b.report.ok, error: str(b.report.error, 200), business: str(b.report.business, 10), keyEnd: str(b.report.keyEnd, 12) };
        pk.pulled = now; self.saveAccount();
      } else if(!pk.pulled || now - pk.pulled > 10 * 60000){ pk.pulled = now; self.saveAccount(); }
    }
    // Super Admin's Lock / Warning / Suspend for a HoReCa One PC (the PC stops or warns billing)
    const a = self.account || {};
    const lock = a.status === 'suspended' ? { lv: 2, msg: '' } : a.lock ? { lv: +a.lock.lv || 0, msg: a.lock.msg || '' } : { lv: 0, msg: '' };
    return json(200, { key: (pk || {}).key || '', lock, status: a.status === 'suspended' ? 'suspended' : 'active' });
  }
  if(path === '/api/relay/phones'){
    // the shop PC's staff mobile numbers: hashed here, so the phone app can find this hotel from a number
    const phones = [...new Set((Array.isArray(b.phones) ? b.phones : []).map(asPhone).filter(Boolean))].slice(0, 100);
    const hs = await Promise.all(phones.map(p => sha256('phone-ix|' + p)));
    await regJson(self.env, '/phoneix/set', { code: self.account.code, hs });
    return json(200, { ok: true, n: hs.length });
  }
  if(path === '/api/relay/owner'){
    // the shop PC's snapshot for the owner view + hashes of the open owner links and of the owner / manager
    // phones' sign-ins (empty lists = all closed)
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'too large' });
    const keys = (Array.isArray(b.keys) ? b.keys : []).filter(k => /^[0-9a-f]{64}$/.test(k)).slice(0, 20);
    const sessions = (Array.isArray(b.sessions) ? b.sessions : []).filter(x => x && /^[0-9a-f]{64}$/.test(x.h) && ['owner', 'manager'].includes(x.role))
      .slice(0, 30).map(x => ({ h: x.h, name: str(x.name, 60), role: x.role, perms: (Array.isArray(x.perms) ? x.perms : []).map(p => str(p, 30)).slice(0, 40) }));
    const open = (keys.length || sessions.length) && b.snap && typeof b.snap === 'object';
    self.kvSet('owner_view', open ? { keys, sessions, snap: b.snap, at: str(b.at, 40) || new Date().toISOString() } : { keys: [], sessions: [] });
    return json(200, { ok: true, keys: keys.length, sessions: sessions.length });
  }
  if(path === '/api/relay/page'){
    // the phone app page, so the app still opens while the shop PC is off
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'too large' });
    const html = String(b.html || '');
    if(!html.startsWith('<!doctype html>')) return json(400, { error: 'page' });
    self.kvSet('phone_page', { version: str(b.version, 20), html });
    return json(200, { ok: true });
  }
  // ---- Online check-in links (HoReCa One): the PC opens a link (hash only), collects what guests sent, then the cloud forgets it
  // ---- Feedback links (HoReCa One): the PC opens a link (hash only), collects the ratings, then the cloud forgets them
  if(path === '/api/relay/fb/open'){
    const h = String(b.h || ''), i = b.info && typeof b.info === 'object' ? b.info : {};
    if(!/^[0-9a-f]{64}$/.test(h)) return json(400, { error: 'bad request' });
    self.sql.exec("DELETE FROM fb_req WHERE exp < ?", Date.now());
    if(self.sql.exec("SELECT COUNT(*) AS n FROM fb_req").toArray()[0].n >= 3000) return json(429, { error: 'Too many open feedback links' });
    const review = /^https:\/\/[^\s"<>]{5,300}$/.test(String(i.review || '')) ? String(i.review) : '';
    const info = JSON.stringify({ shop: str(i.shop, 80), kind: i.kind === 'stay' ? 'stay' : 'bill', review });
    self.sql.exec("INSERT INTO fb_req (h, info, at, exp) VALUES (?, ?, ?, ?) ON CONFLICT(h) DO NOTHING", h, info, Date.now(), Date.now() + 10 * 864e5);
    return json(200, { ok: true });
  }
  if(path === '/api/relay/fb/pending'){
    const items = self.sql.exec("SELECT h, stars, comment FROM fb_req WHERE status = 'answered' ORDER BY at LIMIT 50").toArray();
    return json(200, { items });
  }
  if(path === '/api/relay/fb/done'){
    for(const h of (Array.isArray(b.hs) ? b.hs : []).slice(0, 60)) self.sql.exec("UPDATE fb_req SET comment = '', status = 'done' WHERE h = ?", String(h));
    return json(200, { ok: true });
  }
  if(path === '/api/relay/ci/open'){
    const h = String(b.h || ''), i = b.info && typeof b.info === 'object' ? b.info : {};
    if(!/^[0-9a-f]{64}$/.test(h) || !/^\d{4}-\d{2}-\d{2}$/.test(String(i.start || ''))) return json(400, { error: 'bad request' });
    self.sql.exec("DELETE FROM ci_req WHERE exp < ?", Date.now());
    const open = self.sql.exec("SELECT COUNT(*) AS n FROM ci_req").toArray()[0].n;
    if(open >= 500 && !self.sql.exec('SELECT 1 FROM ci_req WHERE h = ?', h).toArray().length) return json(429, { error: 'Too many open check-in links' });
    const exp = Math.min(Date.parse(i.start + 'T00:00:00Z') + 4 * 864e5, Date.now() + 130 * 864e5);
    const info = JSON.stringify({ shop: str(i.shop, 80), guest: str(i.guest, 80), start: i.start, nights: Math.max(1, Math.min(365, Math.round(+i.nights || 1))), type: str(i.type, 40), checkin: str(i.checkin, 5) });
    self.sql.exec("INSERT INTO ci_req (h, info, at, exp) VALUES (?, ?, ?, ?) ON CONFLICT(h) DO UPDATE SET info = excluded.info, exp = excluded.exp, status = CASE WHEN ci_req.status = 'done' THEN 'open' ELSE ci_req.status END", h, info, Date.now(), exp);
    return json(200, { ok: true });
  }
  if(path === '/api/relay/ci/pending'){
    self.sql.exec("DELETE FROM ci_req WHERE exp < ?", Date.now());
    const items = self.sql.exec("SELECT h, data, photo FROM ci_req WHERE status = 'filled' ORDER BY at LIMIT 4").toArray()
      .map(r => ({ h: r.h, data: JSON.parse(r.data || '{}'), photo: r.photo }));
    return json(200, { items });
  }
  if(path === '/api/relay/ci/done'){
    // the PC has it: forget the guest's details and photo; the link only shows "received" until it expires
    for(const h of (Array.isArray(b.hs) ? b.hs : []).slice(0, 20)) self.sql.exec("UPDATE ci_req SET data = '', photo = '', status = 'done' WHERE h = ?", String(h));
    return json(200, { ok: true });
  }
  if(path === '/api/relay/book/publish'){
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'too large' });
    const i = b.info && typeof b.info === 'object' ? b.info : { on: false };
    const types = (Array.isArray(i.types) ? i.types : []).slice(0, 40).map(t => ({
      type: str(t.type, 40), capacity: Math.max(1, Math.min(20, +t.capacity || 2)), gst: Math.max(0, Math.min(28, +t.gst || 0)), rooms: Math.max(0, +t.rooms || 0),
      free: (Array.isArray(t.free) ? t.free : []).slice(0, 120).map(n => Math.max(0, Math.round(+n || 0))),
      rates: (Array.isArray(t.rates) ? t.rates : []).slice(0, 120).map(n => Math.max(0, Math.round(+n || 0))),
    })).filter(t => t.type);
    self.kvSet('book_info', i.on ? { on: true, shop: str(i.shop, 80), phone: str(i.phone, 20), address: str(i.address, 200), checkin: str(i.checkin, 5), note: str(i.note, 300),
      from: /^\d{4}-\d{2}-\d{2}$/.test(i.from) ? i.from : '', types, at: Date.now() } : { on: false });
    return json(200, { ok: true, types: types.length });
  }
  if(path === '/api/relay/book/pending'){
    // room requests only ('w…'); table requests ('t…') go to /api/relay/table/pending
    const items = self.sql.exec("SELECT id, body FROM book_req WHERE status = 'pending' AND id LIKE 'w%' ORDER BY at LIMIT 20").toArray().map(r => ({ ...JSON.parse(r.body), id: r.id }));
    return json(200, { items });
  }
  // ---- Online table booking (HoReCa One): opening times and free seats per half hour for 30 days, from the PC
  if(path === '/api/relay/table/publish'){
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'too large' });
    const i = b.info && typeof b.info === 'object' ? b.info : { on: false };
    const times = (Array.isArray(i.times) ? i.times : []).slice(0, 48).map(t => String(t)).filter(t => /^\d{2}:\d{2}$/.test(t));
    const free = (Array.isArray(i.free) ? i.free : []).slice(0, 31).map(d => (Array.isArray(d) ? d : []).slice(0, times.length).map(n => Math.max(0, Math.min(99, Math.round(+n || 0)))));
    self.kvSet('table_info', i.on ? { on: true, shop: str(i.shop, 80), phone: str(i.phone, 20), address: str(i.address, 200), note: str(i.note, 300),
      from: /^\d{4}-\d{2}-\d{2}$/.test(i.from) ? i.from : '', times, free, at: Date.now() } : { on: false });
    return json(200, { ok: true });
  }
  if(path === '/api/relay/table/pending'){
    const items = self.sql.exec("SELECT id, body FROM book_req WHERE status = 'pending' AND id LIKE 't%' ORDER BY at LIMIT 20").toArray().map(r => ({ ...JSON.parse(r.body), id: r.id }));
    return json(200, { items });
  }
  if(path === '/api/relay/book/done'){
    for(const d of (Array.isArray(b.items) ? b.items : []).slice(0, 50)){
      const st = d.status === 'confirmed' ? 'confirmed' : 'declined';
      const res = { rooms: (Array.isArray(d.rooms) ? d.rooms : []).slice(0, 10).map(x => str(x, 10)), total: Math.max(0, Math.round(+d.total || 0)), msg: str(d.msg, 200) };
      self.sql.exec("UPDATE book_req SET status = ?, result = ?, done_at = ? WHERE id = ? AND status = 'pending'", st, JSON.stringify(res), Date.now(), str(d.id, 40));
    }
    // old answered requests go after 30 days
    self.sql.exec("DELETE FROM book_req WHERE status != 'pending' AND done_at < ?", Date.now() - 30 * 864e5);
    return json(200, { ok: true });
  }
  if(path === '/api/relay/c/pending'){
    const items = self.sql.exec("SELECT id, body FROM app_bill WHERE status = 'pending' ORDER BY at LIMIT 30").toArray().map(r => ({ ...JSON.parse(r.body), id: r.id }));
    return json(200, { items });
  }
  if(path === '/api/relay/c/done'){
    for(const d of (Array.isArray(b.items) ? b.items : []).slice(0, 50)){
      if(d.error) self.sql.exec("UPDATE app_bill SET error = ? WHERE id = ?", str(d.error, 300), str(d.id, 40));
      else self.sql.exec("UPDATE app_bill SET status = 'done', done_at = ?, error = NULL WHERE id = ?", Date.now(), str(d.id, 40));
    }
    return json(200, { ok: true });
  }
  if(path === '/api/relay/status'){
    if((text || '').length > RELAY_PUBLISH_MAX) return json(413, { error: 'too large' });
    self.kvSet('relay_st', b.tables && typeof b.tables === 'object' ? b.tables : {});
    return json(200, { ok: true });
  }
  return json(404, { error: 'not found' });
}

// ----- Super Admin (vendor) -----
const normHost = h => String(h || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
const validHost = h => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h);

async function admin(request, env, path){
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
  const ip = request.headers.get('CF-Connecting-IP') || '';
  // A short Admin Key is only safe with a lock after a few wrong tries
  const guard = await regJson(env, '/adminguard', { ip });
  if(guard.locked) return json(429, { error: `Too many wrong Admin Keys. Super Admin is locked for ${guard.minutes} more minutes.` });
  if(!env.ADMIN_KEY || !sameText(request.headers.get('X-Setu-Admin'), env.ADMIN_KEY)){
    await regCall(env, '/adminguard', { ip, fail: true });
    await new Promise(r => setTimeout(r, 1000));   // slow down guessing
    return json(401, { error: 'admin key' });
  }
  // Authenticator app (when switched on): Admin Key + a 6-digit code once per device (30-day session)
  const totp = (await regJson(env, '/conf/get', { k: 'totp' })).v || {};
  const otpWrong = async () => { await regCall(env, '/adminguard', { ip, fail: true }); return json(401, { error: 'Wrong authenticator code' }); };
  if(path === '/api/admin/totp/login'){
    if(!totp.on) return json(400, { error: 'The authenticator app is not switched on' });
    if(!(await totpOk(totp.secret, body.code))) return otpWrong();
    await regCall(env, '/adminguard', { ip, ok: true });
    return json(200, { session: await otpSession(env, totp.secret, Date.now() + OTP_SESSION_DAYS * DAY) });
  }
  if(totp.on && env.ADMIN_TOTP_OFF !== '1' && !(await otpSessionOk(env, totp.secret, request.headers.get('X-Setu-Otp'))))
    return json(401, { error: 'otp' });
  if(guard.minutes === 0) await regCall(env, '/adminguard', { ip, ok: true });
  const log = (action, code, detail) => regCall(env, '/audit/add', { actor: 'admin ' + ip, action, code, detail }).catch(() => {});
  const validCode = c => /^[A-Z0-9]{4,12}$/.test(c || '');
  const hotelCall = (code, p, b) => hotelStub(env, code).fetch('https://hotel' + p, { method: 'POST', body: JSON.stringify(b || {}) });

  // Clear every Admin Key lock (e.g. a phone that kept trying an old remembered key)
  if(path === '/api/admin/unlock'){
    await regCall(env, '/adminguard', { reset: true });
    await log('Admin locks cleared', '', '');
    return json(200, { ok: true });
  }
  // Authenticator setup: a new secret (not active yet) → the right code from the app switches it on
  if(path === '/api/admin/totp'){
    return json(200, { on: !!totp.on });
  }
  if(path === '/api/admin/totp/setup'){
    const secret = b32encode(crypto.getRandomValues(new Uint8Array(20)));
    await regCall(env, '/conf/set', { k: 'totp', v: { ...totp, pending: secret } });
    return json(200, { secret, uri: `otpauth://totp/Setu%20Super%20Admin?secret=${secret}&issuer=Aghanya%20Devanya%20Enterprises&digits=6&period=30` });
  }
  if(path === '/api/admin/totp/enable'){
    if(!totp.pending) return json(400, { error: 'Start the setup first' });
    if(!(await totpOk(totp.pending, body.code))) return otpWrong();
    await regCall(env, '/conf/set', { k: 'totp', v: { on: true, secret: totp.pending, at: Date.now() } });
    await log('Authenticator app switched on', '', '');
    return json(200, { session: await otpSession(env, totp.pending, Date.now() + OTP_SESSION_DAYS * DAY) });
  }
  if(path === '/api/admin/totp/disable'){
    if(!totp.on) return json(200, { ok: true });
    if(!(await totpOk(totp.secret, body.code))) return otpWrong();
    await regCall(env, '/conf/set', { k: 'totp', v: {} });
    await log('Authenticator app switched off', '', '');
    return json(200, { ok: true });
  }
  // One-time code that allows a bulk delete in this hotel's Setu (30 minutes, one use)
  if(path === '/api/admin/delcode'){
    if(!validCode(body.code)) return json(400, { error: 'hotel code required' });
    const r = await hotelCall(body.code, '/internal/delcode', {});
    if(!r.ok) return json(r.status, { error: 'hotel not found' });
    await log('Delete code made', body.code, '');
    return json(200, await r.json());
  }
  // Updates for every counter PC: see the newest version, pause / resume it (a bad release is held back)
  if(path === '/api/admin/update'){
    if(body.hold !== undefined || body.notes !== undefined){
      const c = (await regJson(env, '/conf/get', { k: 'update' })).v || {};
      const nv = { ...c, ...(body.hold !== undefined ? { hold: !!body.hold } : {}), ...(body.notes !== undefined ? { notes: str(body.notes, 500) } : {}) };
      await regCall(env, '/conf/set', { k: 'update', v: nv });
      await log(nv.hold ? 'Updates paused' : 'Updates released', '', nv.notes || '');
    }
    return json(200, await updateManifest(env, request));
  }
  if(path === '/api/admin/meta'){
    return json(200, {
      features: Object.fromEntries(Object.entries(FEATURES).map(([k, v]) => [k, v.label])),
      tiers: TIERS, templates: Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { label: v.label, tier: v.tier }])),
      plans: plans(env), baseDomain: env.BASE_DOMAIN || '', customDomains: !!(env.CF_API_TOKEN && env.CF_ZONE_ID),
      cnameTarget: env.SAAS_CNAME_TARGET || '', razorpay: !!env.RAZORPAY_KEY_ID, trialDays: +env.TRIAL_DAYS || 7
    });
  }
  if(path === '/api/admin/hotels') return registry(env).fetch('https://registry/list', { method: 'POST', body: '{}' });
  if(path === '/api/admin/stats') return registry(env).fetch('https://registry/stats', { method: 'POST', body: '{}' });
  if(path === '/api/admin/audit') return regCall(env, '/audit/list', { code: validCode(body.code) ? body.code : '' });

  if(path === '/api/admin/create'){
    // The same form sent again (many taps, a retry) makes no second hotel: it gets the first one back
    const idem = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.idemKey || '')) ? String(body.idemKey) : '';
    if(idem){
      const c = await regJson(env, '/idem/claim', { k: 'create:' + idem });
      if(c.busy) return json(409, { error: 'This hotel is already being created. Please wait.', code: 'IN_PROGRESS' });
      if(c.done) return json(200, { ...c.result, duplicate: true });
    }
    try{
    // One mobile number = one hotel: the Super Admin form asks (checkPhone) and a second hotel on the same number
    // (same owner, second outlet) is made only after the vendor confirms it (allowDuplicatePhone)
    const dupPhone = asPhone(body.phone);
    if(dupPhone && body.checkPhone && !body.allowDuplicatePhone){
      const used = ((await regJson(env, '/byphone', { phone: dupPhone })).hotels || []);
      if(used.length){
        if(idem) await regCall(env, '/idem/done', { k: 'create:' + idem, result: null });
        return json(409, { error: `Mobile ${dupPhone} is already registered for ${used.map(h => `${h.name} (${h.code})`).join(', ')}.`, code: 'PHONE_IN_USE', hotels: used });
      }
    }
    if(body.offline){
      // Offline hotel: no cloud login. One form = hotel record (Offline) + the licence key for its counter PC
      const done = r => idem ? regCall(env, '/idem/done', { k: 'create:' + idem, result: r }) : null;
      const fail = async (s, e) => { await done(null); return json(s, { error: e }); };
      const iid = String(body.installId || '').trim().toUpperCase();
      if(!/^SETU-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(iid)) return fail(400, 'Enter the Install ID shown on the counter PC (e.g. SETU-AB12-CD34)');
      const lp = await licPriv(env);
      if(!lp.pem) return fail(400, 'Keygen is not set up yet. First add the key file in Keygen → Setup.');
      const pl = offlinePlan(body);
      if(pl.error) return fail(400, pl.error);
      if((await regJson(env, '/blocked/check', { iid })).blocked) return fail(403, 'This computer is blocked. Unblock it in More → Blocked computers first.');
      const owner = (await regJson(env, '/byiid', { iid })).code;
      if(owner) return fail(409, `This computer already belongs to hotel ${owner}. Open that hotel and use Renewal key.`);
      const input = signupInput({ ...body, password: tempPassword() });
      if(input.error) return fail(400, input.error);
      const res = await createHotel(env, input, { days: pl.lifetime ? 3650 : pl.days, admin: true, tier: TIERS[body.tier] ? body.tier : undefined,
        status: 'active', plan: 'offline', iid, installId: iid, noKey: true, lifetime: pl.lifetime });
      if(!res.ok){ await done(null); return res; }
      const { code } = await res.json();
      const key = await makeLicenseKey(env, iid, pl.value, pl.kind, lp.pem);
      const until = pl.lifetime ? 0 : Date.now() + pl.days * DAY;
      await hotelCall(code, '/internal/activate', { key, days: pl.days || 3650, paidUntil: until || Date.now() + 3650 * DAY, lifetime: pl.lifetime, plan: 'offline', installId: iid });
      await hotelCall(code, '/internal/admin', { offline: true });
      await regCall(env, '/update', { code, lic: licText(pl.lifetime, until), iid });
      const out = { code, offline: true, installId: iid, key, label: pl.label, until, lifetime: pl.lifetime };
      await log('Offline hotel created', code, `${input.name} · ${input.businessType} · ${pl.label} · ${iid}`);
      await done(out);
      return json(200, out);
    }
    // Vendor-issued login: with no password typed, a temporary one is made; the owner must change it at first sign-in
    const generated = !body.password ? tempPassword() : '';
    if(generated) body.password = generated;
    // "Client sets own password at first sign-in" is ON unless the vendor turned it off (mustChange: false)
    const mustChange = body.mustChange !== false;
    const input = signupInput(body);
    if(input.error){ if(idem) await regCall(env, '/idem/done', { k: 'create:' + idem, result: null }); return json(400, input); }
    const days = Math.max(1, Math.min(3650, +body.days || 14));
    const res = await createHotel(env, input, { days, admin: true, tier: TIERS[body.tier] ? body.tier : undefined,
      status: body.paid ? 'active' : 'trial', plan: body.paid ? 'manual' : 'trial', mustChange: mustChange });
    if(!res.ok){ if(idem) await regCall(env, '/idem/done', { k: 'create:' + idem, result: null }); return res; }
    const j = await res.json();
    await log('Hotel created', j.code, `${input.name} · ${input.businessType} · ${days} days${body.paid ? ' (paid)' : ''}`);
    // A repeat of this request gets the hotel back, never the password or keys (shown once, here)
    if(idem) await regCall(env, '/idem/done', { k: 'create:' + idem, result: { code: j.code, loginId: j.code, username: 'owner', mustChange } });
    // The password is shown to the vendor once (Login Card); only its salted hash is stored
    return json(200, { ...j, loginId: j.code, username: 'owner', ...(generated ? { ownerPassword: generated } : {}), mustChange });
    }catch(e){ if(idem) await regCall(env, '/idem/done', { k: 'create:' + idem, result: null }).catch(() => {}); throw e; }
  }

  // ----- Setu AI settings (one Gemini key for all hotels) -----
  if(path === '/api/admin/drive') return driveAdmin(request, env, body);
  if(path === '/api/admin/ai'){
    const c = await aiConf(env), u = await regJson(env, '/ai/use', { code: '' });
    if(body.set){
      const v = (await regJson(env, '/conf/get', { k: 'gemini' })).v || {};
      const key = String(body.key || '').trim();
      if(key && !/^[A-Za-z0-9_.\-]{20,200}$/.test(key)) return json(400, { error: 'This does not look like a Gemini API key' });
      const nv = { key: key || v.key || '', model: str(body.model, 60) || v.model || AI_DEFAULTS.model, limit: Math.max(1, Math.min(1000, +body.limit || v.limit || AI_DEFAULTS.limit)) };
      await regCall(env, '/conf/set', { k: 'gemini', v: nv });
      await log('Setu AI settings', '', `model ${nv.model}, limit ${nv.limit}${key ? ', new key' : ''}`);
      Object.assign(c, nv);
    }
    let test = null;
    if(body.test){
      if(!c.key) test = { ok: false, error: 'Enter the key first' };
      else { try{ test = { ok: true, answer: (await gemini(env, c, 'Sirf "OK" likho.', 'Short reply.')).slice(0, 80) }; await aiKeepModel(env, c); }catch(e){ test = { ok: false, error: e.message }; } }
    }
    return json(200, { hasKey: !!c.key, keyEnd: c.key ? c.key.slice(-4) : '', model: c.model, limit: c.limit, today: u.total || 0, hotelsToday: u.hotels || 0, test });
  }
  // Features & business type of a HoReCa One client: make the plan key and send it to the shop PC
  // Remote support (has cmd) and the older web support link (minutes, reason) share this path
  if(path === '/api/admin/support' && body.cmd !== undefined){
    // Remote support: every command goes to the shop PC only while the shop's support session is open
    const code = String(body.code || '').toUpperCase();
    if(!validCode(code)) return json(400, { error: 'Choose a hotel' });
    const r = await hotelCall(code, '/internal/remote', { pin: String(body.pin || '').replace(/\D/g, '').slice(0, 6), cmd: body.cmd, args: body.args || {} });
    const d = await r.json().catch(() => ({ error: 'The shop PC sent a bad answer' }));
    if(r.ok && body.cmd !== 'overview' && body.cmd !== 'errors' && body.cmd !== 'settings') await log('Remote support', code, String(body.cmd) + (body.args && body.args.key ? ' ' + String(body.args.key) : ''));
    return json(r.status, d);
  }
  if(path === '/api/admin/planKey'){
    const code = String(body.code || '').toUpperCase();
    if(!validCode(code)) return json(400, { error: 'Choose a hotel' });
    if(!body.edition){
      const r = await hotelCall(code, '/internal/admin', {});
      const d = await r.json().catch(() => ({}));
      return json(r.ok ? 200 : 400, r.ok ? { plan: d.plan || null, features: PLAN_FEATURES } : { error: d.error || 'Hotel not found' });
    }
    const lp = await licPriv(env);
    if(!lp.pem) return json(400, { error: 'Keygen is not set up yet. First add the key file in Keygen → Setup.' });
    const features = Array.isArray(body.features) ? body.features.map(String) : [];
    // subscription: until (ms) = last day the shop PC may bill; lifetime: no end date
    const until = body.lifetime ? null : +body.until || null;
    if(!body.lifetime && !until) return json(400, { error: 'Choose how long the plan runs (days or lifetime)' });
    let key;
    try { key = await makePlanKey(lp.pem, body.business, String(body.edition), features, until); } catch(e){ return json(400, { error: e.message }); }
    const short = await makeShortCode(body.business, String(body.edition), features, until);
    const r = await hotelCall(code, '/internal/admin', { planKey: { key, short, edition: String(body.edition), features, business: String(body.business).replace(/\D/g, '').slice(-10), until } });
    if(!r.ok) return json(400, { error: (await r.json().catch(() => ({}))).error || 'Could not save it for this hotel' });
    // the plan end shows as the client's licence in Super Admin (lists, renewals due, dashboard)
    await regCall(env, '/update', { code, lic: licText(!until, until || 0) });
    await log('Plan key', code, `${body.edition} · ${features.length ? features.join(', ') : 'basic only'} · ${until ? 'till ' + new Date(until).toISOString().slice(0, 10) : 'lifetime'}`);
    return json(200, { key, short, sent: true });
  }
  if(path === '/api/admin/keygen'){
    if(body.setKey !== undefined){
      const pem = String(body.setKey || '').trim();
      if(pem && !await licPrivMatches(env, pem)) return json(400, { error: 'This is not the real Setu key file (setu-license-private.pem)' });
      await regCall(env, '/conf/set', { k: 'licpriv', v: pem.replace(/-----[^-]+-----|\s/g, '') });
      await log('Keygen setup', '', pem ? 'signing key saved' : 'signing key removed');
    }
    const lp = await licPriv(env);
    // Master Key for the vendor's pendrive: any new PC, a few days, until the real key is sent from Super Admin
    if(body.master){
      if(!lp.pem) return json(400, { error: 'Keygen is not set up yet. First add the key file in Keygen → Setup.' });
      const d = Math.round(+body.days || 7);
      if(d < 1 || d > 30) return json(400, { error: 'A Master Key can be for 1 to 30 days' });
      const key = await makeLicenseKey(env, '', d, 6, lp.pem);
      await log('Master Key made', '', `${d} days, usable ${MASTER_KEY_LIFE} days`);
      return json(200, { key, label: `Master Key (${d} days)`, days: d, usableTill: Date.now() + MASTER_KEY_LIFE * DAY });
    }
    if(!body.installId) return json(200, { ready: !!lp.pem, from: lp.from, plans: Object.fromEntries(Object.entries(KEY_PLANS).map(([k, v]) => [k, v[2]])) });
    if(!lp.pem) return json(400, { error: 'Keygen is not set up yet. First add the key file in Keygen → Setup.' });
    const iid = String(body.installId).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 30);
    if(iid.replace(/-/g, '').length < 8) return json(400, { error: 'The Install ID is not valid (e.g. SETU-AB12-CD34)' });
    let kind, value, label;
    if(KEY_PLANS[body.plan]) [kind, value, label] = KEY_PLANS[body.plan];
    else { value = Math.round(+body.days || 0); if(value < 1 || value > 3650) return json(400, { error: 'Days must be between 1 and 3650' }); kind = 1; label = value + ' Days'; }
    // "set": the licence becomes exactly this many days from today (also shortens a longer one); needs Setu v1.0.16+
    if(body.set && kind === 1){ kind = 5; label += ' (date set)'; }
    const key = await makeLicenseKey(env, iid, value, kind, lp.pem);
    // Send it to the hotel's counter PC through the cloud (it activates on its next sync)
    let sentTo = '';
    if(body.send && kind !== 4){
      const to = validCode(String(body.code || '').toUpperCase()) ? String(body.code).toUpperCase() : (await regJson(env, '/byiid', { iid })).code;
      if(!to) return json(200, { key, label, sentTo: '', note: 'This computer is not connected to the cloud yet. Enter the key on the PC yourself.' });
      const r = await hotelCall(to, '/internal/admin', { pushKey: key });
      if(!r.ok) return json(200, { key, label, sentTo: '', note: 'Could not send it to the hotel. Enter the key on the PC yourself.' });
      sentTo = to;
    }
    await log('Key made', sentTo || '', `${label} · ${iid}${sentTo ? ' · sent to PC' : ''}`);
    return json(200, { key, label, sentTo });
  }
  if(path === '/api/admin/tickets') return regCall(env, '/ticket/list', { code: validCode(body.code) ? body.code : '', read: body.read ? 'admin' : '' });
  if(path === '/api/admin/blocked') return regCall(env, '/blocked/list', {});
  if(path === '/api/admin/unblock'){
    const iid = String(body.iid || '');
    await regCall(env, '/blocked/remove', { iid });
    await log('Computer unblocked', '', iid);
    return json(200, { ok: true });
  }

  const code = String(body.code || '').toUpperCase();
  if(!validCode(code)) return json(400, { error: 'code' });

  // Offline hotel: a renewal key for the same counter PC. One Apply = one key, so its days are never added twice on the PC
  if(path === '/api/admin/offline/renew'){
    const op = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.opId || '')) ? 'renew:' + code + ':' + body.opId : '';
    if(!op) return json(400, { error: 'opId required' });
    const c = await regJson(env, '/idem/claim', { k: op });
    if(c.busy) return json(409, { error: 'This key is already being made. Please wait.', code: 'IN_PROGRESS' });
    if(c.done) return json(200, { ...c.result, duplicate: true });
    const done = r => regCall(env, '/idem/done', { k: op, result: r });
    const h = (await regJson(env, '/hotel/get', { code })).hotel;
    if(!h){ await done(null); return json(404, { error: 'hotel not found' }); }
    if(!+h.offmode || !/^SETU-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(h.iid || '')){ await done(null); return json(400, { error: 'Renewal key is for an Offline hotel with an Install ID. Use Keygen for this hotel.' }); }
    const lp = await licPriv(env);
    if(!lp.pem){ await done(null); return json(400, { error: 'Keygen is not set up yet. First add the key file in Keygen → Setup.' }); }
    const pl = offlinePlan(body);
    if(pl.error){ await done(null); return json(400, { error: pl.error }); }
    const key = await makeLicenseKey(env, h.iid, pl.value, pl.kind, lp.pem);
    // Same rule as the PC: days are added to the current licence, or start today when it has ended
    const cur = h.lic && h.lic !== 'lifetime' ? Date.parse(h.lic) || 0 : 0;
    const until = pl.lifetime ? 0 : Math.max(cur, Date.now()) + pl.days * DAY;
    await hotelCall(code, '/internal/activate', { key, days: pl.days || 3650, paidUntil: until || Date.now() + 3650 * DAY, lifetime: pl.lifetime, plan: 'offline', installId: h.iid });
    await regCall(env, '/update', { code, lic: licText(pl.lifetime || h.lic === 'lifetime', until) });
    const out = { code, installId: h.iid, key, label: pl.label, until, lifetime: pl.lifetime || h.lic === 'lifetime' };
    await log('Offline renewal key', code, `${pl.label} · ${h.iid}`);
    await done(out);
    return json(200, out);
  }

  if(path === '/api/admin/ticket'){
    const r = await regCall(env, '/ticket/put', { code, by: 'admin', id: String(body.id || ''), text: body.reply || '', status: body.status });
    if(r.ok) await log('Ticket reply', code, str(body.reply || body.status, 120));
    return r;
  }
  if(path === '/api/admin/errors'){
    const r = await hotelCall(code, '/internal/errors', { clear: !!body.clear, id: body.id || '', showCleared: !!body.showCleared });
    if(body.clear && r.ok) await log(body.id ? 'Error dismissed' : 'Errors cleared', code, body.id ? str(body.kya || body.id, 120) : 'all');
    return r;
  }
  if(path === '/api/admin/backup'){
    const r = await hotelCall(code, '/internal/backup', {});
    if(!r.ok) return r;
    await log('Backup downloaded', code, '');
    return new Response(r.body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="setu-${code}-${istDay()}.json"` } });
  }
  if(path === '/api/admin/delete'){
    if(String(body.confirm || '').toUpperCase() !== code) return json(400, { error: 'Type the Hotel Code to confirm' });
    const doms = (await regJson(env, '/domain/list', { code })).domains || [];
    for(const d of doms){ if(d.cf_id){ try{ await cfApi(env, 'DELETE', '/custom_hostnames/' + d.cf_id); }catch(e){} } }
    const rm = await regJson(env, '/hotel/remove', { code, block: !!body.block });
    await hotelCall(code, '/internal/delete', {});
    await log('Hotel deleted', code, (body.block ? 'computer blocked ' : '') + (rm.iid || ''));
    return json(200, { ok: true });
  }

  if(path === '/api/admin/hotel'){
    // Changes that ADD (days, payment, WhatsApp credits) are applied once per operation id: a repeated tap or a
    // network retry of the same "Apply" adds nothing more
    const upd = body.update || {}, adds = ['days', 'amount', 'addWaCredits'].some(k => upd[k] !== undefined);
    const op = adds && /^[A-Za-z0-9_-]{8,64}$/.test(String(body.opId || '')) ? 'upd:' + code + ':' + body.opId : '';
    if(op){
      const c = await regJson(env, '/idem/claim', { k: op });
      if(c.busy) return json(409, { error: 'This change is already being applied. Please wait.', code: 'IN_PROGRESS' });
      if(c.done){ const v = await hotelCall(code, '/internal/admin', {}); return json(200, { ...(await v.json()), duplicate: true }); }
    }
    const r = await hotelCall(code, '/internal/admin', upd);
    if(op) await regCall(env, '/idem/done', { k: op, result: r.ok ? { ok: true } : null }).catch(() => {});
    if(!r.ok) return r;
    const j = await r.json();
    j.domains = (await regJson(env, '/domain/list', { code })).domains;
    if(j.notes && j.notes.length) await log('Hotel changed', code, j.notes.join(', '));
    return json(200, j);
  }
  if(path === '/api/admin/support'){
    const r = await hotelCall(code, '/internal/support', { minutes: body.minutes, reason: body.reason });
    if(!r.ok) return r;
    const j = await r.json();
    await log('Support access', code, `${j.minutes} min · ${str(body.reason, 120)}`);
    return json(200, { ...j, url: new URL(request.url).origin + '/hotel_erp.html#support=' + code + '.' + j.token });
  }

  // ----- Domain Manager -----
  if(path === '/api/admin/domain/add'){
    if(body.kind === 'sub'){
      if(!env.BASE_DOMAIN) return json(400, { error: 'Set BASE_DOMAIN in wrangler.toml to use subdomains' });
      const slug = String(body.value || '').trim().toLowerCase();
      if(!/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(slug) || ['www', 'app', 'admin', 'api', 'mail'].includes(slug)) return json(400, { error: 'Slug may contain only a-z, 0-9 and - (2-30 characters)' });
      const host = slug + '.' + env.BASE_DOMAIN;
      const r = await regCall(env, '/domain/put', { host, code, kind: 'sub', status: 'active' });
      if(!r.ok) return r;
      await log('Subdomain', code, host);
      return json(200, { host, status: 'active', records: [] });
    }
    const host = normHost(body.value);
    if(!validHost(host)) return json(400, { error: 'Invalid domain (e.g. erp.hotelroyal.com)' });
    if(env.BASE_DOMAIN && (host === env.BASE_DOMAIN || host.endsWith('.' + env.BASE_DOMAIN))) return json(400, { error: 'Use the Subdomain option for your base domain' });
    const exists = (await regJson(env, '/domain/get', { host })).domain;
    if(exists && exists.code !== code) return json(409, { error: 'This domain is already linked to another hotel' });
    let ch;
    try{ ch = await cfApi(env, 'POST', '/custom_hostnames', { hostname: host, ssl: { method: 'txt', type: 'dv' } }); }
    catch(e){ return json(502, { error: e.message }); }
    const records = domainInstructions(env, ch);
    const r = await regCall(env, '/domain/put', { host, code, kind: 'custom', status: 'pending', cf_id: ch.id, info: { records } });
    if(!r.ok) return r;
    await log('Custom domain added', code, host);
    return json(200, { host, status: 'pending', records });
  }
  if(path === '/api/admin/domain/check' || path === '/api/admin/domain/remove'){
    const host = normHost(body.host);
    const d = (await regJson(env, '/domain/get', { host })).domain;
    if(!d || d.code !== code) return json(404, { error: 'domain not found' });
    if(path === '/api/admin/domain/remove'){
      if(d.cf_id){ try{ await cfApi(env, 'DELETE', '/custom_hostnames/' + d.cf_id); }catch(e){} }
      await regCall(env, '/domain/remove', { host });
      await log('Domain removed', code, host);
      return json(200, { ok: true });
    }
    if(!d.cf_id) return json(200, { host, status: d.status, records: [] });
    let ch;
    try{ ch = await cfApi(env, 'GET', '/custom_hostnames/' + d.cf_id); }catch(e){ return json(502, { error: e.message }); }
    // Live only after ownership AND https are both verified
    const status = ch.status === 'active' && ch.ssl && ch.ssl.status === 'active' ? 'active' : 'pending';
    const records = domainInstructions(env, ch);
    await regCall(env, '/domain/put', { host, code, kind: 'custom', status, cf_id: d.cf_id, info: { records, cf: ch.status, ssl: ch.ssl && ch.ssl.status }, created: d.created });
    if(status !== d.status) await log('Domain status', code, `${host} → ${status}`);
    return json(200, { host, status, records, cf: ch.status, ssl: ch.ssl && ch.ssl.status });
  }
  return json(404, { error: 'not found' });
}

// Hotel's own domain / subdomain -> Hotel Code (cached briefly per isolate)
const hostCache = new Map();
async function hostHotel(env, host){
  if(!host || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.workers.dev') || host === env.APP_HOST) return '';
  if(env.BASE_DOMAIN && host === env.BASE_DOMAIN) return '';
  const hit = hostCache.get(host);
  if(hit && Date.now() - hit.at < 60000) return hit.code;
  const { code } = await regJson(env, '/domain/resolve', { host });
  hostCache.set(host, { code, at: Date.now() });
  return code;
}

// ---------- EXE updates: the newest installer is published with the cloud (/download/), the vendor can pause it ----------
async function updateManifest(env, request){
  let m = {};
  try{
    const r = await env.ASSETS.fetch(new Request(new URL('/download/latest.json', request.url)));
    if(r.ok) m = await r.json();
  }catch(e){}
  const c = (await regJson(env, '/conf/get', { k: 'update' }).catch(() => ({}))).v || {};
  return { version: m.version || '', sha256: m.sha256 || '', size: m.size || 0, url: m.version ? '/download/Setu-POS-Setup.exe' : '',
    notes: c.notes || m.notes || '', at: m.at || '', hold: !!c.hold };
}

// Incoming POS-partner webhook. Provider must agree the header format during onboarding.
// The outlet-to-hotel mapping is private, and provider status is NEVER accepted from a browser.
async function aggregatorWebhook(request,env,provider){
  if(request.method!=='POST')return json(405,{error:'POST only'});
  const secret=String(env['AGGREGATOR_WEBHOOK_SECRET_'+provider.toUpperCase()]||'');
  if(secret.length<32)return json(503,{error:'Partner onboarding not configured'});
  if(!sameText(request.headers.get('X-Setu-Integration-Key'),secret))return json(401,{error:'Invalid partner credentials'});
  if(+(request.headers.get('Content-Length')||0)>256000)return json(413,{error:'Order too large'});
  let raw='';
  try{raw=await request.text();}catch(e){return json(400,{error:'Invalid body'});}
  if(raw.length>256000)return json(413,{error:'Order too large'});
  let normalized;
  try{normalized=normalizeAggregatorOrder(provider,JSON.parse(raw));}
  catch(e){return json(400,{error:String(e.message||'Invalid partner order').slice(0,140)});}
  let code='';
  try{code=outletHotel(env,provider,normalized.outletId);}catch(e){return json(503,{error:'Outlet mapping unavailable'});}
  if(!code)return json(403,{error:'This outlet has not been mapped by Setu'});
  return hotelStub(env,code).fetch(new Request('https://hotel/internal/aggregator/order',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(normalized)
  }));
}

// Cloudflare serves files up to 25 MiB; a bigger installer is published in parts (scripts/fetch-exe.sh) and joined here
async function installerDownload(request, env, url){
  const whole = await env.ASSETS.fetch(new Request(new URL('/download/Setu-POS-Setup.exe', url)));
  if(whole.ok) return whole;
  let m = {};
  try{ const r = await env.ASSETS.fetch(new Request(new URL('/download/latest.json', url))); if(r.ok) m = await r.json(); }catch(e){}
  const n = +m.parts || 0;
  if(!n) return new Response('Not found', { status: 404 });
  const { readable, writable } = new TransformStream();
  (async () => {
    try{
      for(let i = 0; i < n; i++){
        const part = await env.ASSETS.fetch(new Request(new URL(`/download/Setu-POS-Setup.exe.part${String(i).padStart(2, '0')}`, url)));
        if(!part.ok) throw new Error('part ' + i);
        await part.body.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    }catch(e){ await writable.abort(e).catch(() => {}); }
  })();
  return new Response(readable, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(m.size || ''),
    'Content-Disposition': 'attachment; filename="Setu-POS-Setup.exe"', 'Cache-Control': 'no-cache' } });
}

export default {
  // Nightly Google Drive backups (wrangler.toml [triggers]); each run does one small batch
  async scheduled(event, env, ctx){
    ctx.waitUntil(driveBackupRun(env).catch(e => console.log('drive backup', e.message)));
  },
  async fetch(request, env){
        if(request.method === "OPTIONS"){
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Setu-Token, X-Setu-Hotel, X-Setu-Launch, X-Setu-Elev, X-Setu-Sync, X-Setu-Caps",
          "Access-Control-Max-Age": "86400"
        }
      });
    }
    const url = new URL(request.url), path = url.pathname;
    if(!path.startsWith('/api/')){
      if(path === '/' || path === '/index.html') return Response.redirect(url.origin + '/hotel_erp.html', 302);
      // Table QR: /q/<HOTEL>/<token> opens the guest menu page (the page reads the code and token from the address)
      if(/^\/q\/[a-zA-Z0-9_-]{3,20}\/[a-zA-Z0-9_-]{1,64}\/?$/i.test(path)) return env.ASSETS.fetch(new Request(new URL('/qr', url), request));
      const pm = /^\/m\/([A-Za-z0-9]{4,12})\/?$/.exec(path);
      if(pm) return hotelStub(env, pm[1].toUpperCase()).fetch(new Request(url.origin + '/api/relay/m/__page', { headers: { 'X-Setu-Hotel': pm[1].toUpperCase(), 'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') || '' } }));
      if(/^\/fb\/[A-Za-z0-9]{4,12}\/[A-Za-z0-9]{20,40}\/?$/.test(path)) return new Response(FEEDBACK_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' } });
      if(/^\/table\/[A-Za-z0-9]{4,12}\/?$/.test(path)) return new Response(TABLE_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      if(/^\/ci\/[A-Za-z0-9]{4,12}\/[A-Za-z0-9]{20,40}\/?$/.test(path)) return new Response(CHECKIN_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' } });
      if(/^\/book\/[A-Za-z0-9]{4,12}\/?$/.test(path)) return new Response(BOOK_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      if(/^\/r\/[A-Za-z0-9]{4,12}\/?$/.test(path)) return new Response(OWNER_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' } });
      if(/^\/o\/[A-Za-z0-9]{4,12}\/[A-Za-z0-9_-]{8,64}\/?$/.test(path)) return new Response(RELAY_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      if(path === '/download/Setu-POS-Setup.exe') return installerDownload(request, env, url);
      return env.ASSETS.fetch(request);
    }
    if(path === '/api/hotel/register' && request.method === 'POST') return hotelRegister(request, env);
    if(path === '/api/hotel/activate' && request.method === 'POST') return hotelActivate(request, env);
    if((path === '/api/hotel/login' || path === '/api/hotel/auth' || path === '/api/hotel/password') && request.method === 'POST') return hotelLogin(request, env);
    if(path === '/api/signup' && request.method === 'POST') return signup(request, env);
    if(path === '/api/app/find' && request.method === 'POST'){
      let b = {};
      try{ b = await request.json(); }catch(e){ return json(400, { error: 'bad request' }); }
      const r = await regCall(env, '/app/find', { phone: b.phone, ip: request.headers.get('CF-Connecting-IP') || 'unknown' });
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' } });
    }
    if(path === '/api/counter/link' && request.method === 'POST') return counterLink(request, env);
    if(path === '/api/razorpay/webhook' && request.method === 'POST') return webhook(request, env);
    if(path === '/api/integrations/zomato/order')return aggregatorWebhook(request,env,'zomato');
    if(path === '/api/integrations/swiggy/order')return aggregatorWebhook(request,env,'swiggy');
    if(path === '/api/update') return json(200, await updateManifest(env, request));
    if(path === '/api/drive/callback' && request.method === 'GET') return driveCallback(request, env);
    if(path.startsWith('/api/admin/')) return admin(request, env, path);
    // The hotel's own domain decides the hotel; a header from the browser cannot override it
    const byHost = await hostHotel(env, url.hostname);
    // A dish photo in an <img> cannot send headers: the hotel code comes in ?h=
    const code = byHost || String(request.headers.get('X-Setu-Hotel') || (path.startsWith('/api/media/') ? url.searchParams.get('h') : '') || '').toUpperCase();
    if(!code){
      if(path === '/api/ping' || path === '/api/info') return json(200, { setu: true, cloud: true, saas: true, local: false, ips: [], signup: true });
      return json(400, { error: 'hotel code required' });
    }
    if(!/^[A-Z0-9]{4,12}$/.test(code)) return json(404, { error: 'hotel not found' });
    const headers = new Headers(request.headers);
    headers.set('X-Setu-Hotel', code);
    if(byHost) headers.set('X-Setu-Host-Locked', '1'); else headers.delete('X-Setu-Host-Locked');
    return hotelStub(env, code).fetch(new Request(request, { headers }));
  }
};
