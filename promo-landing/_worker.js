// AdBlue Media — Promo Landing
// Standalone incentivized offer landing. Cloudflare Pages advanced mode worker.
// Code lives in GitHub; Cloudflare deploys from there. Bindings: DB (D1)
// Offers come from the AdBlue offer feed configured in /admin (feed URL + API key
// entered by the owner, server-side only). No feed configured = honest setup state,
// never fake offers.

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
  ]);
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

// ---------- Offer feed parsing (flexible: AdBlue has no public feed docs) ----------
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
    const name = cap(pick(o, ["name", "title", "offer_name", "campaign_name"]), 120);
    const link = cap(pick(o, ["link", "url", "tracking_url", "trackingUrl", "click_url", "offer_url", "redirect_url"]), 1000);
    if (!name || !link || !/^https:\/\//i.test(link)) continue;
    const payoutRaw = pick(o, ["payout", "amount", "reward", "price", "payout_amount", "value"]);
    const payout = Math.max(0, Math.min(10000, parseFloat(payoutRaw) || 0));
    const countriesRaw = pick(o, ["countries", "country", "geo", "geos", "country_code", "allowed_countries"]);
    const countries = Array.isArray(countriesRaw)
      ? countriesRaw.map((c) => cap(c, 3).toUpperCase())
      : String(countriesRaw || "").split(/[,\s|]+/).map((c) => c.toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
    out.push({
      id: cap(pick(o, ["id", "offer_id", "campaign_id"]) ?? name, 80),
      name,
      link,
      payout,
      image: (() => { const i = cap(pick(o, ["image", "icon", "image_url", "icon_url", "thumbnail", "creative"]), 500); return /^https:\/\//i.test(i) ? i : ""; })(),
      desc: cap(pick(o, ["description", "desc", "requirements", "requirement", "instructions", "details"]), 300),
      category: cap(pick(o, ["category", "type", "vertical"]) || "Offer", 40),
      device: cap(pick(o, ["device", "devices", "platform"]) || "", 60).toLowerCase(),
      countries,
    });
  }
  return out;
}

async function fetchOffers(db, country, device, ip) {
  const feedUrl = await getSetting(db, "feed_url");
  if (!feedUrl) return { configured: false, offers: [] };
  const cacheKey = `${country}:${device}`;
  const cached = await db.prepare(`SELECT offers_json, fetched_at FROM offer_cache WHERE cache_key=?`).bind(cacheKey).first();
  if (cached && Date.now() - cached.fetched_at < 5 * 60 * 1000) {
    return { configured: true, offers: JSON.parse(cached.offers_json), cached: true };
  }
  const apiKey = (await getSetting(db, "api_key")) || "";
  const authMode = (await getSetting(db, "auth_mode")) || "bearer";
  let url = feedUrl
    .replaceAll("{country}", encodeURIComponent(country))
    .replaceAll("{device}", encodeURIComponent(device))
    .replaceAll("{ip}", encodeURIComponent(ip || ""))
    .replaceAll("{api_key}", encodeURIComponent(apiKey));
  const headers = { "accept": "application/json", "user-agent": "AdBlueMedia-Promo/1.0" };
  if (apiKey && authMode === "bearer") headers["authorization"] = `Bearer ${apiKey}`;
  if (apiKey && authMode === "x-api-key") headers["x-api-key"] = apiKey;
  let offers = [];
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, { headers, signal: ctrl.signal });
    clearTimeout(t);
    if (res.ok) offers = normalizeOffers(await res.json().catch(() => null));
  } catch (e) { /* fall through to stale cache / empty */ }
  if (!offers.length && cached) {
    return { configured: true, offers: JSON.parse(cached.offers_json), cached: true, stale: true };
  }
  // Country/device filter when the feed carries that data
  const filtered = offers.filter((o) => {
    if (o.countries.length && country && !o.countries.includes(country)) return false;
    if (o.device && device !== "desktop" && !o.device.includes(device) && !o.device.includes("all") && !o.device.includes("mobile")) return false;
    return true;
  });
  const finalOffers = (filtered.length ? filtered : offers).slice(0, 60);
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
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#070b16;color:#e8edf7;min-height:100vh}
.wrap{max-width:1080px;margin:0 auto;padding:20px 16px 60px}
header{display:flex;align-items:center;gap:10px;padding:14px 0}
.logo{width:40px;height:40px;border-radius:12px;background:linear-gradient(135deg,#2563eb,#06b6d4);display:flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;color:#fff}
.brand{font-size:20px;font-weight:800}.brand span{color:#38bdf8}
.hero{text-align:center;padding:34px 10px 22px}
.hero h1{font-size:clamp(28px,6vw,46px);line-height:1.15;font-weight:900}
.hero h1 em{font-style:normal;color:#38bdf8}
.hero p{color:#9fb0cc;margin:14px auto 0;max-width:560px;font-size:16px;line-height:1.55}
.steps{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin:22px 0 6px}
.step{background:#0e1628;border:1px solid #1c2a47;border-radius:14px;padding:12px 16px;font-size:14px;color:#c6d4ee}
.step b{color:#38bdf8}
h2{font-size:20px;margin:28px 0 14px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px}
.card{background:#0e1628;border:1px solid #1c2a47;border-radius:18px;padding:16px;display:flex;flex-direction:column;gap:10px}
.card img{width:56px;height:56px;border-radius:14px;object-fit:cover;background:#16223c}
.card .name{font-weight:700;font-size:16px;line-height:1.3}
.card .desc{color:#8fa3c4;font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tag{display:inline-block;align-self:flex-start;background:#13233f;color:#7dd3fc;border-radius:999px;padding:3px 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
.row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:auto}
.reward{font-size:20px;font-weight:900;color:#4ade80}
.reward small{display:block;font-size:11px;color:#8fa3c4;font-weight:600}
.btn{display:inline-block;background:linear-gradient(135deg,#2563eb,#0891b2);color:#fff;border:0;border-radius:12px;padding:11px 20px;font-weight:800;font-size:15px;cursor:pointer;text-decoration:none}
.btn:hover{filter:brightness(1.12)}
.empty{background:#0e1628;border:1px dashed #2a3d63;border-radius:18px;padding:36px 20px;text-align:center;color:#9fb0cc;line-height:1.6}
.done{background:#0c1f16;border:1px solid #14532d;border-radius:14px;padding:14px 16px;margin-bottom:10px;font-size:14px}
footer{color:#64748f;font-size:12px;line-height:1.6;text-align:center;padding:30px 10px 0}
.panel{background:#0e1628;border:1px solid #1c2a47;border-radius:18px;padding:22px;max-width:560px;margin:30px auto}
.panel h1{font-size:22px;margin-bottom:6px}.panel p{color:#9fb0cc;font-size:14px;line-height:1.55;margin-bottom:14px}
label{display:block;font-size:13px;font-weight:700;color:#c6d4ee;margin:14px 0 6px}
input,select{width:100%;background:#0a1222;border:1px solid #24365a;border-radius:12px;color:#e8edf7;padding:12px;font-size:15px}
.hint{font-size:12px;color:#64748f;margin-top:5px;line-height:1.5}
.msg{background:#13233f;border:1px solid #1d4ed8;border-radius:12px;padding:12px;font-size:14px;margin-bottom:14px;word-break:break-all}
.err{background:#2a1215;border-color:#991b1b}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{padding:8px 6px;border-bottom:1px solid #1c2a47;text-align:left;word-break:break-word}
`;

function layout(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="Complete offers and earn rewards with AdBlue Media.">
<style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

async function landingPage(request, env) {
  const db = env.DB;
  let vid = visitorId(request);
  const setCookies = [];
  if (!vid) {
    vid = randToken(18);
    setCookies.push(`vid=${vid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`);
  }
  const country = cap(request.cf?.country || request.headers.get("cf-ipcountry") || "", 2).toUpperCase();
  const device = deviceOf(request);
  const ip = request.headers.get("cf-connecting-ip") || "";
  const { configured, offers } = await fetchOffers(db, country, device, ip);
  const share = Math.max(1, Math.min(100, parseFloat(await getSetting(db, "reward_share")) || 50));

  // Register click tokens server-side (no open redirect: /go only follows stored links)
  const cards = [];
  for (const o of offers) {
    const clickId = (await sha256hex(o.link + "|" + o.id)).slice(0, 24);
    await db.prepare(`INSERT INTO clicks(id,offer_name,link,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET link=excluded.link, offer_name=excluded.offer_name`)
      .bind(clickId, o.name, o.link, Date.now()).run();
    const reward = (o.payout * share / 100).toFixed(2);
    cards.push(`<div class="card">
      ${o.image ? `<img src="${esc(o.image)}" alt="" loading="lazy">` : `<div class="logo" style="width:56px;height:56px">${esc(o.name.slice(0, 1).toUpperCase())}</div>`}
      <span class="tag">${esc(o.category)}</span>
      <div class="name">${esc(o.name)}</div>
      ${o.desc ? `<div class="desc">${esc(o.desc)}</div>` : ""}
      <div class="row"><div class="reward">$${reward}<small>your reward</small></div>
      <a class="btn" href="/go/${clickId}" rel="nofollow noopener">Start</a></div>
    </div>`);
  }

  const mine = await db.prepare(`SELECT offer_name, payout, created_at FROM completions WHERE s1=? ORDER BY created_at DESC LIMIT 10`).bind(vid).all();
  const mineRows = (mine.results || []).map((r) =>
    `<div class="done">✅ <b>${esc(r.offer_name || "Offer")}</b> completed — reward confirmed by our partner.</div>`).join("");

  const body = `
  <header><div class="logo">A</div><div class="brand">AdBlue <span>Media</span></div></header>
  <section class="hero">
    <h1>Complete offers.<br>Earn <em>real rewards</em>.</h1>
    <p>Pick an offer available in your country, follow the steps, and your reward is credited after our partner confirms completion.</p>
    <div class="steps">
      <div class="step"><b>1.</b> Choose an offer</div>
      <div class="step"><b>2.</b> Complete the steps</div>
      <div class="step"><b>3.</b> Get your reward</div>
    </div>
  </section>
  ${mineRows ? `<h2>Your completed offers</h2>${mineRows}` : ""}
  <h2>Offers for you${country ? ` in ${esc(country)}` : ""}</h2>
  ${!configured
    ? `<div class="empty"><b>Offers are being set up.</b><br>Please check back soon — new offers for your country will appear here.</div>`
    : cards.length
      ? `<div class="grid">${cards.join("")}</div>`
      : `<div class="empty"><b>No offers available right now</b> for your country and device.<br>Please check back later — offers update through the day.</div>`}
  <footer>Rewards are credited only after the advertiser confirms a valid completion. Availability depends on your country and device. One reward per completed offer per user. Fraudulent or duplicate completions are not rewarded.<br>© AdBlue Media</footer>`;
  const headers = {};
  if (setCookies.length) headers["set-cookie"] = setCookies.join(", ");
  return html(layout("AdBlue Media — Complete Offers, Earn Rewards", body), 200, headers);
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
  else link += (link.includes("?") ? "&" : "?") + "s1=" + encodeURIComponent(vid);
  headers.location = link;
  return new Response(null, { status: 302, headers: { ...SEC_HEADERS, ...headers } });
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
  await db.prepare(`INSERT INTO completions(lead_id,offer_id,offer_name,payout,country_code,s1,s2,click_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .bind(leadId,
      cap(url.searchParams.get("offer_id"), 80),
      cap(url.searchParams.get("offer_name"), 200),
      cap(url.searchParams.get("payout"), 32),
      cap(url.searchParams.get("country_code"), 8),
      cap(url.searchParams.get("s1"), 128),
      cap(url.searchParams.get("s2"), 128),
      cap(url.searchParams.get("click_id"), 80),
      cap(url.searchParams.get("status"), 16),
      Date.now()).run();
  return json({ ok: true });
}

// ---------- Admin ----------
async function adminPage(request, env, msg = "", isErr = false) {
  const db = env.DB;
  const setupDone = !!(await getSetting(db, "password_hash"));
  if (!setupDone) {
    return html(layout("AdBlue Media — Setup", `<div class="panel">
      <h1>AdBlue Media setup</h1><p>Create your admin password. You will use it to open the admin panel.</p>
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
    return html(layout("AdBlue Media — Admin login", `<div class="panel">
      <h1>Admin login</h1><p>Enter your admin password.</p>
      ${msg ? `<div class="msg ${isErr ? "err" : ""}">${esc(msg)}</div>` : ""}
      <form method="post" action="/admin/login">
        <label>Password</label>
        <input type="password" name="password" required autocomplete="current-password">
        <p style="margin-top:18px"><button class="btn" type="submit">Log in</button></p>
      </form></div>`));
  }
  const feedUrl = (await getSetting(db, "feed_url")) || "";
  const hasKey = !!(await getSetting(db, "api_key"));
  const authMode = (await getSetting(db, "auth_mode")) || "bearer";
  const share = (await getSetting(db, "reward_share")) || "50";
  let secret = await getSetting(db, "postback_secret");
  if (!secret) { secret = randToken(24); await setSetting(db, "postback_secret", secret); }
  const origin = new URL(request.url).origin;
  const pbLink = `${origin}/postback?secret=${secret}&lead_id={lead_id}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&country_code={country_code}&s1={s1}&s2={s2}&click_id={click_id}&status={status}&unix={unix}`;
  const recent = await db.prepare(`SELECT lead_id,offer_name,payout,country_code,created_at FROM completions ORDER BY created_at DESC LIMIT 15`).all();
  const rows = (recent.results || []).map((r) =>
    `<tr><td>${esc(r.offer_name || "-")}</td><td>$${esc(r.payout || "0")}</td><td>${esc(r.country_code || "-")}</td><td>${new Date(r.created_at).toISOString().slice(0, 16).replace("T", " ")}</td></tr>`).join("");
  return html(layout("AdBlue Media — Admin", `<div class="panel" style="max-width:720px">
    <h1>AdBlue Media admin</h1><p>Connect your AdBlue offer feed, set the reward share, and copy the postback link into your AdBlue dashboard (API → Postback).</p>
    ${msg ? `<div class="msg ${isErr ? "err" : ""}">${esc(msg)}</div>` : ""}
    <form method="post" action="/admin/save">
      <label>Offer feed URL</label>
      <input type="url" name="feed_url" value="${esc(feedUrl)}" placeholder="https://…/offers?country={country}&device={device}">
      <div class="hint">From your AdBlue dashboard API section. Placeholders you can use: {country} {device} {ip} {api_key}. Leave empty to show the setup state.</div>
      <label>API key ${hasKey ? "(saved — leave empty to keep)" : ""}</label>
      <input type="password" name="api_key" autocomplete="off" placeholder="${hasKey ? "••••••••" : "Paste your API key"}">
      <div class="hint">Stored server-side only. It is never sent to visitors' browsers.</div>
      <label>How the key is sent</label>
      <select name="auth_mode">
        <option value="bearer" ${authMode === "bearer" ? "selected" : ""}>Authorization: Bearer header</option>
        <option value="x-api-key" ${authMode === "x-api-key" ? "selected" : ""}>X-API-Key header</option>
        <option value="query" ${authMode === "query" ? "selected" : ""}>In the URL as {api_key}</option>
        <option value="none" ${authMode === "none" ? "selected" : ""}>No key needed</option>
      </select>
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
    const url = new URL(request.url);
    const path = url.pathname;
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    if (path === "/health") return json({ ok: true, service: "adblue-media-promo" });
    if (path === "/") return landingPage(request, env);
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
      if (path === "/admin/regen-secret") {
        await setSetting(db, "postback_secret", randToken(24));
        return adminPage(request, env, "New postback secret created. Update the postback link in AdBlue.");
      }
      const form = await request.formData();
      const feedUrl = cap(form.get("feed_url"), 1000).trim();
      if (feedUrl && !/^https:\/\//i.test(feedUrl)) return adminPage(request, env, "Feed URL must start with https://", true);
      await setSetting(db, "feed_url", feedUrl);
      const apiKey = cap(form.get("api_key"), 500).trim();
      if (apiKey) await setSetting(db, "api_key", apiKey);
      const authMode = ["bearer", "x-api-key", "query", "none"].includes(form.get("auth_mode")) ? form.get("auth_mode") : "bearer";
      await setSetting(db, "auth_mode", authMode);
      const share = Math.max(1, Math.min(100, parseFloat(form.get("reward_share")) || 50));
      await setSetting(db, "reward_share", String(share));
      await db.prepare(`DELETE FROM offer_cache`).run();
      if (path === "/admin/test-feed") {
        if (!feedUrl) return adminPage(request, env, "No feed URL saved yet. Paste the feed URL from your AdBlue dashboard first.", true);
        const country = cap(request.cf?.country || "US", 2).toUpperCase();
        const { offers } = await fetchOffers(db, country, deviceOf(request), ip);
        return adminPage(request, env, offers.length
          ? `Feed works: ${offers.length} offer(s) loaded for ${country}. First: ${offers.slice(0, 3).map((o) => o.name).join(", ")}`
          : "Feed returned no usable offers. Check the URL, API key and auth mode — or send me a sample of the feed response and I will adjust the parser.", !offers.length);
      }
      return adminPage(request, env, "Settings saved.");
    }
    return html(layout("Not found", `<div class="empty">Page not found. <a href="/" style="color:#38bdf8">Go to offers</a></div>`), 404);
  },
};
