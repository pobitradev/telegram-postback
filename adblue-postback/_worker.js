// AdBlue Postback → Telegram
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

function leadMessage(l) {
  const lines = [
    `🎉 <b>New AdBlue Lead!</b>`,
    ``,
    `💰 <b>Payout:</b> $${escHtml(l.payout || "0")}`,
    `🎯 <b>Offer:</b> ${escHtml(l.offer_name || l.offer_id || "-")}`,
    `🌍 <b>Country:</b> ${escHtml(l.country_code || "-")}`,
  ];
  if (l.s1) lines.push(`🏷️ <b>s1:</b> ${escHtml(l.s1)}`);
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
    let status = "not_configured";
    if (botToken && chatId) {
      try {
        await sendTelegram(botToken, chatId, leadMessage(lead));
        status = "sent";
      } catch (e) {
        status = "failed: " + cap(e.message, 120);
      }
    }
    await db.prepare(`UPDATE leads SET telegram_status=? WHERE lead_id=?`).bind(status, lead.lead_id).run().catch(() => {});
  };
  if (ctx && ctx.waitUntil) ctx.waitUntil(notify()); else await notify();
  return new Response("OK", { status: 200 });
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AdBlue Postback → Telegram</title>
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
<h1>🔔 AdBlue Postback → Telegram</h1>
<div class="sub">AdBlue-তে conversion হলেই Telegram-এ notification যাবে।</div>

<div class="card hidden" id="setupCard">
  <h2>প্রথম setup — password বসাও</h2>
  <div class="sub">এই password দিয়ে পরে এই page-এ ঢুকবে। কমপক্ষে ৮ অক্ষর।</div>
  <label>New password</label><input id="setupPw" type="password" autocomplete="new-password">
  <label>আবার password</label><input id="setupPw2" type="password" autocomplete="new-password">
  <button id="setupBtn">Password সেট করো</button>
  <div class="msg" id="setupMsg"></div>
</div>

<div class="card hidden" id="loginCard">
  <h2>Login</h2>
  <label>Password</label><input id="loginPw" type="password" autocomplete="current-password">
  <button id="loginBtn">ঢুকো</button>
  <div class="msg" id="loginMsg"></div>
</div>

