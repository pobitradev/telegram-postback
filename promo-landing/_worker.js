// Santa's Gift Rewards — Promo Landing (offers via AdBlue feed)
// Standalone incentivized offer landing. Cloudflare Pages advanced mode worker.
// Code lives in GitHub; Cloudflare deploys from there. Bindings: DB (D1)
// Offers come from the AdBlue offer feed (docs in owner dashboard):
// GET https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php
//   ?user_id=<AdBlue user id>&api_key=<Offers API key>&s1=<visitor id>&s2=
//   &ip=<visitor ip>&user_agent=<visitor ua>  -> 10 offers JSON
//   (offer.url, offer.anchor, offer.conversion, ...)
// User ID + Offers API key are entered by the owner in /admin, server-side only.
// Not configured = honest setup state, never fake offers.

const enc = new TextEncoder();

function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64(str) {
  str = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}
function randToken(n = 32) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64(a);
}
async function sha256hex(text) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pbkdf2(password, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations: 100000 }, key, 256);
  return b64(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a || "")), y = enc.encode(String(b || ""));
  if (x.length !== y.length || x.length === 0) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const cap = (v, n = 300) => String(v ?? "").slice(0, n);

async function initDb(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS completions (
      lead_id TEXT PRIMARY KEY, offer_id TEXT, offer_name TEXT, payout TEXT,
      country_code TEXT, s1 TEXT, s2 TEXT, click_id TEXT, status TEXT,
      created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS offer_cache (
      cache_key TEXT PRIMARY KEY, offers_json TEXT NOT NULL, fetched_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS clicks (
      id TEXT PRIMARY KEY, offer_name TEXT, link TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS rate (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS visitors (
      vid TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
  ]);
}
async function ensureColumns(db) {
  try { await db.prepare(`ALTER TABLE completions ADD COLUMN telegram_status TEXT`).run(); } catch (e) { /* already exists */ }
}
async function getSetting(db, k) {
  const row = await db.prepare(`SELECT v FROM settings WHERE k=?`).bind(k).first();
  return row ? row.v : null;
}
async function setSetting(db, k, v) {
  await db.prepare(`INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).bind(k, v).run();
}
async function rateLimit(db, key, limit) {
  const minute = Math.floor(Date.now() / 60000);
  const bucket = `${key}:${minute}`;
  const row = await db.prepare(`SELECT count FROM rate WHERE bucket=?`).bind(bucket).first();
  const count = (row ? row.count : 0) + 1;
  await db.prepare(`INSERT INTO rate(bucket,count) VALUES(?,?) ON CONFLICT(bucket) DO UPDATE SET count=excluded.count`)
    .bind(bucket, count).run();
  if (Math.random() < 0.02) {
    await db.prepare(`DELETE FROM rate WHERE bucket < ?`).bind(`${key}:${minute - 5}`).run().catch(() => {});
  }
  return count <= limit;
}

const SEC_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};
function html(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS, ...extra } });
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SEC_HEADERS } });
}

// ---------- AdBlue offer feed ----------
const ADBLUE_FEED_BASE = "https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php";
function maskKey(k) {
  k = String(k || "");
  if (!k) return "";
  return k.length > 8 ? `${k.slice(0, 4)}…••••••…${k.slice(-4)}` : "••••••••";
}
function pick(obj, names) {
  for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== "") return obj[n];
  return null;
}
function normalizeOffers(raw) {
  let list = null;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object") {
    for (const k of ["offers", "data", "results", "items", "campaigns", "list"]) {
      if (Array.isArray(raw[k])) { list = raw[k]; break; }
      if (raw[k] && Array.isArray(raw[k].offers)) { list = raw[k].offers; break; }
    }
    if (!list) {
      const vals = Object.values(raw).filter((v) => v && typeof v === "object");
      if (vals.length && vals.every((v) => pick(v, ["name", "title", "offer_name"]))) list = vals;
    }
  }
  if (!list) return [];
  const out = [];
  for (const o of list.slice(0, 200)) {
    if (!o || typeof o !== "object") continue;
    const name = cap(pick(o, ["anchor", "name", "title", "offer_name", "campaign_name"]), 200);
    const link = cap(pick(o, ["link", "url", "tracking_url", "trackingUrl", "click_url", "offer_url", "redirect_url"]), 1000);
    if (!name || !link || !/^https:\/\//i.test(link)) continue;
    const payoutRaw = pick(o, ["payout", "amount", "reward", "price", "payout_amount", "earnings", "value"]);
    const payout = Math.max(0, Math.min(10000, parseFloat(payoutRaw) || 0));
    const countriesRaw = pick(o, ["countries", "country", "geo", "geos", "country_code", "allowed_countries"]);
    const countries = Array.isArray(countriesRaw)
      ? countriesRaw.map((c) => cap(c, 3).toUpperCase())
      : String(countriesRaw || "").split(/[,\s|]+/).map((c) => c.toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
    out.push({
      id: cap(pick(o, ["id", "offer_id", "offerid", "campaign_id"]) ?? name, 80),
      name,
      link,
      payout,
      image: (() => { const i = cap(pick(o, ["image", "picture", "icon", "image_url", "icon_url", "thumbnail", "creative"]), 500); return /^https:\/\//i.test(i) ? i : ""; })(),
      desc: cap(pick(o, ["conversion", "description", "desc", "requirements", "requirement", "instructions", "details"]), 300),
      category: cap(pick(o, ["category", "type", "vertical"]) || "Offer", 40),
      device: cap(pick(o, ["device", "devices", "platform"]) || "", 60).toLowerCase(),
      countries,
    });
  }
  return out;
}

async function fetchOffers(db, { country = "", device = "desktop", ip = "", ua = "", vid = "" } = {}) {
  const userId = ((await getSetting(db, "adblue_user_id")) || "").trim();
  const apiKey = ((await getSetting(db, "api_key")) || "").trim();
  if (!userId || !apiKey) return { configured: false, offers: [], missing: [!userId && "User ID", !apiKey && "Offers API key"].filter(Boolean) };
  const cacheKey = `${country}:${device}`;
  const cached = await db.prepare(`SELECT offers_json, fetched_at FROM offer_cache WHERE cache_key=?`).bind(cacheKey).first();
  if (cached && Date.now() - cached.fetched_at < 5 * 60 * 1000) {
    return { configured: true, offers: JSON.parse(cached.offers_json), cached: true };
  }
  // Real AdBlue feed: geo-target by visitor ip, device-target by user_agent,
  // s1 = visitor tracking id (also rewritten at click time, see /go).
  const params = new URLSearchParams({
    user_id: userId, api_key: apiKey, s1: vid || "", s2: "",
    ip: ip || "", user_agent: ua || "",
  });
  const url = `${ADBLUE_FEED_BASE}?${params.toString()}`;
  let offers = [];
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, { headers: { "accept": "application/json", "user-agent": ua || "SantaGiftRewards/1.0" }, signal: ctrl.signal });
    clearTimeout(t);
    if (res.ok) {
      let text = await res.text();
      const jsonp = text.match(/^[\w$.]+\((.*)\)\s*;?\s*$/s); // just in case a callback wrapper comes back
      if (jsonp) text = jsonp[1];
      offers = normalizeOffers(JSON.parse(text));
    }
  } catch (e) { /* fall through to stale cache / empty */ }
  if (!offers.length && cached) {
    return { configured: true, offers: JSON.parse(cached.offers_json), cached: true, stale: true };
  }
  const finalOffers = offers.slice(0, 10);
  await db.prepare(`INSERT INTO offer_cache(cache_key,offers_json,fetched_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET offers_json=excluded.offers_json, fetched_at=excluded.fetched_at`)
    .bind(cacheKey, JSON.stringify(finalOffers), Date.now()).run();
  return { configured: true, offers: finalOffers };
}

// ---------- Sessions / visitor ----------
async function makeSession(db) {
  const token = randToken(32);
  await setSetting(db, "session", JSON.stringify({ hash: await sha256hex(token), exp: Date.now() + 7 * 24 * 3600 * 1000 }));
  return `session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 3600}`;
}
async function isAuthed(request, db) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return false;
  const raw = await getSetting(db, "session");
  if (!raw) return false;
  try {
    const s = JSON.parse(raw);
    return s.exp > Date.now() && timingSafeEqual(await sha256hex(m[1]), s.hash);
  } catch { return false; }
}
function visitorId(request) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)vid=([A-Za-z0-9_-]{16,64})/);
  return m ? m[1] : null;
}
function deviceOf(request) {
  const ua = request.headers.get("user-agent") || "";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/android/i.test(ua)) return "android";
  if (/mobile/i.test(ua)) return "mobile";
  return "desktop";
}

// ---------- Pages ----------
const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(900px 500px at 50% -120px,#5c1216 0%,#071a12 58%),radial-gradient(2px 2px at 20px 30px,rgba(255,255,255,.7) 50%,transparent 51%),radial-gradient(2px 2px at 130px 90px,rgba(255,255,255,.55) 50%,transparent 51%),radial-gradient(1.5px 1.5px at 70px 160px,rgba(255,255,255,.6) 50%,transparent 51%);background-size:auto,180px 220px,240px 280px,150px 190px;color:#eef2fb;min-height:100vh}
.wrap{max-width:760px;margin:0 auto;padding:0 16px 50px;position:relative;z-index:1;min-height:100dvh;display:flex;flex-direction:column}
body::before{content:"";position:fixed;inset:-220px 0 0;pointer-events:none;z-index:0;opacity:.85;background-image:radial-gradient(3px 3px at 24px 40px,rgba(255,255,255,.95) 50%,transparent 52%),radial-gradient(2px 2px at 110px 120px,rgba(255,255,255,.8) 50%,transparent 52%),radial-gradient(4px 4px at 190px 70px,rgba(255,255,255,.65) 50%,transparent 52%),radial-gradient(2px 2px at 60px 190px,rgba(255,255,255,.9) 50%,transparent 52%);background-size:220px 220px,170px 260px,300px 340px,140px 200px;animation:snowfall 16s linear infinite}
@keyframes snowfall{from{background-position:0 -220px,0 -260px,0 -340px,0 -200px}to{background-position:36px 220px,-28px 260px,48px 340px,-20px 200px}}
@media(prefers-reduced-motion:reduce){body::before{animation:none}}
header{display:flex;align-items:center;gap:12px;padding:16px 4px;border-bottom:2px solid #b8860b;margin:0 -16px;padding-left:20px;padding-right:20px;background:linear-gradient(180deg,rgba(255,255,255,.16),rgba(255,255,255,0) 55%),rgba(7,26,18,.92);box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 10px 30px rgba(0,0,0,.35)}
.logo{width:44px;height:44px;border-radius:13px;background:linear-gradient(180deg,rgba(255,255,255,.55),rgba(255,255,255,0) 48%),linear-gradient(135deg,#e63946,#9d0208);border:2px solid #f2c14e;display:flex;align-items:center;justify-content:center;font-size:24px;box-shadow:0 6px 22px rgba(214,40,40,.5)}
.brand{font-size:21px;font-weight:800;letter-spacing:.01em}.brand span{color:#f2c14e}
.steps{display:flex;align-items:flex-start;justify-content:center;gap:0;margin:30px auto 24px;max-width:560px}
.stepitem{display:flex;flex-direction:column;align-items:center;gap:8px;width:110px;text-align:center}
.stepnum{width:38px;height:38px;border-radius:50%;background:#173d2a;color:#9fc5ae;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:16px}
.stepitem.active .stepnum{background:linear-gradient(135deg,#d62828,#9d0208);color:#fff8e6;border:2px solid #f2c14e;box-shadow:0 6px 20px rgba(214,40,40,.55)}
.stepitem.stepdone .stepnum{background:#14532d;color:#4ade80}
.steplabel{font-size:13px;color:#8fb59e;font-weight:600}
.stepitem.active .steplabel{color:#fff}
.stepline{flex:1;height:2px;background:#2c5c40;margin-top:19px;border-radius:2px;min-width:24px}
.maincard{background:linear-gradient(180deg,rgba(255,255,255,.16),rgba(255,255,255,0) 42%),linear-gradient(180deg,#143325,#0a1f16);border:1px solid #2c5c40;border-top:5px solid rgba(255,255,255,.9);border-radius:26px;padding:30px 24px;box-shadow:inset 0 2px 0 rgba(255,255,255,.5),inset 0 14px 22px -14px rgba(255,255,255,.55),0 24px 60px rgba(0,0,0,.5)}
.pill{display:inline-flex;align-items:center;gap:8px;background:linear-gradient(180deg,rgba(255,255,255,.35),rgba(255,255,255,0) 55%),rgba(242,193,78,.18);color:#ffd97a;border:1px solid rgba(242,193,78,.6);box-shadow:inset 0 1px 0 rgba(255,255,255,.6);border-radius:999px;padding:7px 16px;font-size:14px;font-weight:700}
.pill i{width:8px;height:8px;border-radius:50%;background:#d62828;box-shadow:0 0 8px #d62828;display:inline-block}
.center{text-align:center}
.gifticon{width:96px;height:96px;margin:22px auto 6px;border-radius:24px;background:linear-gradient(180deg,rgba(255,255,255,.4),rgba(255,255,255,0) 50%),radial-gradient(circle at 35% 30%,#247a4a,#0e2a1c);border:2px solid #f2c14e;box-shadow:inset 0 2px 0 rgba(255,255,255,.65),0 14px 34px rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;font-size:52px}
h1{font-size:clamp(28px,6vw,38px);font-weight:900;line-height:1.15;margin:14px 0 10px}
.sub{color:#b7cbbd;font-size:16px;line-height:1.55;max-width:480px;margin:0 auto}
label{display:block;font-size:12px;font-weight:800;letter-spacing:.12em;color:#9fc5ae;margin:26px 0 8px;text-align:left}
input,select{width:100%;background:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,0) 55%),#071a12;border:1.5px solid #d62828;border-radius:16px;color:#fff;padding:16px 18px;font-size:17px;outline:none;box-shadow:inset 0 2px 0 rgba(255,255,255,.35),inset 0 -10px 18px rgba(0,0,0,.35)}
input::placeholder{color:#6f8f7c}
select{border-color:#2c5c40}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;background:linear-gradient(180deg,rgba(255,255,255,.55),rgba(255,255,255,0) 50%),linear-gradient(135deg,#f04b57,#b91c1c);color:#fff8e6;border:1px solid rgba(255,255,255,.45);border-radius:16px;padding:16px 28px;font-weight:800;font-size:17px;cursor:pointer;text-decoration:none;box-shadow:inset 0 2px 0 rgba(255,255,255,.75),inset 0 -12px 20px rgba(0,0,0,.28),0 12px 30px rgba(185,28,28,.5)}
.btn:hover{filter:brightness(1.1)}
.btn.full{width:100%;margin-top:18px}
.continue{display:block;text-align:center;color:#f2c14e;font-weight:700;font-size:16px;margin-top:22px;text-decoration:none}
.trust{display:flex;justify-content:center;gap:34px;flex-wrap:wrap;margin:24px 0 4px;color:#c9d8cc;font-size:15px}
.trust b{color:#f2c14e}
.features{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:22px}
.feature{background:linear-gradient(180deg,rgba(255,255,255,.15),rgba(255,255,255,0) 55%),#0d2418;border:1px solid #2c5c40;box-shadow:inset 0 1px 0 rgba(255,255,255,.4);border-radius:18px;padding:18px 12px;text-align:center}
.feature b{display:block;font-size:16px;margin-bottom:5px}
.feature span{color:#8fb59e;font-size:13px}
@media(max-width:560px){.features{grid-template-columns:1fr 1fr 1fr;gap:8px}.feature b{font-size:14px}.feature span{font-size:11px}.maincard{padding:24px 18px}}
.welcome-row{display:flex;gap:18px;align-items:flex-start}
.welcome-icon{width:92px;height:92px;flex:0 0 92px;border-radius:22px;background:radial-gradient(circle at 35% 30%,#14532d,#0e2a1c);border:2px solid #b8860b;display:flex;align-items:center;justify-content:center;font-size:48px}
@media(max-width:560px){.welcome-icon{width:70px;height:70px;flex-basis:70px;font-size:36px}}
.progressbox{background:#071a12;border:1px solid #2c5c40;border-radius:18px;padding:18px;margin-top:24px}
.progresshead{display:flex;justify-content:space-between;font-size:16px;color:#c9d8cc}
.progresshead b{color:#f2c14e}
.bar{height:10px;background:#234d35;border-radius:99px;margin:14px 0 12px;overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(180deg,rgba(255,255,255,.65),rgba(255,255,255,0) 55%),linear-gradient(90deg,#d62828,#f2c14e);border-radius:99px;transition:width .6s}
.bar i.full{background:linear-gradient(90deg,#22c55e,#4ade80)}
.progressnote{color:#8fb59e;font-size:14px}
.howto{margin-top:22px;display:flex;flex-direction:column;gap:16px}
.howto div{display:flex;gap:14px;align-items:center;font-size:16px;color:#e6efe8}
.howto b{width:34px;height:34px;flex:0 0 34px;border-radius:10px;background:rgba(242,193,78,.16);color:#f2c14e;display:flex;align-items:center;justify-content:center}
.offer{background:linear-gradient(180deg,rgba(255,255,255,.15),rgba(255,255,255,0) 42%),linear-gradient(180deg,#143325,#0a1f16);border:1px solid #2c5c40;border-top:4px solid rgba(255,255,255,.85);border-radius:24px;padding:22px;margin-top:18px;box-shadow:inset 0 2px 0 rgba(255,255,255,.5),0 18px 44px rgba(0,0,0,.45)}
.offer-top{display:flex;gap:18px}
.offer img,.offer .oicon{width:92px;height:92px;flex:0 0 92px;border-radius:20px;object-fit:cover;background:#173d2a;display:flex;align-items:center;justify-content:center;font-size:40px;font-weight:900;color:#f2c14e}
@media(max-width:560px){.offer img,.offer .oicon{width:72px;height:72px;flex-basis:72px}}
.offer .name{font-size:21px;font-weight:800;line-height:1.3}
.offer .desc{color:#b7cbbd;font-size:15px;line-height:1.5;margin-top:7px}
.offer .reward{color:#f2c14e;font-weight:900;font-size:17px;margin-top:9px}
.offer-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;border-top:1px solid #2c5c40;margin-top:18px;padding-top:16px;flex-wrap:wrap}
.avail{color:#c9d8cc;font-size:15px;display:flex;align-items:center;gap:9px}
.avail i{width:10px;height:10px;border-radius:50%;background:#22c55e;display:inline-block;box-shadow:0 0 10px #22c55e}
 .empty{background:#0d2418;border:1px dashed #8a6d2f;border-radius:22px;padding:36px 22px;text-align:center;color:#b7cbbd;line-height:1.65;margin-top:18px}
.done{background:#0c2417;border:1px solid #166534;border-radius:18px;padding:18px;margin-top:18px;font-size:16px;line-height:1.55}
.done b{color:#4ade80}
footer{color:#7d9a87;font-size:12px;line-height:1.65;text-align:center;padding:30px 10px 0}
.panel{background:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,0) 45%),#0d2418;border:1px solid #2c5c40;border-top:4px solid rgba(255,255,255,.85);border-radius:22px;box-shadow:inset 0 2px 0 rgba(255,255,255,.45),0 20px 50px rgba(0,0,0,.45);padding:24px;max-width:560px;width:100%;margin:auto}
@media(max-width:560px){.panel{padding:20px 18px;margin:auto;border-radius:20px}.panel h1{font-size:21px;line-height:1.25}.wrap{padding:0 14px 28px}header{margin:0 -14px;padding-left:18px;padding-right:18px}.steps{margin:22px auto 18px}.stepitem{width:auto;flex:0 1 96px}.steplabel{font-size:12px}.stepline{min-width:14px}.offer{padding:18px}.offer-top{gap:14px}.offer .name{font-size:18px;overflow-wrap:anywhere}.welcome-row{gap:14px}}
html,body{overflow-x:hidden;max-width:100%}
img{max-width:100%}
.panel h1{font-size:23px}.panel p{color:#b7cbbd;font-size:14px;line-height:1.55;margin-bottom:12px}
.panel label{letter-spacing:0;text-transform:none;font-size:13px;color:#d8e6dc;margin:14px 0 6px}
.panel input{border-color:#2c5c40;padding:12px;font-size:15px;border-radius:12px}
.panel .btn{padding:12px 20px;font-size:15px;border-radius:12px}
.hint{font-size:12px;color:#7d9a87;margin-top:5px;line-height:1.5}
.msg{background:#123524;border:1px solid #2f7d4f;border-radius:12px;padding:12px;font-size:14px;margin-bottom:14px;word-break:break-all}
.err{background:#2a1215;border-color:#991b1b}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{padding:8px 6px;border-bottom:1px solid #2c5c40;text-align:left;word-break:break-word}
h2{font-size:20px;margin:26px 0 6px}
`;

function layout(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="Complete activities and earn rewards with Santa's Gift Rewards.">
<style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

const BRAND = "Santa's Gift Rewards";
function stepsBar(active) {
  const items = [[1, "Enter Name"], [2, "Select Activity"], [3, "Get Reward"]];
  return `<div class="steps">${items.map(([n, label], i) =>
    `${i ? `<div class="stepline"></div>` : ""}<div class="stepitem ${n === active ? "active" : n < active ? "stepdone" : ""}">
      <div class="stepnum">${n < active ? "✓" : n}</div><div class="steplabel">${label}</div></div>`).join("")}</div>`;
}
function brandHeader() {
  return `<header><div class="logo">🎅</div><div class="brand">Santa's Gift <span>Rewards</span></div></header>`;
}
async function getVisitor(db, vid) {
  if (!vid) return null;
  return db.prepare(`SELECT vid,name,email FROM visitors WHERE vid=?`).bind(vid).first();
}
async function visitorProgress(db, vid) {
  const rows = await db.prepare(`SELECT offer_name,payout,created_at FROM completions WHERE s1=? ORDER BY created_at DESC LIMIT 20`).bind(vid).all();
  const list = rows.results || [];
  const share = Math.max(1, Math.min(100, parseFloat(await getSetting(db, "reward_share")) || 50));
  const reward = list.reduce((sum, r) => sum + (parseFloat(r.payout) || 0) * share / 100, 0);
  return { count: list.length, done: list.length >= 1, reward, list, share };
}

async function landingPage(request, env, errMsg = "") {
  const db = env.DB;
  let vid = visitorId(request);
  const setCookies = [];
  if (!vid) {
    vid = randToken(18);
    setCookies.push(`vid=${vid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`);
  }
  const visitor = await getVisitor(db, vid);
  const body = `
  ${brandHeader()}
  ${stepsBar(1)}
  <section class="maincard center">
    <span class="pill"><i></i> 🎄 Merry Christmas — Instant Access</span>
    <div class="gifticon">🎁</div>
    <h1>Claim Your Reward</h1>
    <p class="sub">Enter your name below to unlock exclusive partner activities tailored for your region.</p>
    ${errMsg ? `<div class="msg err" style="margin-top:18px;text-align:left">${esc(errMsg)}</div>` : ""}
    <form method="post" action="/start">
      <label for="name">YOUR NAME OR E-MAIL</label>
      <input id="name" name="name" required minlength="2" maxlength="80" autocomplete="name"
        placeholder="e.g. Alex or alex@mail.com" value="${esc(visitor ? (visitor.email || visitor.name) : "")}">
      <button class="btn full" type="submit">Claim Now <span>→</span></button>
    </form>
    ${visitor ? `<a class="continue" href="/offers">Continue as ${esc(visitor.name)} &nbsp;›</a>` : ""}
  </section>
  <div class="trust"><span><b>🛡</b> Verified Partners</span><span><b>⚡</b> Instant Verification</span></div>
  <section class="maincard" style="margin-top:22px">
    <div class="gifticon" style="margin-top:0">🎄</div>
    <div class="center"><h1 style="font-size:26px">Gift Cards &amp; Prizes</h1>
    <p class="sub">Ready to unlock after verification</p></div>
    <div class="features">
      <div class="feature"><b>Gift Cards</b><span>Curated Perks</span></div>
      <div class="feature"><b>Simple Steps</b><span>Easy Activities</span></div>
      <div class="feature"><b>Fast Verify</b><span>Live Tracking</span></div>
    </div>
  </section>
  <footer>Rewards are credited only after the advertiser confirms a valid completion. Availability depends on your country and device. One reward per completed offer per user. Fraudulent or duplicate completions are not rewarded.<br>© ${new Date().getFullYear()} ${BRAND}. All rights reserved.</footer>`;
  const headers = {};
  if (setCookies.length) headers["set-cookie"] = setCookies.join(", ");
  return html(layout(`${BRAND} — Claim Your Reward`, body), errMsg ? 400 : 200, headers);
}

async function startVisitor(request, env) {
  const db = env.DB;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await rateLimit(db, `start:${ip}`, 30))) return landingPage(request, env, "Too many attempts. Please try again in a minute.");
  const form = await request.formData();
  const raw = cap(form.get("name"), 80).trim();
  if (raw.length < 2) return landingPage(request, env, "Please enter your name or e-mail.");
  let name = raw, email = "";
  if (raw.includes("@")) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return landingPage(request, env, "That e-mail does not look right. Check it and try again.");
    email = raw.toLowerCase();
    name = raw.split("@")[0];
  }
  let vid = visitorId(request);
  const headers = { location: "/offers" };
  if (!vid) {
    vid = randToken(18);
    headers["set-cookie"] = `vid=${vid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`;
  }
  const now = Date.now();
  await db.prepare(`INSERT INTO visitors(vid,name,email,created_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(vid) DO UPDATE SET name=excluded.name, email=excluded.email, updated_at=excluded.updated_at`)
    .bind(vid, cap(name, 60), email, now, now).run();
  return new Response(null, { status: 303, headers: { ...SEC_HEADERS, ...headers } });
}

async function offersPage(request, env) {
  const db = env.DB;
  const vid = visitorId(request);
  const visitor = await getVisitor(db, vid);
  if (!visitor) return new Response(null, { status: 303, headers: { location: "/", ...SEC_HEADERS } });
  const country = cap(request.cf?.country || request.headers.get("cf-ipcountry") || "", 2).toUpperCase();
  const device = deviceOf(request);
  const ip = request.headers.get("cf-connecting-ip") || "";
  const { configured, offers } = await fetchOffers(db, { country, device, ip, ua: request.headers.get("user-agent") || "", vid });
  const prog = await visitorProgress(db, vid);

  const cards = [];
  for (const o of offers) {
    const clickId = (await sha256hex(o.link + "|" + o.id)).slice(0, 24);
    await db.prepare(`INSERT INTO clicks(id,offer_name,link,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET link=excluded.link, offer_name=excluded.offer_name`)
      .bind(clickId, o.name, o.link, Date.now()).run();
    const reward = (o.payout * prog.share / 100).toFixed(2);
    cards.push(`<article class="offer">
      <div class="offer-top">
        ${o.image ? `<img src="${esc(o.image)}" alt="" loading="lazy">` : `<div class="oicon">${esc(o.name.slice(0, 1).toUpperCase())}</div>`}
        <div>
          <div class="name">${esc(o.name)}</div>
          ${o.desc ? `<div class="desc">${esc(o.desc)}</div>` : ""}
          <div class="reward">Reward: $${reward}</div>
        </div>
      </div>
      <div class="offer-foot">
        <span class="avail"><i></i> Available Now</span>
        <a class="btn" href="/go/${clickId}" rel="nofollow noopener">Start Now <span>→</span></a>
      </div>
    </article>`);
  }

  const doneRows = prog.list.map((r) =>
    `<div class="done">✅ <b>${esc(r.offer_name || "Offer")}</b> completed — reward credited: <b>$${((parseFloat(r.payout) || 0) * prog.share / 100).toFixed(2)}</b></div>`).join("");

  const body = `
  ${brandHeader()}
  ${stepsBar(prog.done ? 3 : 2)}
  <section class="maincard">
    <div class="welcome-row">
      <div class="welcome-icon">🎁</div>
      <div>
        <span class="pill"><i></i> Welcome, ${esc(visitor.name)}</span>
        <h1>${prog.done ? "Your Reward Is Ready" : "Choose an Activity to Continue"}</h1>
        <p class="sub" style="margin:0">${prog.done
          ? `You completed an activity and earned $${prog.reward.toFixed(2)}. Complete more activities to earn even more.`
          : "Select any available activity below and follow the simple steps to verify."}</p>
      </div>
    </div>
    <div class="progressbox">
      <div class="progresshead"><span>Verification Status</span><b id="prog-count">${prog.done ? 1 : 0} / 1</b></div>
      <div class="bar"><i id="prog-bar" class="${prog.done ? "full" : ""}" style="width:${prog.done ? 100 : 0}%"></i></div>
      <div class="progressnote" id="prog-note">${prog.done
        ? `✅ Completed — $${prog.reward.toFixed(2)} reward credited to you.`
        : "Checking automatically once you finish an activity…"}</div>
    </div>
    <div class="howto">
      <div><b>1</b> Pick any partner activity below</div>
      <div><b>2</b> Follow the simple on-screen steps</div>
      <div><b>3</b> Your reward is credited automatically</div>
    </div>
  </section>
  ${doneRows}
  ${!configured
    ? `<div class="empty"><b>Activities are being set up.</b><br>Please check back soon — new activities for your country will appear here.</div>`
    : cards.length
      ? cards.join("")
      : `<div class="empty"><b>No activities available right now</b> for your country and device.<br>Please check back later — activities update through the day.</div>`}
  <footer>Rewards are credited only after the advertiser confirms a valid completion. Availability depends on your country and device. One reward per completed offer per user.<br>© ${new Date().getFullYear()} ${BRAND}. All rights reserved.</footer>
  <script>
  (function(){var done=${prog.done ? "true" : "false"};if(done)return;
    function check(){fetch('/api/progress').then(function(r){return r.json()}).then(function(d){
      if(d&&d.done){document.getElementById('prog-count').textContent='1 / 1';
        var b=document.getElementById('prog-bar');b.style.width='100%';b.className='full';
        document.getElementById('prog-note').textContent='✅ Completed — $'+Number(d.reward).toFixed(2)+' reward credited to you.';
        setTimeout(function(){location.reload()},1200);}
    }).catch(function(){});}
    setInterval(check,15000);})();
  </script>`;
  return html(layout(`${BRAND} — Choose an Activity`, body));
}

async function progressApi(request, env) {
  const vid = visitorId(request);
  if (!vid) return json({ done: false, count: 0, reward: 0 });
  const prog = await visitorProgress(env.DB, vid);
  return json({ done: prog.done, count: prog.count, reward: Number(prog.reward.toFixed(2)) });
}

async function goRedirect(request, env, clickId) {
  const db = env.DB;
  const row = await db.prepare(`SELECT link FROM clicks WHERE id=?`).bind(cap(clickId, 64)).first();
  if (!row || !/^https:\/\//i.test(row.link)) return html(layout("Not found", `<div class="empty">This offer is no longer available. <a href="/" style="color:#38bdf8">See current offers</a></div>`), 404);
  let vid = visitorId(request);
  const headers = { location: "" };
  if (!vid) {
    vid = randToken(18);
    headers["set-cookie"] = `vid=${vid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`;
  }
  let link = row.link;
  if (link.includes("SUBID1HERE")) link = link.replaceAll("SUBID1HERE", encodeURIComponent(vid));
  try { const u = new URL(link); u.searchParams.set("s1", vid); link = u.toString(); }
  catch { link += (link.includes("?") ? "&" : "?") + "s1=" + encodeURIComponent(vid); }
  headers.location = link;
  return new Response(null, { status: 302, headers: { ...SEC_HEADERS, ...headers } });
}

// ---------- Telegram (same lead also goes to Telegram: one postback URL) ----------
function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
async function sendTelegram(botToken, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error("telegram " + res.status);
}
function leadMessage(l) {
  const lines = ["🎉 <b>New AdBlue lead!</b>"];
  if (l.offer_name) lines.push(`🎁 <b>Offer:</b> ${escHtml(l.offer_name)}`);
  if (l.payout) lines.push(`💰 <b>Payout:</b> $${escHtml(l.payout)}`);
  if (l.country_code) lines.push(`🌍 <b>Country:</b> ${escHtml(l.country_code)}`);
  if (l.s1) lines.push(`👤 <b>Visitor (s1):</b> ${escHtml(l.s1)}`);
  lines.push(`🧾 <b>Lead ID:</b> ${escHtml(l.lead_id)}`);
  return lines.join("\n");
}

// ---------- Postback (AdBlue variables) ----------
async function postback(request, env) {
  const db = env.DB;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await rateLimit(db, `pb:${ip}`, 120))) return json({ ok: false, error: "rate_limited" }, 429);
  const url = new URL(request.url);
  const secret = await getSetting(db, "postback_secret");
  if (!secret || !timingSafeEqual(url.searchParams.get("secret") || "", secret)) {
    return json({ ok: false, error: "bad_secret" }, 403);
  }
  const leadId = cap(url.searchParams.get("lead_id"), 64);
  if (!leadId) return json({ ok: false, error: "lead_id_required" }, 400);
  const existing = await db.prepare(`SELECT lead_id FROM completions WHERE lead_id=?`).bind(leadId).first();
  if (existing) return json({ ok: true, duplicate: true });
  const lead = {
    lead_id: leadId,
    offer_id: cap(url.searchParams.get("offer_id"), 80),
    offer_name: cap(url.searchParams.get("offer_name"), 200),
    payout: cap(url.searchParams.get("payout"), 32),
    country_code: cap(url.searchParams.get("country_code"), 8),
    s1: cap(url.searchParams.get("s1"), 128),
    s2: cap(url.searchParams.get("s2"), 128),
    click_id: cap(url.searchParams.get("click_id"), 80),
    status: cap(url.searchParams.get("status"), 16),
  };
  await db.prepare(`INSERT INTO completions(lead_id,offer_id,offer_name,payout,country_code,s1,s2,click_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .bind(lead.lead_id, lead.offer_id, lead.offer_name, lead.payout, lead.country_code,
      lead.s1, lead.s2, lead.click_id, lead.status, Date.now()).run();
  // Same lead to Telegram (bot token + chat ID in this admin) — one AdBlue
  // postback URL drives both the promo progress and the Telegram alert.
  let tgStatus = "not configured";
  const botToken = await getSetting(db, "bot_token");
  const chatId = await getSetting(db, "chat_id");
  if (botToken && chatId) {
    try { await sendTelegram(botToken, chatId, leadMessage(lead)); tgStatus = "sent"; }
    catch (e) { tgStatus = "failed"; }
  }
  await db.prepare(`UPDATE completions SET telegram_status=? WHERE lead_id=?`).bind(tgStatus, leadId).run().catch(() => {});
  return json({ ok: true, telegram: tgStatus });
}

// ---------- Admin ----------
async function adminPage(request, env, msg = "", isErr = false) {
  const db = env.DB;
  const setupDone = !!(await getSetting(db, "password_hash"));
  if (!setupDone) {
    return html(layout("Santa's Gift Rewards — Setup", `<div class="panel">
      <h1>Santa's Gift Rewards setup</h1><p>Create your admin password. You will use it to open the admin panel.</p>
      ${msg ? `<div class="msg ${isErr ? "err" : ""}">${esc(msg)}</div>` : ""}
      <form method="post" action="/admin/setup">
        <label>Admin password (at least 8 characters)</label>
        <input type="password" name="password" required minlength="8" autocomplete="new-password">
        <label>Repeat password</label>
        <input type="password" name="password2" required minlength="8" autocomplete="new-password">
        <p style="margin-top:18px"><button class="btn" type="submit">Create password</button></p>
      </form></div>`));
  }
  if (!(await isAuthed(request, db))) {
    return html(layout("Santa's Gift Rewards — Admin login", `<div class="panel">
      <h1>Admin login</h1><p>Enter your admin password.</p>
      ${msg ? `<div class="msg ${isErr ? "err" : ""}">${esc(msg)}</div>` : ""}
      <form method="post" action="/admin/login">
        <label>Password</label>
        <input type="password" name="password" required autocomplete="current-password">
        <p style="margin-top:18px"><button class="btn" type="submit">Log in</button></p>
      </form></div>`));
  }
  const adblueUserId = (await getSetting(db, "adblue_user_id")) || "";
  const savedKey = (await getSetting(db, "api_key")) || "";
  const hasKey = !!savedKey;
  const feedPreview = adblueUserId
    ? `${ADBLUE_FEED_BASE}?user_id=${encodeURIComponent(adblueUserId)}&api_key=${hasKey ? "••••••••" : "(not set)"}&s1=(visitor id)&s2=&ip=(visitor ip)&user_agent=(visitor device)`
    : "";
  const share = (await getSetting(db, "reward_share")) || "50";
  const savedBotToken = (await getSetting(db, "bot_token")) || "";
  const savedChatId = (await getSetting(db, "chat_id")) || "";
  let secret = await getSetting(db, "postback_secret");
  if (!secret) { secret = randToken(24); await setSetting(db, "postback_secret", secret); }
  const origin = new URL(request.url).origin;
  const pbLink = `${origin}/postback?secret=${secret}&lead_id={lead_id}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&country_code={country_code}&s1={s1}&s2={s2}&click_id={click_id}&status={status}&unix={unix}`;
  const recent = await db.prepare(`SELECT lead_id,offer_name,payout,country_code,created_at FROM completions ORDER BY created_at DESC LIMIT 15`).all();
  const rows = (recent.results || []).map((r) =>
    `<tr><td>${esc(r.offer_name || "-")}</td><td>$${esc(r.payout || "0")}</td><td>${esc(r.country_code || "-")}</td><td>${new Date(r.created_at).toISOString().slice(0, 16).replace("T", " ")}</td></tr>`).join("");
  return html(layout("Santa's Gift Rewards — Admin", `<div class="panel" style="max-width:720px">
    <h1>Santa's Gift Rewards admin</h1><p>Connect your AdBlue offer feed, set the reward share, and copy the postback link into your AdBlue dashboard (API → Postback).</p>
    ${msg ? `<div class="msg ${isErr ? "err" : ""}">${esc(msg)}</div>` : ""}
    <form method="post" action="/admin/save">
      <label>AdBlue User ID ${adblueUserId ? `<span style="color:#4ade80">saved ✓ ${esc(adblueUserId)}</span>` : `<span style="color:#f2c14e">not set</span>`}</label>
      <input type="text" name="adblue_user_id" inputmode="numeric" value="${esc(adblueUserId)}" placeholder="e.g. 123456">
      <div class="hint">From your AdBlue dashboard API section (the user_id in the offer feed example).</div>
      <label>AdBlue Offers API key ${hasKey ? `<span style="color:#4ade80">saved ✓ ${esc(maskKey(savedKey))}</span>` : `<span style="color:#f2c14e">not set</span>`}</label>
      <input type="password" name="api_key" autocomplete="off" placeholder="${hasKey ? "•••••••• (leave empty to keep)" : "Paste the Offers API key"}">
      <div class="hint">The purple “Offers” key from AdBlue dashboard → API. Stored server-side only, never sent to visitors' browsers. Leave empty to keep the saved key.</div>
      ${feedPreview ? `<label>Offer feed URL (built automatically)</label><div class="msg">${esc(feedPreview)}</div>
      <div class="hint">The server calls this for every visitor with their own IP, device and tracking ID (s1), so offers match their country and device.</div>` : ""}
      <label>Telegram bot token ${savedBotToken ? `<span style="color:#4ade80">saved ✓ ${esc(maskKey(savedBotToken))}</span>` : `<span style="color:#f2c14e">not set</span>`}</label>
      <input type="password" name="bot_token" autocomplete="off" placeholder="${savedBotToken ? "•••••••• (leave empty to keep)" : "Paste bot token from BotFather"}">
      <label>Telegram chat ID / channel ID ${savedChatId ? `<span style="color:#4ade80">saved ✓ ${esc(savedChatId)}</span>` : `<span style="color:#f2c14e">not set</span>`}</label>
      <input type="text" name="chat_id" value="${esc(savedChatId)}" placeholder="-1001234567890 or @channelname" autocomplete="off">
      <div class="hint">One postback link does both jobs: put the postback link below in AdBlue, and every lead will complete the visitor's progress here <b>and</b> arrive on Telegram. No second postback box needed.</div>
      <label>Reward share for users (%)</label>
      <input type="number" name="reward_share" value="${esc(share)}" min="1" max="100" step="1">
      <div class="hint">Example: offer payout $1.00 and share 50% → the user sees a $0.50 reward.</div>
      <p style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn" type="submit">Save settings</button>
        <button class="btn" type="submit" formaction="/admin/test-feed" style="background:#1c2a47">Test feed</button>
      </p>
    </form>
    <label>Postback link for AdBlue (API → Postback)</label>
    <div class="msg">${esc(pbLink)}</div>
    <form method="post" action="/admin/regen-secret" style="display:inline"><button class="btn" type="submit" style="background:#1c2a47">Regenerate postback secret</button></form>
    <form method="post" action="/admin/test-postback" style="display:inline;margin-left:8px"><button class="btn" type="submit">Send test postback</button></form>
    <form method="post" action="/admin/test-telegram" style="display:inline;margin-left:8px"><button class="btn" type="submit" style="background:#1c2a47">Send Telegram test</button></form>
    <div class="hint">Fires a test conversion through the same postback system (secret check + duplicate check + record). It appears below as “TEST Offer” and does not affect real users.</div>
    <h2>Recent completions</h2>
    ${rows ? `<table><tr><th>Offer</th><th>Payout</th><th>Country</th><th>Time (UTC)</th></tr>${rows}</table>` : `<p>No completions yet.</p>`}
    <form method="post" action="/admin/logout" style="margin-top:20px"><button class="btn" type="submit" style="background:#1c2a47">Log out</button></form>
  </div>`));
}

export default {
  async fetch(request, env) {
    const db = env.DB;
    await initDb(db);
    await ensureColumns(db);
    const url = new URL(request.url);
    const path = url.pathname;
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    if (path === "/health") return json({ ok: true, service: "santas-gift-rewards" });
    if (path === "/") return landingPage(request, env);
    if (path === "/offers") return offersPage(request, env);
    if (path === "/api/progress") return progressApi(request, env);
    if (request.method === "POST" && path === "/start") return startVisitor(request, env);
    if (path.startsWith("/go/")) return goRedirect(request, env, path.slice(4));
    if (path === "/postback") return postback(request, env);
    if (path === "/admin") return adminPage(request, env);

    if (request.method === "POST" && path === "/admin/setup") {
      if (await getSetting(db, "password_hash")) return adminPage(request, env, "Password is already set. Log in instead.", true);
      const form = await request.formData();
      const pw = String(form.get("password") || ""), pw2 = String(form.get("password2") || "");
      if (pw.length < 8) return adminPage(request, env, "Password must be at least 8 characters.", true);
      if (pw !== pw2) return adminPage(request, env, "Passwords do not match.", true);
      const salt = randToken(16);
      await setSetting(db, "password_salt", salt);
      await setSetting(db, "password_hash", await pbkdf2(pw, salt));
      const cookie = await makeSession(db);
      return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": cookie, ...SEC_HEADERS } });
    }
    if (request.method === "POST" && path === "/admin/login") {
      if (!(await rateLimit(db, `login:${ip}`, 10))) return adminPage(request, env, "Too many attempts. Try again in a minute.", true);
      const form = await request.formData();
      const pw = String(form.get("password") || "");
      const salt = await getSetting(db, "password_salt");
      const hash = await getSetting(db, "password_hash");
      if (!salt || !hash || !timingSafeEqual(await pbkdf2(pw, salt), hash)) {
        return adminPage(request, env, "Wrong password.", true);
      }
      const cookie = await makeSession(db);
      return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": cookie, ...SEC_HEADERS } });
    }
    if (request.method === "POST" && path.startsWith("/admin/")) {
      if (!(await isAuthed(request, db))) return adminPage(request, env, "Please log in first.", true);
      if (path === "/admin/logout") {
        await setSetting(db, "session", JSON.stringify({ hash: "", exp: 0 }));
        return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": "session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0", ...SEC_HEADERS } });
      }
      if (path === "/admin/test-postback") {
        const secret = await getSetting(db, "postback_secret");
        if (!secret) return adminPage(request, env, "Postback secret is not ready yet. Reload the admin page first.", true);
        const testLead = "test-" + Date.now();
        const testUrl = new URL(request.url);
        testUrl.pathname = "/postback";
        testUrl.search = new URLSearchParams({
          secret, lead_id: testLead, offer_id: "test", offer_name: "TEST Offer",
          payout: "1.00", payout_cents: "100", country_code: cap(request.cf?.country || "US", 2),
          s1: "test", s2: "", click_id: "test-click", status: "1",
          unix: String(Math.floor(Date.now() / 1000)),
        }).toString();
        const res = await postback(new Request(testUrl.toString(), { headers: request.headers }), env);
        const data = await res.json().catch(() => ({}));
        // Fire the same lead again to prove duplicate protection
        const res2 = await postback(new Request(testUrl.toString(), { headers: request.headers }), env);
        const data2 = await res2.json().catch(() => ({}));
        if (res.ok && data.ok && data2.duplicate) {
          return adminPage(request, env, `Test postback OK ✅ Lead ${testLead} recorded, and sending it again was correctly ignored as duplicate. Postback system is working.`);
        }
        return adminPage(request, env, `Test postback problem: first=${res.status} ${JSON.stringify(data)} second=${res2.status} ${JSON.stringify(data2)}`, true);
      }
      if (path === "/admin/test-telegram") {
        const botToken = await getSetting(db, "bot_token");
        const chatId = await getSetting(db, "chat_id");
        if (!botToken || !chatId) return adminPage(request, env, "Save the bot token and chat ID first, then test.", true);
        try {
          await sendTelegram(botToken, chatId, "✅ <b>Santa's Gift Rewards test</b>\nAll good — AdBlue lead notifications will arrive here from the same postback link.");
          return adminPage(request, env, "Telegram test sent ✅ Check your Telegram.");
        } catch (e) {
          return adminPage(request, env, "Telegram test failed. Check the bot token, chat ID, and that the bot is admin of the channel/group.", true);
        }
      }
      if (path === "/admin/regen-secret") {
        await setSetting(db, "postback_secret", randToken(24));
        return adminPage(request, env, "New postback secret created. Update the postback link in AdBlue.");
      }
      const form = await request.formData();
      const adblueUserId = cap(form.get("adblue_user_id"), 20).trim();
      if (adblueUserId && !/^\d{1,20}$/.test(adblueUserId)) return adminPage(request, env, "AdBlue User ID must be numbers only.", true);
      if (form.has("adblue_user_id")) await setSetting(db, "adblue_user_id", adblueUserId);
      const apiKey = cap(form.get("api_key"), 500).trim();
      if (apiKey) await setSetting(db, "api_key", apiKey);
      const botToken = cap(form.get("bot_token"), 200).trim();
      if (botToken) await setSetting(db, "bot_token", botToken);
      const chatId = cap(form.get("chat_id"), 64).trim();
      if (chatId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId)) return adminPage(request, env, "Chat ID format is not valid.", true);
      if (form.has("chat_id")) await setSetting(db, "chat_id", chatId);
      const share = Math.max(1, Math.min(100, parseFloat(form.get("reward_share")) || 50));
      await setSetting(db, "reward_share", String(share));
      await db.prepare(`DELETE FROM offer_cache`).run();
      if (path === "/admin/test-feed") {
        const country = cap(request.cf?.country || "US", 2).toUpperCase();
        const result = await fetchOffers(db, { country, device: deviceOf(request), ip,
          ua: request.headers.get("user-agent") || "", vid: visitorId(request) || "test" });
        if (!result.configured) {
          return adminPage(request, env, `Feed is not connected yet — missing: ${result.missing.join(" and ")}. Save them above, then test again.`, true);
        }
        const offers = result.offers;
        return adminPage(request, env, offers.length
          ? `Feed works ✅ ${offers.length} offer(s) loaded for ${country}. First: ${offers.slice(0, 3).map((o) => o.name).join(" | ")}`
          : "Feed returned 0 offers for your country/device right now. Check the User ID and Offers API key — if both are right, AdBlue may simply have no offers for this country at the moment.", !offers.length);
      }
      return adminPage(request, env, "Settings saved.");
    }
    return html(layout("Not found", `<div class="empty">Page not found. <a href="/" style="color:#38bdf8">Go to offers</a></div>`), 404);
  },
};
