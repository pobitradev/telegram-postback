// Postback Worker — lead postback → Telegram bot + channel
// Cloudflare Pages advanced mode worker. Code lives in GitHub; Cloudflare deploys from there.
// Bindings: DB (D1)

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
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
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations: 100000 },
    key, 256
  );
  return b64(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a || "")), y = enc.encode(String(b || ""));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function cap(v, n = 200) {
  return String(v ?? "").slice(0, n);
}

async function initDb(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS leads (
      lead_id TEXT PRIMARY KEY, offer_id TEXT, offer_name TEXT, payout TEXT,
      payout_cents TEXT, country_code TEXT, s1 TEXT, s2 TEXT, click_id TEXT,
      status TEXT, unix_ts TEXT, ip TEXT, telegram_status TEXT, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS rate (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      username_lower TEXT PRIMARY KEY, username TEXT NOT NULL,
      cut_percent REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`),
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

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

async function makeSession(db) {
  const token = randToken(32);
  const hash = await sha256hex(token);
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  await setSetting(db, "session", JSON.stringify({ hash, exp }));
  return `session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 3600}`;
}
async function isAuthed(request, db) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return false;
  const raw = await getSetting(db, "session");
  if (!raw) return false;
  try {
    const s = JSON.parse(raw);
    if (Date.now() > s.exp) return false;
    return timingSafeEqual(await sha256hex(m[1]), s.hash);
  } catch { return false; }
}

async function sendTelegram(botToken, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.description || `Telegram HTTP ${res.status}`);
  return data;
}

function parseCutPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, 100);
}
function displayPayout(payout, cutPercent) {
  const cut = parseCutPercent(cutPercent);
  if (!cut) return String(payout || "0");
  const amount = Number(payout || 0);
  if (!Number.isFinite(amount)) return "0.00";
  return (amount * cut / 100).toFixed(2);
}
function leadMessage(l, cutPercent = 0, user = null) {
  const lines = [
    `🎉 <b>New Lead!</b>` + (l.source ? ` (${escHtml(l.source)})` : ""),
    ``,
    `💰 <b>Payout:</b> $${escHtml(displayPayout(l.payout, cutPercent))}`,
  ];
  if (user) lines.push(`👤 <b>User:</b> ${escHtml(user.username)}`);
  lines.push(
    `🎯 <b>Offer:</b> ${escHtml(l.offer_name || l.offer_id || "-")}`,
    `🌍 <b>Country:</b> ${escHtml(l.country_code || "-")}`,
  );
  if (l.s1 && !user) lines.push(`🏷️ <b>s1:</b> ${escHtml(l.s1)}`);
  if (l.s2) lines.push(`🏷️ <b>s2:</b> ${escHtml(l.s2)}`);
  lines.push(`🧾 <b>Lead ID:</b> ${escHtml(l.lead_id)}`);
  lines.push(`🕒 <b>Time:</b> ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC`);
  return lines.join("\n");
}

async function handlePostback(request, env, ctx, url) {
  const db = env.DB;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await rateLimit(db, `pb:${ip}`, 120))) return new Response("rate limited", { status: 429 });

  const secret = await getSetting(db, "postback_secret");
  const given = url.searchParams.get("secret") || "";
  if (!secret || !timingSafeEqual(given, secret)) return new Response("forbidden", { status: 403 });

  const q = (name, n = 200) => cap(url.searchParams.get(name) || "", n);
  const lead = {
    lead_id: q("lead_id", 64),
    offer_id: q("offer_id", 64),
    offer_name: q("offer_name"),
    payout: q("payout", 32),
    payout_cents: q("payout_cents", 32),
    country_code: q("country_code", 8),
    s1: q("s1", 128),
    s2: q("s2", 128),
    click_id: q("click_id", 64),
    status: q("status", 8),
    source: q("source", 64),
    unix_ts: q("unix", 20),
    ip: q("ip", 64),
  };
  if (!lead.lead_id) return new Response("missing lead_id", { status: 400 });
  if (lead.payout && !/^\d+(\.\d+)?$/.test(lead.payout)) lead.payout = "0";

  const ins = await db.prepare(
    `INSERT OR IGNORE INTO leads (lead_id,offer_id,offer_name,payout,payout_cents,country_code,s1,s2,click_id,status,unix_ts,ip,telegram_status,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(lead.lead_id, lead.offer_id, lead.offer_name, lead.payout, lead.payout_cents,
    lead.country_code, lead.s1, lead.s2, lead.click_id, lead.status, lead.unix_ts, lead.ip,
    "pending", Date.now()).run();

  if (!ins.meta || ins.meta.changes === 0) return new Response("OK duplicate", { status: 200 });

  const notify = async () => {
    const botToken = await getSetting(db, "bot_token");
    const chatId = await getSetting(db, "chat_id");
    const channelId = await getSetting(db, "channel_id");
    const sendChat = (await getSetting(db, "send_to_chat")) !== "0";
    const sendChannel = (await getSetting(db, "send_to_channel")) !== "0";
    let cutPercent = parseCutPercent(await getSetting(db, "cut_percent"));
    let user = null;
    if (lead.s1) {
      user = await db.prepare(`SELECT username, cut_percent FROM users WHERE username_lower=?`)
        .bind(lead.s1.toLowerCase()).first().catch(() => null);
      if (user) cutPercent = parseCutPercent(user.cut_percent);
    }
    const targets = [];
    if (sendChat && chatId) targets.push(["chat", chatId]);
    if (sendChannel && channelId) targets.push(["channel", channelId]);
    let status = "not_configured";
    if (botToken && targets.length) {
      const parts = [];
      for (const [name, id] of targets) {
        try { await sendTelegram(botToken, id, leadMessage(lead, cutPercent, user)); parts.push(name + ":sent"); }
        catch (e) { parts.push(name + ":failed " + cap(e.message, 80)); }
      }
      status = parts.join(", ");
    }
    await db.prepare(`UPDATE leads SET telegram_status=? WHERE lead_id=?`).bind(status, lead.lead_id).run().catch(() => {});
  };
  if (ctx && ctx.waitUntil) ctx.waitUntil(notify()); else await notify();
  return new Response("OK", { status: 200 });
}


function validOfferLink(v) {
  const t = String(v || "").trim();
  if (!t) return "";
  if (t.length > 1000) return null;
  try {
    const u = new URL(t.replaceAll("{s1}", "x").replaceAll("{s2}", "x"));
    if (u.protocol !== "https:") return null;
  } catch { return null; }
  return t;
}
function buildOfferUrl(template, s1, s2) {
  const t = validOfferLink(template);
  if (!t) return "";
  let out = t.replaceAll("{s1}", encodeURIComponent(s1 || ""))
             .replaceAll("{s2}", encodeURIComponent(s2 || ""));
  if (!t.includes("{s1}") && s1) {
    try {
      const u = new URL(out);
      if (!u.searchParams.get("s1")) u.searchParams.set("s1", s1);
      if (s2 && !u.searchParams.get("s2")) u.searchParams.set("s2", s2);
      out = u.toString();
    } catch {}
  }
  return out;
}
function landingPage(s1, s2, offerUrl) {
  const safeUser = /^[A-Za-z0-9_.-]{1,64}$/.test(s1 || "") ? s1 : "";
  const cta = offerUrl
    ? `<a class="cta" href="${escHtml(offerUrl)}" rel="noopener">View Offers <span aria-hidden="true">→</span></a>`
    : `<div class="soon">Offers are being set up — please check back soon.</div>`;
  const chip = safeUser ? `<div class="chip"><span class="dot"></span> Your link: <b>${escHtml(safeUser)}</b></div>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GiftCash — Earn Rewards</title>
<meta name="description" content="GiftCash — complete simple offers and earn rewards.">
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;background:#070d1d;min-height:100vh;overflow-x:hidden}
.bg{position:fixed;inset:0;background:radial-gradient(700px 420px at 15% -5%,rgba(34,197,94,.35),transparent 60%),radial-gradient(700px 460px at 90% 0%,rgba(59,130,246,.38),transparent 60%),radial-gradient(600px 500px at 50% 115%,rgba(168,85,247,.28),transparent 60%),linear-gradient(180deg,#0a1430,#070d1d 55%)}
.wrap{position:relative;max-width:980px;margin:0 auto;padding:22px 18px 56px}
nav{display:flex;align-items:center;justify-content:space-between;gap:12px}
.logo{display:flex;align-items:center;gap:10px;font-weight:900;font-size:22px;letter-spacing:.2px}
.logoMark{width:42px;height:42px;border-radius:13px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 10px 28px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.45)}
.logo span{color:#4ade80}
.adminLink{color:#bcd0f5;text-decoration:none;font-size:14px;font-weight:700;border:1px solid rgba(148,184,255,.35);padding:9px 14px;border-radius:999px;background:rgba(15,28,56,.55)}
.hero{text-align:center;padding:54px 8px 30px}
.badge{display:inline-block;padding:7px 14px;border-radius:999px;background:rgba(34,197,94,.14);border:1px solid rgba(74,222,128,.4);color:#86efac;font-weight:800;font-size:13px;letter-spacing:.4px}
h1{font-size:clamp(38px,7vw,64px);line-height:1.04;margin:20px 0 14px;font-weight:950}
h1 .grad{background:linear-gradient(90deg,#4ade80,#38bdf8,#c084fc);-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{max-width:640px;margin:0 auto;color:#b9c9ea;font-size:clamp(16px,2.6vw,19px);line-height:1.65}
.chip{margin:22px auto 0;width:fit-content;max-width:100%;padding:9px 16px;border-radius:999px;background:rgba(15,28,56,.72);border:1px solid rgba(148,184,255,.35);color:#dbeafe;font-size:14px;overflow-wrap:anywhere}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 5px rgba(34,197,94,.18);margin-right:8px}
.cta{display:inline-block;margin-top:30px;padding:17px 38px;border-radius:16px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;font-size:18px;text-decoration:none;box-shadow:0 16px 36px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.5);transition:transform .15s,box-shadow .15s}
.cta:hover{transform:translateY(-2px);box-shadow:0 20px 42px rgba(34,197,94,.45)}
.soon{margin:30px auto 0;width:fit-content;max-width:100%;padding:15px 22px;border-radius:14px;background:rgba(15,28,56,.72);border:1px dashed rgba(148,184,255,.45);color:#c7d6f5;font-weight:700}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:44px}
.step{background:linear-gradient(180deg,rgba(24,40,74,.88),rgba(13,24,48,.88));border:1px solid rgba(148,184,255,.22);border-radius:20px;padding:24px 20px;box-shadow:0 18px 38px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.08)}
.step .ic{width:50px;height:50px;border-radius:15px;display:grid;place-items:center;margin-bottom:15px}
.step h3{margin:0 0 8px;font-size:17px}.step p{margin:0;color:#a9bde0;font-size:14.5px;line-height:1.6}
.note{text-align:center;color:#8fa5cc;font-size:13.5px;margin-top:34px;line-height:1.7}
footer{text-align:center;color:#647aa3;font-size:13px;margin-top:26px}
@media(max-width:700px){.steps{grid-template-columns:1fr}.hero{padding-top:38px}.cta{width:100%;text-align:center}}
</style></head><body><div class="bg"></div><div class="wrap">
<nav><div class="logo"><div class="logoMark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div>Gift<span>Cash</span></div>
<a class="adminLink" href="/admin">Admin</a></nav>
<section class="hero">
<div class="badge">REWARDS FOR SIMPLE OFFERS</div>
<h1>Complete offers.<br><span class="grad">Earn real rewards.</span></h1>
<p class="lead">Pick an offer, finish the simple steps, and your reward is tracked automatically — no account needed to get started.</p>
${chip}
${cta}
</section>
<section class="steps">
<div class="step"><div class="ic" style="background:rgba(34,197,94,.16)"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg></div><h3>1. Choose an offer</h3><p>Browse the available offers and pick one that fits your device and country.</p></div>
<div class="step"><div class="ic" style="background:rgba(56,189,248,.16)"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg></div><h3>2. Finish the steps</h3><p>Complete the offer exactly as described so your conversion can be verified.</p></div>
<div class="step"><div class="ic" style="background:rgba(192,132,252,.16)"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#c084fc" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/></svg></div><h3>3. Get your reward</h3><p>Once the advertiser confirms, the reward is recorded under your link automatically.</p></div>
</section>
<p class="note">Rewards depend on advertiser confirmation. Completing an offer more than once, or using a VPN/proxy, can stop a reward from being credited.</p>
<footer>© GiftCash</footer>
</div></body></html>`;
}

function maskToken(t){if(!t)return "";const a=t.slice(0,4),b=t.slice(-4);return a+"…"+"•".repeat(6)+"…"+b}
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GiftCash Admin — Postback → Telegram</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1220;color:#e8eefc}
.wrap{max-width:760px;margin:0 auto;padding:20px 16px 48px}
.card{background:#131c30;border:1px solid #243356;border-radius:16px;padding:20px;margin:16px 0;box-shadow:0 10px 30px rgba(0,0,0,.35)}
h1{font-size:24px;margin:8px 0 4px}h2{font-size:17px;margin:0 0 12px}
.sub{color:#9db0d6;font-size:14px;line-height:1.5}
label{display:block;font-size:13px;color:#9db0d6;margin:14px 0 6px}
input{width:100%;padding:12px;border-radius:10px;border:1px solid #2c3d66;background:#0d1628;color:#fff;font-size:15px}
button{background:#22c55e;color:#06240f;border:0;border-radius:10px;padding:12px 18px;font-weight:700;font-size:15px;cursor:pointer;margin-top:16px}
button.secondary{background:#243356;color:#e8eefc}
button:active{transform:scale(.98)}
.row{display:flex;gap:10px;flex-wrap:wrap}.row button{flex:1}
.linkbox{background:#0d1628;border:1px dashed #2c3d66;border-radius:10px;padding:12px;word-break:break-all;font-size:13px;line-height:1.6}
.msg{margin-top:12px;font-size:14px;min-height:20px}.ok{color:#4ade80}.err{color:#f87171}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:8px 6px;border-bottom:1px solid #243356;text-align:left;vertical-align:top}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;background:#243356;font-size:12px}
.hidden{display:none}
.steps{font-size:14px;line-height:1.9;color:#c7d4f2;padding-left:20px}
code{background:#0d1628;padding:2px 6px;border-radius:6px}
</style></head><body><div class="wrap">
<h1>🎁 GiftCash Admin</h1>
<div class="sub">GiftCash landing + postback backend. Set the cut %, create user links, and get a Telegram notification on every lead.</div>

<div class="card hidden" id="setupCard">
  <h2>First setup — set your password</h2>
  <div class="sub">You will use this password to open this page later. Minimum 8 characters.</div>
  <label>New password</label><input id="setupPw" type="password" autocomplete="new-password">
  <label>Repeat password</label><input id="setupPw2" type="password" autocomplete="new-password">
  <button id="setupBtn">Set password</button>
  <div class="msg" id="setupMsg"></div>
</div>

<div class="card hidden" id="loginCard">
  <h2>Login</h2>
  <label>Password</label><input id="loginPw" type="password" autocomplete="current-password">
  <button id="loginBtn">Log in</button>
  <div class="msg" id="loginMsg"></div>
</div>

<div class="hidden" id="dash">
  <div class="card">
    <h2>1) Set up your Telegram bot</h2>
    <div class="sub">Get a bot token from BotFather, make the bot an admin of your channel/group, or enter your own chat ID. The full token is never shown again after saving.</div>
    <label>Bot token <span class="badge" id="tokenBadge">not set</span></label>
    <input id="botToken" type="password" placeholder="123456:ABC... (leave empty to keep the saved token)" autocomplete="off">
    <label>Chat ID (your bot chat / group) <span class="badge" id="chatBadge">not set</span></label>
    <input id="chatId" placeholder="123456789 or -1001234567890" autocomplete="off">
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="sendChat" checked style="width:auto"> Send leads to chat</label>
    <label>Channel ID (optional) <span class="badge" id="channelBadge">not set</span></label>
    <input id="channelId" placeholder="-1001234567890 or @channelname" autocomplete="off">
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="sendChannel" checked style="width:auto"> Send leads to channel</label>
    <div class="sub">For a channel: add the bot as channel admin first, then enter the channel ID or @username.</div>
    <label>Cut % — payout shown in Telegram <span class="badge" id="cutBadge">full payout</span></label>
    <input id="cutPercent" type="number" min="0" max="100" step="any" placeholder="0" autocomplete="off">
    <div class="sub">0 = show the full payout. Example: cut 50 means a $1.00 lead shows $0.50 in Telegram. The real payout is still saved in Recent leads.</div>
    <label>Offer link for the landing page button <span class="badge" id="offerBadge">not set</span></label>
    <input id="offerLink" placeholder="https://your-offer-link.example/?s1={s1}" autocomplete="off">
    <div class="sub">Optional. Put <code>{s1}</code> where the username should go — a visitor from <code>giftcash.fun/?s1=rahim</code> is sent on with <code>s1=rahim</code>, so the lead comes back under that name. Leave empty and the landing page shows “Offers are being set up”.</div>
    <div class="row">
      <button id="saveBtn">Save</button>
      <button id="testBtn" class="secondary">Send test message</button>
    </div>
    <div class="msg" id="saveMsg"></div>
  </div>

  <div class="card">
    <h2>Users &amp; their cut %</h2>
    <div class="sub">Add a user with their own cut %. Each user gets their own GiftCash link below — copy it and give it to them. When their lead arrives, Telegram shows their name and the amount after their cut. Example: user <code>rahim</code> with cut 50, link <code>giftcash.fun/?s1=rahim</code>, a $1.00 lead shows User: rahim, Payout: $0.50. Users not in this list use the general Cut % above.</div>
    <label>Username / code</label>
    <input id="newUsername" placeholder="rahim" autocomplete="off">
    <label>Their cut %</label>
    <input id="newUserCut" type="number" min="0" max="100" step="any" placeholder="50" autocomplete="off">
    <div class="row"><button id="addUserBtn">Add / update user</button></div>
    <div class="msg" id="userMsg"></div>
    <div id="users" style="margin-top:12px"><span class="sub">No users yet.</span></div>
  </div>

  <div class="card">
    <h2>2) Put this postback link in your network</h2>
    <div class="linkbox" id="postbackLink">…</div>
    <div class="row">
      <button id="copyBtn">Copy link</button>
      <button id="regenBtn" class="secondary">Generate new secret</button>
    </div>
    <div class="msg" id="copyMsg"></div>
    <ol class="steps">
      <li>Go to your network dashboard → Postback settings</li>
      <li>Paste the full link above and Save</li>
      <li>Put <code>s1</code> / <code>s2</code> on your offer link and they will show in the notification</li>
    </ol>
  </div>

  <div class="card">
    <h2>Recent leads</h2>
    <div id="leads"><span class="sub">No leads yet.</span></div>
    <div class="row"><button id="logoutBtn" class="secondary">Logout</button></div>
  </div>
</div>
</div>
<script>
const $=id=>document.getElementById(id);
async function api(path,opts={}){const r=await fetch(path,{headers:{'content-type':'application/json'},...opts});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('HTTP '+r.status));return d}
function show(id){['setupCard','loginCard','dash'].forEach(x=>$(x).classList.toggle('hidden',x!==id))}
async function load(){
  const s=await api('/api/state');
  if(!s.setup_done){show('setupCard');return}
  if(!s.authed){show('loginCard');return}
  show('dash');
  $('tokenBadge').textContent=s.bot_token_set?('Bot token saved ✓ '+s.bot_token_masked):'not set';
  $('tokenBadge').style.background=s.bot_token_set?'#14532d':'#243356';
  $('chatBadge').textContent=s.chat_id?('Chat ID saved ✓ '+s.chat_id):'not set';
  $('chatBadge').style.background=s.chat_id?'#14532d':'#243356';
  $('chatId').value=s.chat_id||'';
  $('channelBadge').textContent=s.channel_id?('Channel ID saved ✓ '+s.channel_id):'not set';
  $('channelBadge').style.background=s.channel_id?'#14532d':'#243356';
  $('channelId').value=s.channel_id||'';
  $('sendChat').checked=s.send_to_chat!==false;
  $('sendChannel').checked=s.send_to_channel!==false;
  $('cutPercent').value=s.cut_percent||0;
  $('cutBadge').textContent=s.cut_percent?('Cut saved ✓ '+s.cut_percent+'%'):'full payout';
  $('cutBadge').style.background=s.cut_percent?'#14532d':'#243356';
  $('postbackLink').textContent=s.postback_url;
  $('offerLink').value=s.offer_link||'';
  $('offerBadge').textContent=s.offer_link?'Offer link saved ✓':'not set';
  $('offerBadge').style.background=s.offer_link?'#14532d':'#243356';
  if(s.users&&s.users.length){
    $('users').innerHTML='<table><tr><th>User</th><th>Cut %</th><th>User link</th><th></th></tr>'+
      s.users.map(u=>{const link='https://giftcash.fun/?s1='+encodeURIComponent(u.username);return '<tr><td>'+esc(u.username)+'</td><td>'+esc(u.cut_percent)+'%</td><td><code style="word-break:break-all">'+esc(link)+'</code><br><button class="secondary" style="margin:6px 0 0;padding:6px 10px" onclick="copyUserLink(\''+esc(u.username)+'\')">Copy link</button></td><td><button class="secondary" style="margin:0;padding:6px 10px" onclick="delUser(\''+esc(u.username)+'\')">Delete</button></td></tr>'}).join('')+'</table>';
  } else $('users').innerHTML='<span class="sub">No users yet.</span>';
  if(s.leads&&s.leads.length){
    $('leads').innerHTML='<table><tr><th>Offer</th><th>Payout</th><th>Country</th><th>Telegram</th></tr>'+
      s.leads.map(l=>'<tr><td>'+esc(l.offer_name||l.offer_id||'-')+'<br><span class="sub">#'+esc(l.lead_id)+'</span></td><td>$'+esc(l.payout||'0')+'</td><td>'+esc(l.country_code||'-')+'</td><td>'+esc(l.telegram_status||'-')+'</td></tr>').join('')+'</table>';
  }
}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
$('setupBtn').onclick=async()=>{try{
  if($('setupPw').value!==$('setupPw2').value)throw new Error('Passwords do not match');
  await api('/api/setup',{method:'POST',body:JSON.stringify({password:$('setupPw').value})});load();
}catch(e){$('setupMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('loginBtn').onclick=async()=>{try{
  await api('/api/login',{method:'POST',body:JSON.stringify({password:$('loginPw').value})});load();
}catch(e){$('loginMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('saveBtn').onclick=async()=>{try{
  await api('/api/settings',{method:'POST',body:JSON.stringify({bot_token:$('botToken').value.trim(),chat_id:$('chatId').value.trim(),channel_id:$('channelId').value.trim(),send_to_chat:$('sendChat').checked,send_to_channel:$('sendChannel').checked,cut_percent:Number($('cutPercent').value||0),offer_link:$('offerLink').value.trim()})});
  $('botToken').value='';$('saveMsg').innerHTML='<span class="ok">Saved ✓</span>';load();
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('testBtn').onclick=async()=>{try{
  const d=await api('/api/test',{method:'POST',body:'{}'});$('saveMsg').innerHTML='<span class="ok">Test sent ✓ '+esc(JSON.stringify(d.results||{}))+'</span>';
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('addUserBtn').onclick=async()=>{try{
  await api('/api/users',{method:'POST',body:JSON.stringify({username:$('newUsername').value.trim(),cut_percent:Number($('newUserCut').value||0)})});
  $('newUsername').value='';$('newUserCut').value='';$('userMsg').innerHTML='<span class="ok">User saved ✓</span>';load();
}catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
window.copyUserLink=async(username)=>{await navigator.clipboard.writeText('https://giftcash.fun/?s1='+encodeURIComponent(username));
  $('userMsg').innerHTML='<span class="ok">Link copied ✓ https://giftcash.fun/?s1='+esc(username)+'</span>'};
window.delUser=async(username)=>{if(!confirm('Delete user '+username+'?'))return;
  try{await api('/api/users/delete',{method:'POST',body:JSON.stringify({username})});load();}
  catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('copyBtn').onclick=async()=>{await navigator.clipboard.writeText($('postbackLink').textContent);
  $('copyMsg').innerHTML='<span class="ok">Copied ✓</span>'};
$('regenBtn').onclick=async()=>{if(!confirm('A new secret will break the old link. Are you sure?'))return;
  await api('/api/regen',{method:'POST',body:'{}'});load()};
$('logoutBtn').onclick=async()=>{await api('/api/logout',{method:'POST',body:'{}'});load()};
load().catch(e=>{document.body.innerHTML+='<p style="color:#f87171;padding:16px">'+esc(e.message)+'</p>'});
</script></body></html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const db = env.DB;
    if (!db) return new Response("DB binding missing", { status: 500 });
    await initDb(db);
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    if (url.pathname === "/postback") return handlePostback(request, env, ctx, url);
    if (url.pathname === "/health") return json({ ok: true, name: "giftcash", backend: "postback-worker" });

    if (url.pathname === "/api/state" && request.method === "GET") {
      const pwHash = await getSetting(db, "pw_hash");
      if (!pwHash) return json({ setup_done: false, authed: false });
      if (!(await isAuthed(request, db))) return json({ setup_done: true, authed: false });
      const secret = await getSetting(db, "postback_secret");
      const tpl = "source={source}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&ip={ip}&status={status}&unix={unix}&s1={s1}&s2={s2}&lead_id={lead_id}&click_id={click_id}&country_code={country_code}";
      const { results } = await db.prepare(
        `SELECT lead_id,offer_id,offer_name,payout,country_code,telegram_status,created_at FROM leads ORDER BY created_at DESC LIMIT 20`
      ).all();
      const usersRes = await db.prepare(
        `SELECT username, cut_percent FROM users ORDER BY username_lower ASC`
      ).all().catch(() => ({ results: [] }));
      return json({
        setup_done: true, authed: true,
        bot_token_set: !!(await getSetting(db, "bot_token")),
        bot_token_masked: maskToken(await getSetting(db, "bot_token")),
        chat_id: (await getSetting(db, "chat_id")) || "",
        channel_id: (await getSetting(db, "channel_id")) || "",
        send_to_chat: (await getSetting(db, "send_to_chat")) !== "0",
        send_to_channel: (await getSetting(db, "send_to_channel")) !== "0",
        cut_percent: parseCutPercent(await getSetting(db, "cut_percent")),
        offer_link: (await getSetting(db, "offer_link")) || "",
        postback_url: `${url.origin}/postback?secret=${secret}&${tpl}`,
        users: usersRes.results || [],
        leads: results || [],
      });
    }

    if (url.pathname === "/api/setup" && request.method === "POST") {
      if (await getSetting(db, "pw_hash")) return json({ error: "already setup" }, 409);
      const body = await request.json().catch(() => ({}));
      const pw = String(body.password || "");
      if (pw.length < 8) return json({ error: "Password must be at least 8 characters" }, 400);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      await setSetting(db, "pw_salt", salt);
      await setSetting(db, "pw_hash", await pbkdf2(pw, salt));
      await setSetting(db, "postback_secret", randToken(24));
      const cookie = await makeSession(db);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }

    if (url.pathname === "/api/login" && request.method === "POST") {
      if (!(await rateLimit(db, `login:${ip}`, 10))) return json({ error: "Too many attempts, try again later" }, 429);
      const body = await request.json().catch(() => ({}));
      const salt = await getSetting(db, "pw_salt");
      const hash = await getSetting(db, "pw_hash");
      if (!salt || !hash) return json({ error: "Not set up yet" }, 409);
      const calc = await pbkdf2(String(body.password || ""), salt);
      if (!timingSafeEqual(calc, hash)) return json({ error: "Wrong password" }, 401);
      const cookie = await makeSession(db);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!(await isAuthed(request, db))) return json({ error: "Login required" }, 401);
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

      if (url.pathname === "/api/settings" && request.method === "POST") {
        const token = cap(body.bot_token || "", 200).trim();
        const chatId = cap(body.chat_id || "", 64).trim();
        const channelId = cap(body.channel_id || "", 64).trim();
        if (token) {
          if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return json({ error: "Bot token format is not valid" }, 400);
          await setSetting(db, "bot_token", token);
        }
        if (chatId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId)) return json({ error: "Chat ID format is not valid" }, 400);
        if (channelId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(channelId)) return json({ error: "Channel ID format is not valid" }, 400);
        let cutPercent = null;
        if (body.cut_percent !== undefined && body.cut_percent !== null && body.cut_percent !== "") {
          cutPercent = Number(body.cut_percent);
          if (!Number.isFinite(cutPercent) || cutPercent < 0 || cutPercent > 100)
            return json({ error: "Cut % must be between 0 and 100" }, 400);
        }
        let offerLink = null;
        if (body.offer_link !== undefined) {
          offerLink = validOfferLink(cap(body.offer_link || "", 1000));
          if (offerLink === null) return json({ error: "Offer link must be a valid https:// link (you may use {s1} / {s2})" }, 400);
        }
        await setSetting(db, "chat_id", chatId);
        await setSetting(db, "channel_id", channelId);
        await setSetting(db, "send_to_chat", body.send_to_chat === false ? "0" : "1");
        await setSetting(db, "send_to_channel", body.send_to_channel === false ? "0" : "1");
        if (cutPercent !== null) await setSetting(db, "cut_percent", String(cutPercent));
        if (offerLink !== null) await setSetting(db, "offer_link", offerLink);
        return json({ ok: true });
      }
      if (url.pathname === "/api/users" && request.method === "POST") {
        const username = cap(body.username || "", 64).trim();
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(username))
          return json({ error: "Username can use letters, numbers, _ . - only" }, 400);
        const cut = Number(body.cut_percent);
        if (!Number.isFinite(cut) || cut < 0 || cut > 100)
          return json({ error: "Cut % must be between 0 and 100" }, 400);
        await db.prepare(
          `INSERT INTO users(username_lower,username,cut_percent,created_at) VALUES(?,?,?,?)
           ON CONFLICT(username_lower) DO UPDATE SET username=excluded.username, cut_percent=excluded.cut_percent`
        ).bind(username.toLowerCase(), username, cut, Date.now()).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/users/delete" && request.method === "POST") {
        const username = cap(body.username || "", 64).trim();
        await db.prepare(`DELETE FROM users WHERE username_lower=?`).bind(username.toLowerCase()).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/test" && request.method === "POST") {
        const botToken = await getSetting(db, "bot_token");
        const chatId = await getSetting(db, "chat_id");
        const channelId = await getSetting(db, "channel_id");
        const targets = [];
        if ((await getSetting(db, "send_to_chat")) !== "0" && chatId) targets.push(["chat", chatId]);
        if ((await getSetting(db, "send_to_channel")) !== "0" && channelId) targets.push(["channel", channelId]);
        if (!botToken || !targets.length) return json({ error: "Save the bot token and a chat or channel ID first" }, 400);
        const cutPercent = parseCutPercent(await getSetting(db, "cut_percent"));
        const testText = "✅ <b>Postback Worker test</b>\nAll good — conversion notifications will arrive here." +
          (cutPercent ? `\n✂️ <b>Cut:</b> ${cutPercent}% — a $1.00 lead will show $${displayPayout("1.00", cutPercent)}.` : "");
        const results = {};
        for (const [name, id] of targets) {
          try { await sendTelegram(botToken, id, testText); results[name] = "sent"; }
          catch (e) { results[name] = "failed: " + cap(e.message, 120); }
        }
        const anyOk = Object.values(results).some((v) => v === "sent");
        return json({ ok: anyOk, results, error: anyOk ? undefined : "Telegram error: " + Object.values(results).join("; ") }, anyOk ? 200 : 502);
      }
      if (url.pathname === "/api/regen" && request.method === "POST") {
        await setSetting(db, "postback_secret", randToken(24));
        return json({ ok: true });
      }
      if (url.pathname === "/api/logout" && request.method === "POST") {
        await setSetting(db, "session", JSON.stringify({ hash: "", exp: 0 }));
        return json({ ok: true }, 200, { "set-cookie": "session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0" });
      }
      return json({ error: "not found" }, 404);
    }

    const htmlHeaders = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'",
    };
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const s1 = cap(url.searchParams.get("s1") || "", 64);
      const s2 = cap(url.searchParams.get("s2") || "", 64);
      const offerUrl = buildOfferUrl(await getSetting(db, "offer_link"), s1, s2);
      return new Response(landingPage(s1, s2, offerUrl), { headers: htmlHeaders });
    }
    if (url.pathname === "/admin" || url.pathname === "/login") {
      return new Response(PAGE, { headers: htmlHeaders });
    }
    return new Response("not found", { status: 404, headers: { "x-content-type-options": "nosniff" } });
  },
};
