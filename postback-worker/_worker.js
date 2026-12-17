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
function escAttr(s) {
  return escHtml(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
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

function parseGoal(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : 1;
}
async function userProgress(db, s1) {
  const goal = parseGoal(await getSetting(db, "progress_goal"));
  if (!s1) return { completed: 0, goal, lastLeadId: "", lastLead: null };
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE lower(s1)=lower(?)`).bind(s1).first().catch(() => null);
  const last = await db.prepare(
    `SELECT lead_id, offer_name, payout, created_at FROM leads WHERE lower(s1)=lower(?) ORDER BY created_at DESC LIMIT 1`
  ).bind(s1).first().catch(() => null);
  let cutPercent = parseCutPercent(await getSetting(db, "cut_percent"));
  const user = await db.prepare(`SELECT cut_percent FROM users WHERE username_lower=?`)
    .bind(s1.toLowerCase()).first().catch(() => null);
  if (user) cutPercent = parseCutPercent(user.cut_percent);
  return {
    completed: row ? Number(row.c) || 0 : 0,
    goal,
    lastLeadId: last ? last.lead_id : "",
    lastLead: last ? {
      lead_id: last.lead_id,
      offer_name: cap(last.offer_name || "", 120),
      payout: Number(displayPayout(last.payout, cutPercent)).toFixed(2),
      created_at: last.created_at,
    } : null,
  };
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



// ---- AdBlue offer feed (keys entered by owner in /admin, server-side only) ----
const ADBLUE_FEED = "https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php";
function pickField(o, names) {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null && o[n] !== "") return o[n];
  return null;
}
function normalizeOffers(raw) {
  let list = Array.isArray(raw) ? raw : null;
  if (!list && raw && typeof raw === "object") {
    for (const k of ["offers", "data", "results", "items", "campaigns"])
      if (Array.isArray(raw[k])) { list = raw[k]; break; }
  }
  if (!list) return [];
  const out = [];
  for (const o of list.slice(0, 100)) {
    if (!o || typeof o !== "object") continue;
    const name = cap(pickField(o, ["anchor", "name", "title", "offer_name"]), 200);
    const link = cap(pickField(o, ["url", "link", "tracking_url", "click_url"]), 1000);
    if (!name || !/^https:\/\//i.test(link)) continue;
    let imgRaw = pickField(o, ["image","picture","icon","image_url","icon_url","creative","creative_url","thumbnail","thumb","logo","banner","imageUrl","iconUrl","picture_url","img","photo","cover"]);
    if (Array.isArray(imgRaw)) imgRaw = imgRaw[0];
    if (imgRaw && typeof imgRaw === "object") imgRaw = pickField(imgRaw, ["url","src","href","image"]);
    if (!imgRaw) { const arr = pickField(o, ["creatives","images","banners"]); const first = Array.isArray(arr) ? arr[0] : null;
      imgRaw = first && typeof first === "object" ? pickField(first, ["url","src","href","image"]) : first; }
    const img = cap(imgRaw, 800);
    out.push({
      name, link,
      payout: Math.max(0, Math.min(10000, parseFloat(pickField(o, ["payout", "amount", "reward", "price"])) || 0)),
      image: /^https:\/\//i.test(img) ? img : "",
      requirement: cap(pickField(o, ["conversion", "description", "requirements", "requirement"]), 1200),
      category: cap(pickField(o, ["category", "type"]) || "Offer", 40),
    });
  }
  return out;
}
async function fetchAdblueOffers(db, { s1 = "", s2 = "", ip = "", ua = "" } = {}) {
  const userId = ((await getSetting(db, "adblue_user_id")) || "").trim();
  const apiKey = ((await getSetting(db, "adblue_api_key")) || "").trim();
  if (!userId || !apiKey) return { configured: false, offers: [] };
  const params = new URLSearchParams({ user_id: userId, api_key: apiKey, s1, s2, ip, user_agent: ua });
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(`${ADBLUE_FEED}?${params}`, {
      headers: { accept: "application/json", "user-agent": ua || "GiftCash/1.0" }, signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return { configured: true, offers: [] };
    let text = await res.text();
    const j = text.match(/^[\w$.]+\((.*)\)\s*;?\s*$/s);
    if (j) text = j[1];
    return { configured: true, offers: normalizeOffers(JSON.parse(text)).slice(0, 50) };
  } catch { return { configured: true, offers: [] }; }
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
function landingPage(s1, s2, { offers = [], configured = false, offerUrl = "", cutPercent = 0, progress = null, ticker = [] } = {}) {
  const safeUser = /^[A-Za-z0-9_.-]{1,64}$/.test(s1 || "") ? s1 : "";
  const chip = safeUser ? `<div class="chip"><span class="dot"></span> Promoter: <b>${escHtml(safeUser)}</b></div>` : "";
  let progressCard = "";
  if (progress) {
    const done = Math.max(0, Number(progress.completed) || 0);
    const goal = Math.max(1, Number(progress.goal) || 1);
    const pct = Math.min(100, Math.round(done / goal * 100));
    progressCard = `<section class="progressCard" id="progressCard" data-completed="${done}" data-goal="${goal}" data-last="${escAttr(progress.lastLeadId || "")}" data-s1="${escAttr(safeUser)}">
<div class="progressTop"><span>🎯 Your progress</span><b id="progressText">${done}/${goal} offers completed</b></div>
<div class="bar"><div class="barFill" id="barFill" style="width:${pct}%"></div></div>
<div class="progressSub" id="progressSub">${done >= goal ? "✅ Goal complete — great job!" : "Complete " + (goal - done) + " more offer" + (goal - done === 1 ? "" : "s") + " to finish."}</div>
</section>`;
  }
  let tickerHtml = "";
  if (ticker.length) {
    const items = ticker.map(t => `<span class="tickItem"><span class="tickAvatar">${escHtml((t.user || "?").slice(0,1).toUpperCase())}</span><b>${escHtml(t.user || "Someone")}</b> completed <span class="tickOffer">${escHtml(t.offer || "an offer")}</span> <b class="tickAmt">+$${escHtml(t.amount)}</b></span>`).join('<span class="tickDot">•</span>');
    tickerHtml = `<section class="ticker" aria-label="Live completions"><span class="liveBadge"><span class="liveDot"></span>LIVE</span><div class="tickViewport"><div class="tickTrack">${items}<span class="tickDot">•</span>${items}<span class="tickDot">•</span></div></div></section>`;
  }
  let body;
  if (offers.length) {
    const rows = offers.map((o, i) => {
      const reward = o.payout > 0 ? "$" + Number(displayPayout(String(o.payout), cutPercent)).toFixed(2) : "Reward";
      const req = o.requirement || "Complete the offer steps to earn your reward.";
      let hue = 0; for (const ch of o.name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
      const cover = o.image
        ? `<img class="coverImg" src="${escAttr(o.image)}" alt="${escAttr(o.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('noImg');this.remove()">`
        : "";
      return `<button type="button" class="offer" data-i="${i}" data-name="${escAttr(o.name)}" data-req="${escAttr(req)}" data-reward="${escAttr(reward)}" data-link="${escAttr(o.link)}" data-img="${escAttr(o.image || "")}" data-cat="${escAttr(o.category || "Offer")}" data-hue="${hue}">
<span class="cover${o.image ? "" : " noImg"}" style="--h:${hue}">${cover}<span class="coverFallback" aria-hidden="true"><svg class="coverArt" viewBox="0 0 200 120" fill="none"><circle cx="168" cy="18" r="34" fill="rgba(255,255,255,.18)"/><circle cx="24" cy="108" r="26" fill="rgba(255,255,255,.14)"/><circle cx="150" cy="96" r="10" fill="rgba(255,255,255,.35)"/><path d="M20 92 Q60 40 100 74 T184 52" stroke="rgba(255,255,255,.45)" stroke-width="5" stroke-linecap="round"/></svg><span class="coverInitial">${escHtml(o.name.slice(0, 1).toUpperCase())}</span></span><span class="catChip">${escHtml(o.category || "Offer")}</span><span class="rewardBadge">${escHtml(reward)}</span></span>
<span class="obody"><span class="oname">${escHtml(o.name)}</span><span class="oreq">${escHtml(req)}</span><span class="oview">View requirement <span aria-hidden="true">→</span></span></span>
</button>`;
    }).join("\n");
    body = `<div class="listHead"><h2>Available offers</h2><span class="count">${offers.length} offers</span></div>
<div class="offers">${rows}</div>
<p class="note">Tap a card to see the full requirement. Rewards are credited after advertiser confirmation.</p>`;
  } else if (offerUrl) {
    body = `<a class="cta" href="${escAttr(offerUrl)}" rel="noopener">View Offers <span aria-hidden="true">→</span></a>`;
  } else if (configured) {
    body = `<div class="soon">No offers available right now for your country/device — please check back soon.</div>`;
  } else {
    body = `<div class="soon">Offers are being set up — please check back soon.</div>`;
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GiftCash — Earn Rewards</title>
<meta name="description" content="GiftCash — complete simple offers and earn rewards.">
<style>
*{box-sizing:border-box}html{background:#070d1d}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;min-height:100dvh;overflow-x:hidden;background:radial-gradient(900px 520px at 50% -220px,rgba(34,197,94,.20),transparent 65%),radial-gradient(800px 520px at 110% 30%,rgba(59,130,246,.16),transparent 65%),linear-gradient(180deg,#0b1734 0%,#070d1d 420px)}
.wrap{position:relative;max-width:1020px;margin:0 auto;padding:22px 16px 30px;min-height:100dvh;display:flex;flex-direction:column}
.wrap>footer{margin-top:auto;padding-top:30px}
nav{position:sticky;top:12px;z-index:60;display:flex;align-items:center;justify-content:flex-start;pointer-events:none}
nav .logo{pointer-events:auto;padding:7px 16px 7px 8px;border-radius:999px;background:rgba(10,20,44,.72);border:1px solid rgba(148,184,255,.35);box-shadow:0 14px 34px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.12);backdrop-filter:blur(10px);font-size:19px}
nav .logoMark{width:34px;height:34px;border-radius:11px}
.logo{display:flex;align-items:center;gap:10px;font-weight:900;font-size:23px;letter-spacing:.2px}
.logoMark{width:42px;height:42px;border-radius:13px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 10px 28px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.45)}
.logo .wordmark{white-space:nowrap}.logo .wordmark span{color:#4ade80}
.hero{text-align:center;padding:26px 6px 4px}
h1{font-size:clamp(30px,6vw,44px);line-height:1.08;margin:0 0 10px;font-weight:950}
h1 .grad{background:linear-gradient(90deg,#4ade80,#38bdf8,#c084fc);-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{max-width:560px;margin:0 auto;color:#b9c9ea;font-size:16px;line-height:1.6}
.chip{margin:16px auto 0;width:fit-content;max-width:100%;padding:8px 15px;border-radius:999px;background:rgba(15,28,56,.72);border:1px solid rgba(148,184,255,.35);color:#dbeafe;font-size:14px;overflow-wrap:anywhere}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 5px rgba(34,197,94,.18);margin-right:8px}
.cta{display:inline-block;margin-top:26px;padding:16px 36px;border-radius:16px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;font-size:18px;text-decoration:none;box-shadow:0 16px 36px rgba(34,197,94,.35)}
.soon{margin:24px auto 0;width:100%;max-width:560px;padding:20px 22px;border-radius:16px;background:rgba(15,28,56,.72);border:1px dashed rgba(148,184,255,.45);color:#c7d6f5;font-weight:700;text-align:center;line-height:1.55}
.progressCard{margin:24px auto 0;max-width:560px;background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(74,222,128,.35);border-radius:18px;padding:18px 20px;box-shadow:0 16px 36px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.08);text-align:left}
.progressTop{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:15px;font-weight:800;white-space:nowrap}
.progressTop b{color:#4ade80;white-space:nowrap}
.bar{height:14px;border-radius:999px;background:rgba(10,20,44,.8);border:1px solid rgba(148,184,255,.25);margin-top:13px;overflow:hidden}
.barFill{height:100%;border-radius:999px;background:repeating-linear-gradient(45deg,rgba(255,255,255,.22) 0 10px,transparent 10px 20px),linear-gradient(90deg,#22c55e,#38bdf8);box-shadow:0 0 18px rgba(34,197,94,.55);transition:width .8s ease}
.progressSub{margin-top:10px;color:#b9c9ea;font-size:13.5px}
.toast{position:fixed;top:16px;left:50%;transform:translate(-50%,-220%);opacity:0;visibility:hidden;z-index:80;width:min(92vw,460px);background:linear-gradient(135deg,#14532d,#166534);border:1px solid rgba(74,222,128,.65);color:#ecfdf5;border-radius:16px;padding:15px 18px;box-shadow:0 22px 50px rgba(0,0,0,.5);font-weight:800;text-align:center;transition:transform .45s cubic-bezier(.2,.9,.3,1.2),opacity .3s,visibility .3s;pointer-events:none}
.toast.show{transform:translate(-50%,0);opacity:1;visibility:visible}
.toast small{display:block;margin-top:4px;color:#bbf7d0;font-weight:700}
.ticker{display:flex;align-items:center;gap:12px;margin:22px auto 0;max-width:860px;background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(248,113,113,.4);border-radius:999px;padding:9px 16px 9px 10px;box-shadow:0 14px 32px rgba(0,0,0,.35);overflow:hidden}
.liveBadge{flex:0 0 auto;display:inline-flex;align-items:center;gap:7px;font-size:11.5px;font-weight:950;letter-spacing:.8px;color:#fff;background:linear-gradient(135deg,#ef4444,#dc2626);padding:7px 12px;border-radius:999px;box-shadow:0 8px 20px rgba(239,68,68,.45)}
.liveDot{width:8px;height:8px;border-radius:50%;background:#fff;animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.72)}}
.tickViewport{flex:1;min-width:0;overflow:hidden;mask-image:linear-gradient(90deg,transparent,#000 4%,#000 96%,transparent)}
.tickTrack{display:inline-flex;align-items:center;gap:16px;white-space:nowrap;animation:tickScroll 28s linear infinite;will-change:transform}
.ticker:hover .tickTrack{animation-play-state:paused}
@keyframes tickScroll{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.tickItem{display:inline-flex;align-items:center;gap:7px;font-size:13.5px;color:#c7d6f5}
.tickItem b{color:#fff}
.tickAvatar{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:950;color:#04160a;background:linear-gradient(135deg,#4ade80,#0ea5e9);flex:0 0 26px}
.tickOffer{color:#9db0d6;max-width:220px;overflow:hidden;text-overflow:ellipsis}
.tickAmt{color:#4ade80!important}
.tickDot{color:#4ade80}
.coverArt{position:absolute;inset:0;width:100%;height:100%}
.coverInitial{position:relative;z-index:1}
.listHead{display:flex;align-items:center;justify-content:space-between;margin:28px 2px 12px}
.listHead h2{margin:0;font-size:19px}
.count{font-size:12.5px;font-weight:800;color:#86efac;background:rgba(34,197,94,.14);border:1px solid rgba(74,222,128,.4);padding:4px 11px;border-radius:999px}
.offers{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
@media(min-width:760px){.offers{grid-template-columns:repeat(3,1fr);gap:18px}}
.offer{display:flex;flex-direction:column;width:100%;text-align:left;cursor:pointer;color:#eef4ff;font:inherit;padding:0;overflow:hidden;background:linear-gradient(180deg,rgba(26,44,82,.95),rgba(13,24,48,.95));border:1px solid rgba(148,184,255,.24);border-radius:20px;box-shadow:0 16px 34px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.08);transition:transform .15s,border-color .15s,box-shadow .15s}
.offer:hover{transform:translateY(-3px);border-color:rgba(74,222,128,.6);box-shadow:0 22px 44px rgba(0,0,0,.45),0 0 0 1px rgba(74,222,128,.25)}
.offer:active{transform:translateY(-1px) scale(.995)}
.cover{position:relative;display:block;aspect-ratio:16/10;overflow:hidden;background:linear-gradient(135deg,hsl(var(--h,150) 75% 32%),hsl(calc(var(--h,150) + 70) 80% 22%))}
.coverImg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.cover::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(3,7,18,.05) 40%,rgba(3,7,18,.55));pointer-events:none}
.coverFallback{display:none;position:absolute;inset:0;place-items:center}
.cover.noImg .coverFallback{display:grid}
.coverInitial{width:64px;height:64px;border-radius:20px;display:grid;place-items:center;font-size:30px;font-weight:950;color:#fff;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.4);box-shadow:0 14px 30px rgba(0,0,0,.35);backdrop-filter:blur(3px)}
.catChip{position:absolute;z-index:2;top:10px;left:10px;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:900;letter-spacing:.4px;text-transform:uppercase;color:#dbeafe;background:rgba(3,10,26,.68);border:1px solid rgba(148,184,255,.45);padding:5px 9px;border-radius:999px;backdrop-filter:blur(4px)}
.rewardBadge{position:absolute;z-index:2;right:10px;bottom:10px;font-weight:950;color:#04160a;background:linear-gradient(135deg,#4ade80,#22c55e);padding:7px 13px;border-radius:999px;font-size:15px;box-shadow:0 10px 24px rgba(34,197,94,.45)}
.obody{display:flex;flex-direction:column;gap:6px;padding:14px 15px 15px;flex:1}
.oname{font-weight:900;font-size:15.5px;line-height:1.35;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.7em}
.oreq{color:#9db0d6;font-size:13px;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.oview{margin-top:auto;padding-top:8px;color:#4ade80;font-weight:900;font-size:13.5px}
@media(max-width:400px){.offers{gap:10px}.obody{padding:11px 12px 12px}.oname{font-size:14px}.oreq{font-size:12px}.rewardBadge{font-size:13px;padding:6px 10px}}
.note{text-align:center;color:#8fa5cc;font-size:13px;margin-top:20px;line-height:1.65}
.warning{margin:30px auto 0;max-width:860px;background:linear-gradient(180deg,rgba(69,26,26,.55),rgba(40,16,20,.65));border:1px solid rgba(248,113,113,.55);border-radius:18px;padding:18px 20px;box-shadow:0 16px 36px rgba(0,0,0,.35)}
.warnHead{font-weight:950;font-size:16px;color:#fca5a5;margin-bottom:10px}
.warning ul{margin:0;padding-left:20px;color:#fecaca;font-size:14px;line-height:1.75}
.warning b{color:#fff}
.warning p{margin:11px 0 0;color:#fca5a5;font-size:13.5px;font-weight:700;line-height:1.6}
.steps{margin-top:34px}
.steps h2{text-align:center;font-size:19px;margin:0 0 14px}
.stepGrid{display:grid;grid-template-columns:1fr;gap:10px}
@media(min-width:640px){.stepGrid{grid-template-columns:repeat(3,1fr)}}
.step{background:linear-gradient(180deg,rgba(24,40,74,.88),rgba(13,24,48,.88));border:1px solid rgba(148,184,255,.2);border-radius:16px;padding:18px 16px;text-align:center}
.stepNum{width:38px;height:38px;margin:0 auto 10px;border-radius:50%;display:grid;place-items:center;font-weight:950;color:#04160a;background:linear-gradient(135deg,#4ade80,#0ea5e9)}
.step b{display:block;font-size:15px;margin-bottom:5px}
.step span{color:#9db0d6;font-size:13.5px;line-height:1.55}
footer{text-align:center;color:#647aa3;font-size:13px;margin-top:22px}
.overlay{position:fixed;inset:0;background:rgba(3,7,18,.72);backdrop-filter:blur(4px);display:none;align-items:flex-end;justify-content:center;z-index:50;padding:0}
.overlay.open{display:flex}
.sheet{background:linear-gradient(180deg,#16264a,#0d1832);border:1px solid rgba(148,184,255,.3);border-radius:22px 22px 0 0;width:100%;max-width:560px;padding:24px 22px 28px;box-shadow:0 -18px 50px rgba(0,0,0,.5);animation:up .22s ease}
@keyframes up{from{transform:translateY(36px);opacity:.4}to{transform:none;opacity:1}}
@media(min-width:640px){.overlay{align-items:center;padding:20px}.sheet{border-radius:22px}}
.popCover{position:relative;margin:-24px -22px 18px;aspect-ratio:16/8;overflow:hidden;border-radius:22px 22px 0 0;background:linear-gradient(135deg,hsl(var(--h,150) 75% 32%),hsl(calc(var(--h,150) + 70) 80% 22%))}
@media(min-width:640px){.popCover{border-radius:22px 22px 0 0}}
.popCover img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.popCover .coverFallback{display:none}
.popCover.noImg .coverFallback{display:grid}
.popCover::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,transparent 45%,rgba(10,18,38,.75))}
.popChips{position:absolute;z-index:2;left:16px;bottom:14px;display:flex;gap:8px;flex-wrap:wrap}
.popChips span{font-size:12px;font-weight:900;color:#ecfdf5;background:rgba(3,10,26,.7);border:1px solid rgba(74,222,128,.55);padding:6px 11px;border-radius:999px;backdrop-filter:blur(4px)}
.sheet{max-height:92dvh;overflow-y:auto}
.sheetTop{display:flex;align-items:flex-start;gap:12px}
.sheet h3{margin:0;font-size:20px;line-height:1.3;flex:1;overflow-wrap:anywhere}
.x{flex:0 0 auto;width:36px;height:36px;border-radius:50%;border:1px solid rgba(148,184,255,.35);background:rgba(15,28,56,.7);color:#dbeafe;font-size:18px;cursor:pointer}
.reqLabel{margin:18px 0 7px;font-size:12px;font-weight:900;letter-spacing:.7px;color:#86efac;text-transform:uppercase}
.reqText{color:#d7e3fa;font-size:15.5px;line-height:1.65;background:rgba(10,20,44,.65);border:1px solid rgba(148,184,255,.2);border-radius:14px;padding:14px 16px;overflow-wrap:anywhere}
.sheetReward{display:flex;align-items:center;justify-content:space-between;margin-top:16px;color:#b9c9ea;font-size:14px;font-weight:700}
.sheetReward b{font-size:21px;color:#4ade80}
.start{display:block;margin-top:18px;text-align:center;padding:16px;border-radius:15px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;font-size:17px;text-decoration:none;box-shadow:0 14px 32px rgba(34,197,94,.35)}
.sheetNote{text-align:center;color:#8fa5cc;font-size:12.5px;margin-top:13px;line-height:1.6}
</style></head><body><div class="wrap">
<nav><div class="logo"><div class="logoMark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div><span class="wordmark">Gift<span>Cash</span></span></div></nav>
<section class="hero">
<h1>Complete offers.<br><span class="grad">Earn real rewards.</span></h1>
<p class="lead">Pick an offer below, check its requirement, and finish the steps — rewards are tracked automatically under the promoter link.</p>
${chip}
${progressCard}
</section>
${tickerHtml}
${body}
<section class="warning"><div class="warnHead">⚠️ Warning — read before you start</div>
<ul>
<li><b>No VPN or proxy</b> — turn them off before opening any offer.</li>
<li><b>No bots or automation</b> — complete every step yourself, by hand.</li>
<li><b>One account only</b> — multiple accounts will be detected and rejected.</li>
<li><b>Each offer once</b> — do not complete the same offer multiple times.</li>
</ul>
<p>Breaking these rules can cancel your reward and block your promoter link.</p></section>
<section class="steps"><h2>How it works</h2><div class="stepGrid">
<div class="step"><div class="stepNum">1</div><b>Choose an offer</b><span>Pick any offer card above.</span></div>
<div class="step"><div class="stepNum">2</div><b>Finish the steps</b><span>Complete the requirement exactly as shown.</span></div>
<div class="step"><div class="stepNum">3</div><b>Get your reward</b><span>Your progress updates here automatically.</span></div>
</div></section>
<footer>© GiftCash</footer>
</div>
<div class="toast" id="toast" role="status"></div>
<div class="overlay" id="overlay" role="dialog" aria-modal="true" aria-labelledby="popName">
<div class="sheet">
<div class="popCover noImg" id="popCover"><span class="coverFallback" aria-hidden="true"><span class="coverInitial" id="popInitial">G</span></span><div class="popChips"><span id="popCat">Offer</span><span id="popRewardChip"></span></div></div>
<div class="sheetTop"><h3 id="popName"></h3><button type="button" class="x" id="popClose" aria-label="Close">×</button></div>
<div class="reqLabel">Requirement</div>
<div class="reqText" id="popReq"></div>
<div class="sheetReward"><span>Your reward</span><b id="popReward"></b></div>
<a class="start" id="popStart" href="#" target="_blank" rel="noopener">Start Offer →</a>
<div class="sheetNote">Complete the steps exactly as described so your reward can be verified.</div>
</div></div>
<script>
var overlay=document.getElementById('overlay');
function closePop(){overlay.classList.remove('open');document.body.style.overflow='';}
document.querySelectorAll('.offer').forEach(function(el){
  el.addEventListener('click',function(){
    document.getElementById('popName').textContent=el.dataset.name||'';
    document.getElementById('popReq').textContent=el.dataset.req||'';
    document.getElementById('popReward').textContent=el.dataset.reward||'';
    document.getElementById('popStart').href=el.dataset.link||'#';
    document.getElementById('popCat').textContent=el.dataset.cat||'Offer';
    document.getElementById('popRewardChip').textContent=el.dataset.reward||'';
    document.getElementById('popInitial').textContent=(el.dataset.name||'G').slice(0,1).toUpperCase();
    var cov=document.getElementById('popCover');
    cov.style.setProperty('--h',el.dataset.hue||150);
    var old=cov.querySelector('img');if(old)old.remove();
    cov.classList.add('noImg');
    if(el.dataset.img){var im=document.createElement('img');im.alt=el.dataset.name||'';im.referrerPolicy='no-referrer';im.onload=function(){cov.classList.remove('noImg');};im.onerror=function(){im.remove();cov.classList.add('noImg');};im.src=el.dataset.img;cov.insertBefore(im,cov.firstChild);}
    overlay.classList.add('open');document.body.style.overflow='hidden';
  });
});
document.getElementById('popClose').addEventListener('click',closePop);
overlay.addEventListener('click',function(e){if(e.target===overlay)closePop();});
document.addEventListener('keydown',function(e){if(e.key==='Escape')closePop();});
var pc=document.getElementById('progressCard');
if(pc&&pc.dataset.s1){
  var shownDone=Number(pc.dataset.completed||0), lastId=pc.dataset.last||'';
  var toast=document.getElementById('toast'), toastTimer=null;
  function showToast(title,sub){
    toast.innerHTML='';
    toast.appendChild(document.createTextNode(title));
    if(sub){var sm=document.createElement('small');sm.textContent=sub;toast.appendChild(sm);}
    toast.classList.add('show');
    clearTimeout(toastTimer);toastTimer=setTimeout(function(){toast.classList.remove('show');},6000);
  }
  function poll(){
    fetch('/api/progress?s1='+encodeURIComponent(new URLSearchParams(location.search).get('s1')||''),{headers:{accept:'application/json'}})
    .then(function(r){return r.json();}).then(function(d){
      if(!d||typeof d.completed!=='number')return;
      var goal=Math.max(1,d.goal||1);
      document.getElementById('progressText').textContent=d.completed+'/'+goal+' offers completed';
      document.getElementById('barFill').style.width=Math.min(100,Math.round(d.completed/goal*100))+'%';
      document.getElementById('progressSub').textContent=d.completed>=goal?'✅ Goal complete — great job!':'Complete '+(goal-d.completed)+' more offer'+(goal-d.completed===1?'':'s')+' to finish.';
      if(d.completed>shownDone&&d.last_lead&&d.last_lead.lead_id!==lastId){
        showToast('🎉 Offer completed! +$'+d.last_lead.payout,(d.last_lead.offer_name||'Reward')+' • '+d.completed+'/'+goal+' done');
      }
      shownDone=d.completed;if(d.last_lead)lastId=d.last_lead.lead_id;
    }).catch(function(){});
  }
  setInterval(poll,5000);
}
</script>
</body></html>`;
}

function maskToken(t){if(!t)return "";const a=t.slice(0,4),b=t.slice(-4);return a+"…"+"•".repeat(6)+"…"+b}
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GiftCash Admin — Promoters & Postback</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;background:#070d1d;min-height:100vh}
.bg{position:fixed;inset:0;background:radial-gradient(720px 420px at 12% -5%,rgba(34,197,94,.32),transparent 60%),radial-gradient(720px 460px at 92% 0%,rgba(59,130,246,.36),transparent 60%),radial-gradient(620px 520px at 50% 115%,rgba(168,85,247,.26),transparent 60%),linear-gradient(180deg,#0a1430,#070d1d 55%)}
.wrap{position:relative;max-width:860px;margin:0 auto;padding:22px 16px 52px}
header{display:flex;align-items:center;gap:13px;margin:6px 0 4px}
.logoMark{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 12px 30px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.45);flex:0 0 48px}
h1{font-size:25px;margin:0;line-height:1.15}h1 .wordmark{white-space:nowrap}h1 .wordmark span{color:#4ade80}
.sub{color:#9db0d6;font-size:14px;line-height:1.55}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:20px 0 4px}
.stat{background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(148,184,255,.22);border-radius:17px;padding:16px;box-shadow:0 14px 32px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.07)}
.stat small{display:block;color:#8fa5cc;font-size:11px;font-weight:900;letter-spacing:.6px;text-transform:uppercase;margin-bottom:7px}
.stat b{font-size:25px;line-height:1}.stat b.g{color:#4ade80}.stat b.b{color:#38bdf8}.stat b.p{color:#c084fc}
.card{background:linear-gradient(180deg,rgba(24,40,74,.9),rgba(13,24,48,.9));border:1px solid rgba(148,184,255,.22);border-radius:19px;padding:21px;margin:16px 0;box-shadow:0 18px 40px rgba(0,0,0,.34),inset 0 1px 0 rgba(255,255,255,.07)}
.cardHead{display:flex;align-items:center;gap:11px;margin-bottom:6px}
.cardHead .ic{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;flex:0 0 38px}
h2{font-size:17.5px;margin:0}
label{display:block;font-size:13px;color:#9db0d6;margin:15px 0 6px;font-weight:650}
input{width:100%;padding:12px 13px;border-radius:11px;border:1px solid #2c3d66;background:rgba(9,17,36,.85);color:#fff;font-size:15px;outline:none}
input:focus{border-color:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}
button{background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;border:0;border-radius:11px;padding:12px 18px;font-weight:850;font-size:15px;cursor:pointer;margin-top:16px;box-shadow:0 10px 24px rgba(34,197,94,.28)}
button.secondary{background:rgba(36,51,86,.9);color:#e8eefc;box-shadow:none;border:1px solid rgba(148,184,255,.25)}
button:active{transform:scale(.98)}
.row{display:flex;gap:10px;flex-wrap:wrap}.row button{flex:1}
.linkbox{background:rgba(9,17,36,.85);border:1px dashed #2c3d66;border-radius:12px;padding:13px;word-break:break-all;font-size:13px;line-height:1.65}
.msg{margin-top:12px;font-size:14px;min-height:20px}.ok{color:#4ade80}.err{color:#f87171}
.tableWrap{overflow-x:auto;margin-top:6px}
table{width:100%;border-collapse:collapse;font-size:13.5px;min-width:560px}
td,th{padding:10px 7px;border-bottom:1px solid rgba(148,184,255,.16);text-align:left;vertical-align:top}
th{color:#8fa5cc;font-size:11.5px;text-transform:uppercase;letter-spacing:.5px}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;background:#243356;font-size:12px;font-weight:700}
.hidden{display:none}
.sectionHead{display:flex;align-items:center;gap:12px;margin:30px 2px 2px}
.sectionNum{width:34px;height:34px;border-radius:11px;display:grid;place-items:center;font-weight:950;color:#04160a;background:linear-gradient(135deg,#4ade80,#0ea5e9);flex:0 0 34px}
.sectionHead h2{font-size:20px}
.sectionHead .sub{margin-top:2px}
.postbackCard{border-color:rgba(74,222,128,.55);box-shadow:0 18px 44px rgba(34,197,94,.16),inset 0 1px 0 rgba(255,255,255,.08)}
.postbackCard .linkbox{font-size:14.5px;padding:16px;border:1px solid rgba(74,222,128,.45);color:#bbf7d0}
.steps{font-size:14px;line-height:1.9;color:#c7d4f2;padding-left:20px}
code{background:rgba(9,17,36,.85);padding:2px 7px;border-radius:6px;word-break:break-all}
.check{display:flex;gap:9px;align-items:center}
.check input{width:auto;accent-color:#22c55e}
@media(max-width:680px){.stats{grid-template-columns:repeat(2,1fr)}}
</style></head><body><div class="bg"></div><div class="wrap">
<header>
<div class="logoMark"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div>
<div><h1><span class="wordmark">Gift<span>Cash</span></span> Admin</h1>
<div class="sub">Promoter model — create promoter links, set their cut %, offers show on their page, every lead lands in Telegram.</div></div>
</header>

<noscript><div class="card"><h2>JavaScript is off</h2><div class="sub">Turn JavaScript on in your browser to open the GiftCash admin.</div></div></noscript>
<div class="card" id="loadingCard">
  <h2 id="loadingTitle">Loading admin…</h2>
  <div class="sub" id="loadingMsg">Checking your login, one moment.</div>
  <button id="retryBtn" class="hidden">Try again</button>
</div>

<div class="card hidden" id="setupCard">
  <h2>First setup — set your password</h2>
  <div class="sub">You will use this password to open this page later. Minimum 8 characters.</div>
  <label>New password</label><input id="setupPw" type="password" autocomplete="new-password">
  <label>Repeat password</label><input id="setupPw2" type="password" autocomplete="new-password">
  <button id="setupBtn">Set password</button>
  <div class="msg" id="setupMsg"></div>
</div>

<div class="card hidden" id="loginCard">
  <h2>Welcome back</h2>
  <label>Password</label><input id="loginPw" type="password" autocomplete="current-password">
  <button id="loginBtn">Log in</button>
  <div class="msg" id="loginMsg"></div>
</div>

<div class="hidden" id="dash">
  <div class="stats">
    <div class="stat"><small>Promoters</small><b class="g" id="statPromoters">0</b></div>
    <div class="stat"><small>Total leads</small><b class="b" id="statLeads">0</b></div>
    <div class="stat"><small>Total payout</small><b class="p" id="statPayout">$0.00</b></div>
    <div class="stat"><small>Progress goal</small><b id="statGoal">1</b></div>
  </div>

  <div class="card postbackCard">
    <div class="cardHead"><div class="ic" style="background:rgba(74,222,128,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></div><h2>Postback URL — paste this in your network</h2></div>
    <div class="linkbox" id="postbackLink">…</div>
    <div class="row">
      <button id="copyBtn">Copy link</button>
      <button id="regenBtn" class="secondary">Generate new secret</button>
    </div>
    <div class="msg" id="copyMsg"></div>
    <ol class="steps">
      <li>Go to your network dashboard → Postback settings</li>
      <li>Paste the full link above and Save</li>
      <li>Promoter name arrives as <code>s1</code> and shows in the Telegram notification</li>
    </ol>
  </div>

  <div class="sectionHead"><div class="sectionNum">1</div><div><h2>API &amp; Offers</h2><div class="sub">Offer source and what visitors see on the landing page.</div></div></div>
  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(192,132,252,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#c084fc" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/></svg></div><h2>API &amp; offer display</h2></div>
    <label>AdBlue User ID (Profile ID) <span class="badge" id="adblueIdBadge">not set</span></label>
    <input id="adblueUserId" placeholder="811786" autocomplete="off">
    <label>AdBlue Offers API key <span class="badge" id="adblueKeyBadge">not set</span></label>
    <input id="adblueApiKey" type="password" placeholder="Paste the purple Offers key (leave empty to keep the saved key)" autocomplete="off">
    <div class="sub">With both set, promoter pages show the live AdBlue offer list — tap an offer to see its requirement. The promoter name travels as <code>s1</code>, so leads come back under that name.</div>
    <label>Fallback offer link <span class="badge" id="offerBadge">not set</span></label>
    <input id="offerLink" placeholder="https://your-offer-link.example/?s1={s1}" autocomplete="off">
    <div class="sub">Optional button shown only when the offer list is empty. Put <code>{s1}</code> where the promoter name should go.</div>
    <label>Progress goal — offers to complete <span class="badge" id="goalBadge">1</span></label>
    <input id="progressGoal" type="number" min="1" max="100" step="1" placeholder="1" autocomplete="off">
    <div class="sub">Shown at the top of each promoter link, like <code>0/1 offers completed</code>. When a lead completes, progress updates live and a celebration floats up at the top.</div>
    <div class="row">
      <button id="saveBtn">Save all settings</button>
      <button id="testBtn" class="secondary">Send test message</button>
    </div>
    <div class="msg" id="saveMsg"></div>
  </div>

  <div class="sectionHead"><div class="sectionNum">2</div><div><h2>Cut Ratio &amp; Promoter Links</h2><div class="sub">Create promoter links, set each cut %, leads arrive in Telegram.</div></div></div>
  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(34,197,94,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg></div><h2>Promoters &amp; their links</h2></div>
    <div class="sub">Add a promoter with their own cut % — their link is generated instantly. They share it, offers complete under their name, and Telegram shows the amount after their cut. Example: promoter <code>rahim</code>, cut 50, link <code>giftcash.fun/?s1=rahim</code> — a $1.00 lead shows User: rahim, Payout: $0.50. Anyone not in this list uses the general Cut %.</div>
    <label>Promoter username / code</label>
    <input id="newUsername" placeholder="rahim" autocomplete="off">
    <label>Their cut %</label>
    <input id="newUserCut" type="number" min="0" max="100" step="any" placeholder="50" autocomplete="off">
    <div class="row"><button id="addUserBtn">Add / update promoter</button></div>
    <div class="msg" id="userMsg"></div>
    <div id="users" class="tableWrap"><span class="sub">No promoters yet.</span></div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(56,189,248,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/></svg></div><h2>Cut ratio &amp; Telegram</h2></div>
    <div class="sub">Get a bot token from BotFather, make the bot an admin of your channel/group, or enter your own chat ID. Secrets are never shown again after saving.</div>
    <label>Bot token <span class="badge" id="tokenBadge">not set</span></label>
    <input id="botToken" type="password" placeholder="123456:ABC... (leave empty to keep the saved token)" autocomplete="off">
    <label>Chat ID (your bot chat / group) <span class="badge" id="chatBadge">not set</span></label>
    <input id="chatId" placeholder="123456789 or -1001234567890" autocomplete="off">
    <label class="check"><input type="checkbox" id="sendChat" checked> Send leads to chat</label>
    <label>Channel ID (optional) <span class="badge" id="channelBadge">not set</span></label>
    <input id="channelId" placeholder="-1001234567890 or @channelname" autocomplete="off">
    <label class="check"><input type="checkbox" id="sendChannel" checked> Send leads to channel</label>
    <div class="sub">For a channel: add the bot as channel admin first, then enter the channel ID or @username.</div>
    <label>General Cut % — payout shown in Telegram <span class="badge" id="cutBadge">full payout</span></label>
    <input id="cutPercent" type="number" min="0" max="100" step="any" placeholder="0" autocomplete="off">
    <div class="sub">0 = show the full payout. Cut 50 means a $1.00 lead shows $0.50 in Telegram. The real payout is still saved in Recent leads.</div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(56,189,248,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-6 4 3 5-8"/></svg></div><h2>Recent leads</h2></div>
    <div id="leads" class="tableWrap"><span class="sub">No leads yet.</span></div>
    <div class="row"><button id="logoutBtn" class="secondary">Logout</button></div>
  </div>
</div>
</div>
<script>
const $=id=>document.getElementById(id);
async function api(path,opts={}){const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),15000);try{const r=await fetch(path,{headers:{'content-type':'application/json'},signal:ctl.signal,...opts});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('HTTP '+r.status));return d}catch(e){throw new Error(e&&e.name==='AbortError'?'Connection timed out — check your internet and tap Try again.':(e.message||'Connection failed — tap Try again.'))}finally{clearTimeout(timer)}}
function show(id){['loadingCard','setupCard','loginCard','dash'].forEach(x=>$(x).classList.toggle('hidden',x!==id))}
async function load(){
  show('loadingCard');$('loadingTitle').textContent='Loading admin…';$('loadingMsg').textContent='Checking your login, one moment.';$('retryBtn').classList.add('hidden');
  let s;
  try{s=await api('/api/state')}catch(e){
    show('loadingCard');$('loadingTitle').textContent='Could not load admin';
    $('loadingMsg').innerHTML='<span class="err">'+esc(e.message)+'</span><br>If this keeps happening, open <b>www.giftcash.fun/admin</b> instead.';
    $('retryBtn').classList.remove('hidden');return;
  }
  if(!s.setup_done){show('setupCard');return}
  if(!s.authed){show('loginCard');return}
  show('dash');
  $('statPromoters').textContent=(s.users||[]).length;
  $('statLeads').textContent=s.total_leads||0;
  $('statPayout').textContent='$'+Number(s.total_payout||0).toFixed(2);
  $('statGoal').textContent=s.progress_goal||1;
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
  $('adblueUserId').value=s.adblue_user_id||'';
  $('adblueIdBadge').textContent=s.adblue_user_id?('User ID saved ✓ '+s.adblue_user_id):'not set';
  $('adblueIdBadge').style.background=s.adblue_user_id?'#14532d':'#243356';
  $('adblueKeyBadge').textContent=s.adblue_key_set?('Offers key saved ✓ '+s.adblue_key_masked):'not set';
  $('adblueKeyBadge').style.background=s.adblue_key_set?'#14532d':'#243356';
  $('progressGoal').value=s.progress_goal||1;
  $('goalBadge').textContent='Goal saved ✓ '+(s.progress_goal||1);
  $('goalBadge').style.background='#14532d';
  if(s.users&&s.users.length){
    $('users').innerHTML='<table><tr><th>Promoter</th><th>Cut %</th><th>Leads</th><th>Earned</th><th>Promoter link</th><th></th></tr>'+
      s.users.map(u=>{const link='https://giftcash.fun/?s1='+encodeURIComponent(u.username);const earned=u.cut_percent?(u.total_payout*u.cut_percent/100):u.total_payout;return '<tr><td>'+esc(u.username)+'</td><td>'+esc(u.cut_percent)+'%</td><td>'+esc(u.leads||0)+'</td><td>$'+Number(earned||0).toFixed(2)+'</td><td><code style="word-break:break-all">'+esc(link)+'</code><br><button class="secondary" style="margin:6px 0 0;padding:6px 10px" data-copy-user="'+esc(u.username)+'">Copy link</button></td><td><button class="secondary" style="margin:0;padding:6px 10px" data-del-user="'+esc(u.username)+'">Delete</button></td></tr>'}).join('')+'</table>';
  } else $('users').innerHTML='<span class="sub">No promoters yet — add your first promoter above.</span>';
  if(s.leads&&s.leads.length){
    $('leads').innerHTML='<table><tr><th>Offer</th><th>Promoter</th><th>Payout</th><th>Country</th><th>Telegram</th></tr>'+
      s.leads.map(l=>'<tr><td>'+esc(l.offer_name||l.offer_id||'-')+'<br><span class="sub">#'+esc(l.lead_id)+'</span></td><td>'+esc(l.s1||'-')+'</td><td>$'+esc(l.payout||'0')+'</td><td>'+esc(l.country_code||'-')+'</td><td>'+esc(l.telegram_status||'-')+'</td></tr>').join('')+'</table>';
  }
}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
$('setupBtn').onclick=async()=>{try{
  if($('setupPw').value!==$('setupPw2').value)throw new Error('Passwords do not match');
  await api('/api/setup',{method:'POST',body:JSON.stringify({password:$('setupPw').value})});load();
}catch(e){$('setupMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('loginBtn').onclick=async()=>{try{
  await api('/api/login',{method:'POST',body:JSON.stringify({password:$('loginPw').value})});load();
}catch(e){$('loginMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('saveBtn').onclick=async()=>{try{
  await api('/api/settings',{method:'POST',body:JSON.stringify({bot_token:$('botToken').value.trim(),chat_id:$('chatId').value.trim(),channel_id:$('channelId').value.trim(),send_to_chat:$('sendChat').checked,send_to_channel:$('sendChannel').checked,cut_percent:Number($('cutPercent').value||0),offer_link:$('offerLink').value.trim(),adblue_user_id:$('adblueUserId').value.trim(),adblue_api_key:$('adblueApiKey').value.trim(),progress_goal:Number($('progressGoal').value||1)})});
  $('botToken').value='';$('adblueApiKey').value='';$('saveMsg').innerHTML='<span class="ok">Saved ✓</span>';load();
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('testBtn').onclick=async()=>{try{
  const d=await api('/api/test',{method:'POST',body:'{}'});$('saveMsg').innerHTML='<span class="ok">Test sent ✓ '+esc(JSON.stringify(d.results||{}))+'</span>';
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('addUserBtn').onclick=async()=>{try{
  await api('/api/users',{method:'POST',body:JSON.stringify({username:$('newUsername').value.trim(),cut_percent:Number($('newUserCut').value||0)})});
  $('newUsername').value='';$('newUserCut').value='';$('userMsg').innerHTML='<span class="ok">Promoter saved ✓ link is ready below</span>';load();
}catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
window.copyUserLink=async(username)=>{await navigator.clipboard.writeText('https://giftcash.fun/?s1='+encodeURIComponent(username));
  $('userMsg').innerHTML='<span class="ok">Link copied ✓ https://giftcash.fun/?s1='+esc(username)+'</span>'};
window.delUser=async(username)=>{if(!confirm('Delete user '+username+'?'))return;
  try{await api('/api/users/delete',{method:'POST',body:JSON.stringify({username})});load();}
  catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('users').addEventListener('click',e=>{const c=e.target.closest('[data-copy-user]');if(c){copyUserLink(c.dataset.copyUser);return}const d=e.target.closest('[data-del-user]');if(d)delUser(d.dataset.delUser)});
$('copyBtn').onclick=async()=>{await navigator.clipboard.writeText($('postbackLink').textContent);
  $('copyMsg').innerHTML='<span class="ok">Copied ✓</span>'};
$('regenBtn').onclick=async()=>{if(!confirm('A new secret will break the old link. Are you sure?'))return;
  await api('/api/regen',{method:'POST',body:'{}'});load()};
$('logoutBtn').onclick=async()=>{await api('/api/logout',{method:'POST',body:'{}'});load()};
$('retryBtn').onclick=()=>load();
$('loginPw').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click()});
$('setupPw2').addEventListener('keydown',e=>{if(e.key==='Enter')$('setupBtn').click()});
load();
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

    if (url.pathname === "/api/progress" && request.method === "GET") {
      if (!(await rateLimit(db, `progress:${ip}`, 120))) return json({ error: "rate limited" }, 429);
      const s1 = cap(url.searchParams.get("s1") || "", 64);
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(s1)) return json({ completed: 0, goal: parseGoal(await getSetting(db, "progress_goal")), last_lead: null });
      const prog = await userProgress(db, s1);
      return json({ completed: prog.completed, goal: prog.goal, last_lead: prog.lastLead });
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
      const pwHash = await getSetting(db, "pw_hash");
      if (!pwHash) return json({ setup_done: false, authed: false });
      if (!(await isAuthed(request, db))) return json({ setup_done: true, authed: false });
      const secret = await getSetting(db, "postback_secret");
      const tpl = "source={source}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&ip={ip}&status={status}&unix={unix}&s1={s1}&s2={s2}&lead_id={lead_id}&click_id={click_id}&country_code={country_code}";
      const { results } = await db.prepare(
        `SELECT lead_id,offer_id,offer_name,payout,country_code,s1,telegram_status,created_at FROM leads ORDER BY created_at DESC LIMIT 20`
      ).all();
      const usersRes = await db.prepare(
        `SELECT username, cut_percent FROM users ORDER BY username_lower ASC`
      ).all().catch(() => ({ results: [] }));
      const statsRes = await db.prepare(
        `SELECT lower(s1) AS u, COUNT(*) AS c, COALESCE(SUM(CAST(payout AS REAL)),0) AS total FROM leads WHERE s1<>'' GROUP BY lower(s1)`
      ).all().catch(() => ({ results: [] }));
      const totalsRow = await db.prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(CAST(payout AS REAL)),0) AS total FROM leads`
      ).first().catch(() => null);
      const stats = {};
      for (const r of statsRes.results || []) stats[r.u] = { leads: Number(r.c) || 0, total_payout: Number(r.total) || 0 };
      const users = (usersRes.results || []).map((u) => ({
        ...u,
        leads: stats[String(u.username).toLowerCase()]?.leads || 0,
        total_payout: stats[String(u.username).toLowerCase()]?.total_payout || 0,
      }));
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
        adblue_user_id: (await getSetting(db, "adblue_user_id")) || "",
        adblue_key_set: !!(await getSetting(db, "adblue_api_key")),
        adblue_key_masked: maskToken(await getSetting(db, "adblue_api_key")),
        progress_goal: parseGoal(await getSetting(db, "progress_goal")),
        total_leads: totalsRow ? Number(totalsRow.c) || 0 : 0,
        total_payout: totalsRow ? Number(totalsRow.total) || 0 : 0,
        postback_url: `${url.origin}/postback?secret=${secret}&${tpl}`,
        users,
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
        let adblueUserId = null;
        if (body.adblue_user_id !== undefined) {
          adblueUserId = cap(body.adblue_user_id || "", 32).trim();
          if (adblueUserId && !/^[A-Za-z0-9_-]{1,32}$/.test(adblueUserId))
            return json({ error: "AdBlue User ID format is not valid" }, 400);
        }
        const adblueApiKey = cap(body.adblue_api_key || "", 500).trim();
        let progressGoal = null;
        if (body.progress_goal !== undefined && body.progress_goal !== null && body.progress_goal !== "") {
          progressGoal = Number(body.progress_goal);
          if (!Number.isInteger(progressGoal) || progressGoal < 1 || progressGoal > 100)
            return json({ error: "Progress goal must be a whole number between 1 and 100" }, 400);
        }
        await setSetting(db, "chat_id", chatId);
        await setSetting(db, "channel_id", channelId);
        await setSetting(db, "send_to_chat", body.send_to_chat === false ? "0" : "1");
        await setSetting(db, "send_to_channel", body.send_to_channel === false ? "0" : "1");
        if (cutPercent !== null) await setSetting(db, "cut_percent", String(cutPercent));
        if (offerLink !== null) await setSetting(db, "offer_link", offerLink);
        if (adblueUserId !== null) await setSetting(db, "adblue_user_id", adblueUserId);
        if (adblueApiKey) await setSetting(db, "adblue_api_key", adblueApiKey);
        if (progressGoal !== null) await setSetting(db, "progress_goal", String(progressGoal));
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
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src https: data:; base-uri 'none'; form-action 'self'",
    };
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const s1 = cap(url.searchParams.get("s1") || "", 64);
      const s2 = cap(url.searchParams.get("s2") || "", 64);
      let cutPercent = parseCutPercent(await getSetting(db, "cut_percent"));
      if (s1) {
        const user = await db.prepare(`SELECT cut_percent FROM users WHERE username_lower=?`)
          .bind(s1.toLowerCase()).first().catch(() => null);
        if (user) cutPercent = parseCutPercent(user.cut_percent);
      }
      let feed = { configured: false, offers: [] };
      if (await rateLimit(db, `feed:${ip}`, 60)) {
        feed = await fetchAdblueOffers(db, {
          s1, s2,
          ip: request.headers.get("cf-connecting-ip") || "",
          ua: cap(request.headers.get("user-agent") || "", 300),
        });
      } else {
        feed.configured = !!((await getSetting(db, "adblue_user_id")) && (await getSetting(db, "adblue_api_key")));
      }
      const offerUrl = feed.offers.length ? "" : buildOfferUrl(await getSetting(db, "offer_link"), s1, s2);
      const progress = await userProgress(db, /^[A-Za-z0-9_.-]{1,64}$/.test(s1) ? s1 : "");
      let ticker = [];
      try {
        const rows = await db.prepare(`SELECT l.s1 AS s1, l.offer_name AS offer_name, l.payout AS payout, u.cut_percent AS cut_percent FROM leads l LEFT JOIN users u ON u.username_lower = lower(l.s1) ORDER BY l.created_at DESC LIMIT 12`).all();
        ticker = (rows.results || []).map(r => ({
          user: cap(r.s1 || "Someone", 32),
          offer: cap(r.offer_name || "an offer", 60),
          amount: displayPayout(r.payout || "0", r.cut_percent === null || r.cut_percent === undefined ? 0 : parseCutPercent(r.cut_percent)),
        }));
      } catch {}
      return new Response(landingPage(s1, s2, { offers: feed.offers, configured: feed.configured, offerUrl, cutPercent, progress, ticker }), { headers: htmlHeaders });
    }
    if (url.pathname === "/admin" || url.pathname === "/login") {
      return new Response(PAGE, { headers: htmlHeaders });
    }
    return new Response("not found", { status: 404, headers: { "x-content-type-options": "nosniff" } });
  },
};