<div class="hidden" id="dash">
  <div class="card">
    <h2>১) Telegram bot সেট করো</h2>
    <div class="sub">BotFather থেকে bot token নাও, bot-কে তোমার channel/group-এ admin করো অথবা নিজের chat ID দাও। Token এখানে বসালে আর দেখা যাবে না।</div>
    <label>Bot token <span class="badge" id="tokenBadge">not set</span></label>
    <input id="botToken" type="password" placeholder="123456:ABC... (খালি রাখলে আগেরটাই থাকবে)" autocomplete="off">
    <label>Chat ID / Channel ID</label>
    <input id="chatId" placeholder="-1001234567890 অথবা @channelname" autocomplete="off">
    <div class="row">
      <button id="saveBtn">Save করো</button>
      <button id="testBtn" class="secondary">Test message পাঠাও</button>
    </div>
    <div class="msg" id="saveMsg"></div>
  </div>

  <div class="card">
    <h2>২) এই postback link AdBlue-তে বসাও</h2>
    <div class="linkbox" id="postbackLink">…</div>
    <div class="row">
      <button id="copyBtn">Link copy করো</button>
      <button id="regenBtn" class="secondary">নতুন secret বানাও</button>
    </div>
    <div class="msg" id="copyMsg"></div>
    <ol class="steps">
      <li>AdBlue dashboard → Postback settings-এ যাও</li>
      <li>উপরের পুরো link-টা বসিয়ে Save করো</li>
      <li>Offer link-এ <code>s1</code> / <code>s2</code> দিলে সেগুলো notification-এ আসবে</li>
    </ol>
  </div>

  <div class="card">
    <h2>সাম্প্রতিক lead</h2>
    <div id="leads"><span class="sub">এখনো কোনো lead আসেনি।</span></div>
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
  $('tokenBadge').textContent=s.bot_token_set?'saved ✓':'not set';
  $('chatId').value=s.chat_id||'';
  $('postbackLink').textContent=s.postback_url;
  if(s.leads&&s.leads.length){
    $('leads').innerHTML='<table><tr><th>Offer</th><th>Payout</th><th>Country</th><th>Telegram</th></tr>'+
      s.leads.map(l=>'<tr><td>'+esc(l.offer_name||l.offer_id||'-')+'<br><span class="sub">#'+esc(l.lead_id)+'</span></td><td>$'+esc(l.payout||'0')+'</td><td>'+esc(l.country_code||'-')+'</td><td>'+esc(l.telegram_status||'-')+'</td></tr>').join('')+'</table>';
  }
}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
$('setupBtn').onclick=async()=>{try{
  if($('setupPw').value!==$('setupPw2').value)throw new Error('দুটো password মিলছে না');
  await api('/api/setup',{method:'POST',body:JSON.stringify({password:$('setupPw').value})});load();
}catch(e){$('setupMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('loginBtn').onclick=async()=>{try{
  await api('/api/login',{method:'POST',body:JSON.stringify({password:$('loginPw').value})});load();
}catch(e){$('loginMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('saveBtn').onclick=async()=>{try{
  await api('/api/settings',{method:'POST',body:JSON.stringify({bot_token:$('botToken').value.trim(),chat_id:$('chatId').value.trim()})});
  $('botToken').value='';$('saveMsg').innerHTML='<span class="ok">Save হয়েছে ✓</span>';load();
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('testBtn').onclick=async()=>{try{
  await api('/api/test',{method:'POST',body:'{}'});
  $('saveMsg').innerHTML='<span class="ok">Test message গেছে ✓ Telegram দেখো</span>';
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('copyBtn').onclick=async()=>{await navigator.clipboard.writeText($('postbackLink').textContent);
  $('copyMsg').innerHTML='<span class="ok">Copy হয়েছে ✓</span>'};
$('regenBtn').onclick=async()=>{if(!confirm('নতুন secret বানালে পুরনো link কাজ করবে না। নিশ্চিত?'))return;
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
    if (url.pathname === "/health") return json({ ok: true });

    if (url.pathname === "/api/state" && request.method === "GET") {
      const pwHash = await getSetting(db, "pw_hash");
      if (!pwHash) return json({ setup_done: false, authed: false });
      if (!(await isAuthed(request, db))) return json({ setup_done: true, authed: false });
      const secret = await getSetting(db, "postback_secret");
      const tpl = "offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&ip={ip}&status={status}&unix={unix}&s1={s1}&s2={s2}&lead_id={lead_id}&click_id={click_id}&country_code={country_code}";
      const { results } = await db.prepare(
        `SELECT lead_id,offer_id,offer_name,payout,country_code,telegram_status,created_at FROM leads ORDER BY created_at DESC LIMIT 20`
      ).all();
      return json({
        setup_done: true, authed: true,
        bot_token_set: !!(await getSetting(db, "bot_token")),
        chat_id: (await getSetting(db, "chat_id")) || "",
        postback_url: `${url.origin}/postback?secret=${secret}&${tpl}`,
        leads: results || [],
      });
    }

    if (url.pathname === "/api/setup" && request.method === "POST") {
      if (await getSetting(db, "pw_hash")) return json({ error: "already setup" }, 409);
      const body = await request.json().catch(() => ({}));
      const pw = String(body.password || "");
      if (pw.length < 8) return json({ error: "password কমপক্ষে ৮ অক্ষর হতে হবে" }, 400);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      await setSetting(db, "pw_salt", salt);
      await setSetting(db, "pw_hash", await pbkdf2(pw, salt));
      await setSetting(db, "postback_secret", randToken(24));
      const cookie = await makeSession(db);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }

    if (url.pathname === "/api/login" && request.method === "POST") {
      if (!(await rateLimit(db, `login:${ip}`, 10))) return json({ error: "অনেকবার চেষ্টা হয়েছে, একটু পরে আবার" }, 429);
      const body = await request.json().catch(() => ({}));
      const salt = await getSetting(db, "pw_salt");
      const hash = await getSetting(db, "pw_hash");
      if (!salt || !hash) return json({ error: "setup হয়নি" }, 409);
      const calc = await pbkdf2(String(body.password || ""), salt);
      if (!timingSafeEqual(calc, hash)) return json({ error: "password ভুল" }, 401);
      const cookie = await makeSession(db);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!(await isAuthed(request, db))) return json({ error: "login দরকার" }, 401);
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

      if (url.pathname === "/api/settings" && request.method === "POST") {
        const token = cap(body.bot_token || "", 200).trim();
        const chatId = cap(body.chat_id || "", 64).trim();
        if (token) {
          if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return json({ error: "bot token-এর format ঠিক নেই" }, 400);
          await setSetting(db, "bot_token", token);
        }
        if (chatId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId)) return json({ error: "chat ID-র format ঠিক নেই" }, 400);
        await setSetting(db, "chat_id", chatId);
        return json({ ok: true });
      }
      if (url.pathname === "/api/test" && request.method === "POST") {
        const botToken = await getSetting(db, "bot_token");
        const chatId = await getSetting(db, "chat_id");
        if (!botToken || !chatId) return json({ error: "আগে bot token আর chat ID Save করো" }, 400);
        try {
          await sendTelegram(botToken, chatId, "✅ <b>AdBlue Postback test</b>\nসব ঠিক আছে — conversion হলে এখানেই notification আসবে।");
          return json({ ok: true });
        } catch (e) {
          return json({ error: "Telegram error: " + cap(e.message, 160) }, 502);
        }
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

    return new Response(PAGE, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      },
    });
  },
};
