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
    db.prepare(`CREATE TABLE IF NOT EXISTS clicks (
      token TEXT PRIMARY KEY, link TEXT NOT NULL, offer_name TEXT,
      s1 TEXT, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS withdrawals (
      id TEXT PRIMARY KEY, username_lower TEXT NOT NULL, username TEXT NOT NULL,
      amount REAL NOT NULL, ltc_address TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, decided_at INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS promoter_sessions (
      token_hash TEXT PRIMARY KEY, username_lower TEXT NOT NULL, exp INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS promo_links (
      token TEXT PRIMARY KEY, username_lower TEXT NOT NULL,
      margin_percent REAL NOT NULL DEFAULT 50, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS ip_checks (
      ip_hash TEXT PRIMARY KEY, status TEXT NOT NULL, kind TEXT, detail TEXT,
      exp INTEGER NOT NULL, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS shield_passes (
      token_hash TEXT PRIMARY KEY, click_token TEXT NOT NULL, ip_hash TEXT, ua_hash TEXT,
      fp_hash TEXT, exp INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS presence (k TEXT PRIMARY KEY, kind TEXT, username TEXT, country TEXT, device TEXT, page TEXT, last_seen INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS shield_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ip_hash TEXT, fp_hash TEXT, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS offer_clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, promoter TEXT, link_label TEXT,
      offer_name TEXT, country TEXT, device TEXT, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS postback_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, result TEXT, http_status INTEGER,
      lead_id TEXT, offer_name TEXT, payout TEXT, s1 TEXT, ip TEXT,
      detail TEXT, created_at INTEGER NOT NULL)`),
  ]);
}
async function ensureAccountColumns(db) {
  for (const col of ["pw_salt TEXT", "pw_hash TEXT", "margin_percent REAL DEFAULT 50", "ltc_address TEXT", "binance_uid TEXT", "cut_override REAL"]) {
    try { await db.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run(); } catch {}
  }
  for (const [table,col] of [["leads","visitor_key TEXT"],["leads","credited INTEGER DEFAULT 1"],["clicks","visitor_key TEXT"],
      ["withdrawals","ltc_rate REAL"],["withdrawals","ltc_amount REAL"],["withdrawals","coins INTEGER"],["withdrawals","method TEXT DEFAULT 'ltc'"],["withdrawals","binance_uid TEXT"],["promo_links","name TEXT"],
      ["promo_links","short_code TEXT"],["promo_links","kind TEXT DEFAULT 'promote'"],
      ["leads","promoter_share REAL"],["leads","visitor_share REAL"],["leads","pool_amount REAL"],["leads","kind_snapshot TEXT"],["leads","bonus_amount REAL"],["leads","bonus_percent REAL"],["leads","global_percent REAL"],["leads","global_pool_amount REAL"],["shield_attempts","visitor_key TEXT"],["shield_attempts","score INTEGER"],["shield_attempts","verdict TEXT"],["shield_attempts","reasons TEXT"]]) {
    try { await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col}`).run(); } catch {}
  }
  // Visitor cap is now max N credited offers (Admin setting, default 2):
  // the old one-credit unique index must go, count is enforced in postback.
  try { await db.prepare(`DROP INDEX IF EXISTS leads_one_credit_per_visitor`).run(); } catch {}
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS leads_visitor_credited ON leads(visitor_key, credited)`).run(); } catch {}
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS leads_ip_credited ON leads(ip, credited)`).run(); } catch {}
  // One pending cashout per identity — atomic double-cashout guard.
  try { await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_one_pending ON withdrawals(username_lower) WHERE status='pending'`).run(); } catch {}
  try { await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS promo_links_short_code ON promo_links(short_code) WHERE short_code IS NOT NULL`).run(); } catch {}
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS offer_clicks_created ON offer_clicks(created_at)`).run();
  try { await db.prepare(`CREATE INDEX IF NOT EXISTS postback_attempts_created ON postback_attempts(created_at)`).run(); } catch {} } catch {}
}
function deviceOf(ua, platform, mobile){
  ua=String(ua||""); platform=String(platform||"").replace(/"/g,"").trim();
  const isMobile = mobile===true || String(mobile||"")==="?1" || /Mobile|iPhone|iPod/i.test(ua);
  if(/iPad/i.test(ua))return "iPad";
  if(/iPhone|iPod|CPU iPhone OS|CriOS|FxiOS|EdgiOS/i.test(ua))return "iPhone";
  if(/Android/i.test(ua))return /Mobile/i.test(ua)?"Android phone":"Android tablet";
  if(/HarmonyOS|HUAWEI|HONOR/i.test(ua))return isMobile?"Android phone":"Android tablet";
  if(/^Android$/i.test(platform))return isMobile?"Android phone":"Android tablet";
  if(/^iOS$/i.test(platform))return "iPhone";
  if(/CrOS/i.test(ua)||/^Chrome OS$/i.test(platform))return "Chromebook";
  if(/Windows/i.test(ua)||/^Windows$/i.test(platform))return "Windows PC";
  if(/Macintosh|Mac OS X/i.test(ua)||/^macOS$/i.test(platform))return "Mac";
  if(/Linux|X11/i.test(ua)||/^Linux$/i.test(platform))return "Linux PC";
  if(isMobile)return "Mobile";
  return "Unknown device";
}
function deviceOfRequest(request){
  return deviceOf(request.headers.get("user-agent"),
    request.headers.get("sec-ch-ua-platform"),
    request.headers.get("sec-ch-ua-mobile"));
}
async function recordOfferClick(db, s1, offerName, request){
  try{
    let promoter="Admin/direct", linkLabel="Direct";
    const tok=String(s1||"").startsWith("gc_")?String(s1).slice(3):"";
    if(tok){
      const pl=await db.prepare(`SELECT username_lower, name, kind FROM promo_links WHERE token=?`).bind(tok).first().catch(()=>null);
      if(pl){promoter=pl.username_lower;linkLabel=pl.kind==="own"?"My Link":(pl.name||"Promote link");}
    }else if(s1){promoter=String(s1);linkLabel="Direct s1";}
    const country=(request.cf&&request.cf.country)||request.headers.get("cf-ipcountry")||"";
    await db.prepare(`INSERT INTO offer_clicks(promoter,link_label,offer_name,country,device,created_at) VALUES(?,?,?,?,?,?)`)
      .bind(cap(promoter,64),cap(linkLabel,80),cap(offerName||"Offer",200),cap(country,8),deviceOfRequest(request),Date.now()).run();
  }catch{}
}
async function clickStats(db){
  const now=Date.now(), H=3600*1000;
  const todayStart=Math.floor((now+6*H)/(24*H))*(24*H)-6*H; // Asia/Dhaka day
  const weekStart=todayStart-6*24*H;
  const q=async(sql,...a)=>(await db.prepare(sql).bind(...a).all().catch(()=>({results:[]}))).results||[];
  const [totals,byPromoter,byOffer]=await Promise.all([
    q(`SELECT SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS today, COUNT(*) AS week FROM offer_clicks WHERE created_at>=?`,todayStart,weekStart),
    q(`SELECT promoter, link_label, SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS today, COUNT(*) AS week FROM offer_clicks WHERE created_at>=? GROUP BY promoter, link_label ORDER BY week DESC LIMIT 20`,todayStart,weekStart),
    q(`SELECT offer_name, SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS today, COUNT(*) AS week FROM offer_clicks WHERE created_at>=? GROUP BY offer_name ORDER BY week DESC LIMIT 15`,todayStart,weekStart),
  ]);
  const t=totals[0]||{};
  return {today:Number(t.today)||0,last7:Number(t.week)||0,
    by_promoter:byPromoter.map(r=>({promoter:r.promoter||"Admin/direct",link:r.link_label||"Direct",today:Number(r.today)||0,last7:Number(r.week)||0})),
    by_offer:byOffer.map(r=>({offer:r.offer_name||"Offer",today:Number(r.today)||0,last7:Number(r.week)||0}))};
}
async function recordPresence(db,k,kind,username,country,device,page){
  try{await db.prepare(`INSERT INTO presence(k,kind,username,country,device,page,last_seen) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(k) DO UPDATE SET kind=excluded.kind,username=excluded.username,country=excluded.country,device=excluded.device,page=excluded.page,last_seen=excluded.last_seen`)
    .bind(k,kind,username||"",country||"",device||"",page||"",Date.now()).run();}catch{}
}
async function promoterFromCookie(request, db) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)gc_promoter=([^;]+)/);
  if (!m) return null;
  const hash = await sha256hex(m[1]);
  const row = await db.prepare(`SELECT s.username_lower AS username_lower, s.exp AS exp,
      u.username AS username, u.cut_percent AS cut_percent, u.margin_percent AS margin_percent,
      u.ltc_address AS ltc_address, u.binance_uid AS binance_uid, u.created_at AS created_at, u.cut_override AS cut_override
    FROM promoter_sessions s JOIN users u ON u.username_lower = s.username_lower
    WHERE s.token_hash=?`).bind(hash).first().catch(() => null);
  if (!row || Date.now() > Number(row.exp)) return null;
  return { username: row.username, username_lower: row.username_lower, cut_percent: row.cut_percent, margin_percent: parseMargin(row.margin_percent), ltc_address: row.ltc_address || "", binance_uid: row.binance_uid || "", created_at: Number(row.created_at) || 0, cut_override: row.cut_override ?? null };
}
async function makePromoterSession(db, usernameLower) {
  const token = randToken(32);
  const hash = await sha256hex(token);
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  await db.prepare(`INSERT INTO promoter_sessions(token_hash,username_lower,exp) VALUES(?,?,?)`)
    .bind(hash, usernameLower, exp).run();
  return `gc_promoter=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`;
}
// Settings preload (one query, 30s per isolate): a page reads many settings,
// each used to be its own D1 round trip. Balance/lead data is NEVER cached.
// Admin session setting bypasses cache so logout/login state is always fresh.
let settingsCache = { at: 0, map: null, promise: null };
async function loadSettings(db) {
  if (settingsCache.map && Date.now() - settingsCache.at < 30000) return settingsCache.map;
  if (settingsCache.promise) return settingsCache.promise;
  settingsCache.promise = (async () => {
    try {
      const res = await db.prepare(`SELECT k, v FROM settings`).all();
      const map = new Map((res.results || []).map((r) => [r.k, r.v]));
      settingsCache = { at: Date.now(), map, promise: null };
      return map;
    } catch {
      settingsCache.promise = null;
      return settingsCache.map || new Map();
    }
  })();
  return settingsCache.promise;
}
async function getSetting(db, k) {
  if (k === "session" || k === "cut_percent" || k === "cut_default_30_migrated") {
    const row = await db.prepare(`SELECT v FROM settings WHERE k=?`).bind(k).first().catch(() => null);
    return row ? row.v : null;
  }
  const map = await loadSettings(db);
  return map.has(k) ? map.get(k) : null;
}
async function setSetting(db, k, v) {
  await db.prepare(`INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).bind(k, v).run();
  if (settingsCache.map) settingsCache.map.set(k, v);
}
async function rateLimit(db, key, limit) {
  const minute = Math.floor(Date.now() / 60000);
  const bucket = `${key}:${minute}`;
  const row = await db.prepare(`INSERT INTO rate(bucket,count) VALUES(?,1)
    ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count`).bind(bucket).first().catch(() => null);
  const count = row ? Number(row.count) || 1 : 1;
  if (Math.random() < 0.02) {
    await db.prepare(`DELETE FROM rate WHERE bucket LIKE ? AND bucket < ?`).bind(`${key}:%`, `${key}:${minute - 5}`).run().catch(() => {});
  }
  return count <= limit;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "strict-transport-security": "max-age=31536000; includeSubDomains", ...extraHeaders },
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
// Cut model (Pobitra, 2026-12-22): ONE big Admin margin for everyone.
// Default: promoter gets 30% of gross (the pool), Admin keeps 70%.
// Stored cut_percent = promoter pool %; unset/0 = default 30, never 100.
// $10 offer -> $3.00 shown/credited pool. Admin sets X% = promoter gets X%.
// A per-user cut_override (set in Admin user list) beats the global.
const DEFAULT_PROMOTER_PERCENT = 30;
function effectivePoolPercent(v) { return parseCutPercent(v) || DEFAULT_PROMOTER_PERCENT; }
async function globalPoolPercent(db) {
  let v = await getSetting(db, "cut_percent");
  // One-time live fix (2026-12-22): wrong default 70 was saved live;
  // promoter default is 30 ($10 -> $3). Flag stops re-migrating if
  // Admin later deliberately sets 70. Cut reads bypass cache (above)
  // so Admin's % is always the live % everywhere.
  if (!(await getSetting(db, "cut_default_30_migrated"))) {
    if (Number(v) === 70) {
      await setSetting(db, "cut_percent", "30");
      try { await db.prepare(`UPDATE users SET cut_percent=30 WHERE cut_override IS NULL`).run(); } catch {}
      v = "30";
    }
    await setSetting(db, "cut_default_30_migrated", "1");
  }
  return effectivePoolPercent(v);
}
async function poolPercentFor(db, user) {
  if (user && user.cut_override !== null && user.cut_override !== undefined && user.cut_override !== "")
    return effectivePoolPercent(user.cut_override);
  return globalPoolPercent(db);
}
// Bonus split (Pobitra, 2026-12-23): an individual override ABOVE the
// global % is never shown publicly. Public price/ticker use the global
// pool; the excess is credited to that promoter only, as bonus. An
// override below global stays as-is (public = actual, never overstated).
async function publicPoolPercentFor(db, user) {
  const [global, effective] = await Promise.all([globalPoolPercent(db), poolPercentFor(db, user)]);
  return Math.min(global, effective);
}
function displayPayout(payout, cutPercent) {
  const cut = parseCutPercent(cutPercent);
  if (!cut) return String(payout || "0");
  const amount = Number(payout || 0);
  if (!Number.isFinite(amount)) return "0.00";
  return (amount * cut / 100).toFixed(2);
}
function leadMessage(l, cutPercent = 0, user = null, split = null) {
  // AdBlue may send the literal template token when source is empty —
  // never show a placeholder like {source} in Telegram.
  const src = String(l.source || "").trim();
  const realSource = src && !/^[{[%<].*[}%>\]]$/.test(src) && !/^(undefined|null|none|n\/a)$/i.test(src) ? src : "";
  // Telegram ALWAYS leads with the FULL gross payout (Pobitra,
  // 2026-12-22): the 30% pool is only a split line below, never the
  // headline amount. $2.40 lead -> Payout $2.40, Admin keeps 70%
  // $1.68, promoter pool 30% $0.72.
  const gross = Math.max(0, Number(l.payout) || 0);
  const tied = !!(split && split.tied);
  const lines = [
    `🎉 <b>New Lead!</b>` + (realSource ? ` (${escHtml(realSource)})` : ""),
    ``,
    `💰 <b>Payout (full):</b> $${gross.toFixed(2)}`,
  ];
  if (tied) {
    const adminPercent = Math.max(0, 100 - split.poolPercent);
    lines.push(`👑 <b>Admin keeps (${adminPercent}%):</b> $${(split.adminShare ?? (gross - split.pool)).toFixed(2)}`);
    lines.push(`✂️ <b>Promoter pool (${split.publicPercent ?? split.poolPercent}%):</b> $${(split.globalPool ?? split.pool).toFixed(2)}`);
    if ((split.bonusAmount || 0) > 0)
      lines.push(`🎁 <b>Promoter bonus (+${split.bonusPercent}%):</b> $${split.bonusAmount.toFixed(2)}`);
    if (split.kind === "own") {
      // My Link: promoter keeps the whole pool and pays their visitor
      // manually — not "100% margin", and no $0.00 visitor line.
      lines.push(`🤝 <b>Promoter keeps (${(split.bonusAmount || 0) > 0 ? "pool + bonus" : "whole pool"}):</b> $${split.promoterShare.toFixed(2)}`);
      lines.push(`🎁 <b>Visitor:</b> paid manually by promoter`);
    } else if (split.promo) {
      lines.push(`🤝 <b>Promoter keeps (${split.margin}% of pool${(split.bonusAmount || 0) > 0 ? " + bonus" : ""}):</b> $${split.promoterShare.toFixed(2)}`);
      lines.push(`🎁 <b>Visitor gets:</b> $${split.visitorShare.toFixed(2)}`);
    } else {
      // Plain s1 lead of a registered promoter: whole pool is theirs.
      lines.push(`🤝 <b>Promoter keeps (${(split.bonusAmount || 0) > 0 ? "pool + bonus" : "whole pool"}):</b> $${split.promoterShare.toFixed(2)}`);
      lines.push(`🎁 <b>Visitor:</b> paid manually by promoter`);
    }
  } else {
    // No GiftCash promo link and s1 is not a registered promoter:
    // Admin completed it via another locker/source. Full amount is
    // Admin's — no 30% cut, no promoter pool, nobody credited.
    lines.push(`👑 <b>Admin / direct source (full, no GiftCash cut):</b> $${gross.toFixed(2)}`);
  }
  lines.push(`👤 <b>User:</b> ${escHtml(tied && user ? user.username : "Admin")}`);
  if (!tied && l.s1) lines.push(`🏷️ <b>Source s1:</b> ${escHtml(l.s1)} (not a GiftCash promoter)`);
  const ci = countryInfo(l.country_code);
  const clean = (v) => { const t = String(v || "").trim();
    return t && !/^[{[%<].*[}%>\]]$/.test(t) && !/^(undefined|null|none|n\/a|unknown)$/i.test(t) ? t : ""; };
  const place = [clean(l.city), clean(l.region)].filter(Boolean).join(", ");
  const device = clean(l.device) || (clean(l.user_agent) ? deviceOf(l.user_agent) : "");
  const osBrowser = [clean(l.os), clean(l.browser)].filter(Boolean).join(" · ");
  lines.push(
    `🎯 <b>Offer:</b> ${escHtml(l.offer_name || l.offer_id || "-")}`,
    `🌍 <b>Country:</b> ${ci ? `${ci.flag} ${escHtml(ci.name)} (${ci.code})` : escHtml(clean(l.country_code) || "-")}${place ? ` · ${escHtml(place)}` : ""}`,
  );
  // Completing IP always shown (Pobitra, 2026-12-22). AdBlue's {ip}
  // token sometimes arrives empty — say so plainly instead of hiding
  // the line, so a missing IP is visible, never silently absent.
  lines.push(clean(l.ip)
    ? `🌐 <b>IP:</b> <code>${escHtml(clean(l.ip))}</code>`
    : `🌐 <b>IP:</b> not sent by network`);
  if (device || osBrowser) lines.push(`📱 <b>Device:</b> ${escHtml([device, osBrowser].filter(Boolean).join(" · "))}`);
  if (tied && split.promo) lines.push(`🔗 <b>Link:</b> ${split.kind === "own" ? "⭐ My Link (direct)" : "Promote link"}`);
  else if (tied) lines.push(`🔗 <b>Link:</b> Direct s1 link`);
  else lines.push(`🔗 <b>Link:</b> Admin / other source (outside GiftCash)`);
  if (l.s2 && !/^gc1_/.test(l.s2)) lines.push(`🏷️ <b>s2:</b> ${escHtml(l.s2)}`);
  lines.push(`🧾 <b>Lead ID:</b> ${escHtml(l.lead_id)}`);
  lines.push(`🕒 <b>Time:</b> ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC`);
  return lines.join("\n");
}

// Public channel format (Pobitra, 2026-12-27): the channel is for USERS.
// Only ticker-style public info: promoter username, offer, country,
// public amount (GiftCash allocation / global pool amount) and time.
// NEVER a percentage, admin/promoter split, bonus/override, or IP.
// gc-v51 (Pobitra, 2026-12-28): EVERY credited lead reaches the
// channel, whatever source it came from, always at the GLOBAL
// allocation (Admin % pool, e.g. 30%): promoter lead = global pool
// (override excess stays hidden bonus in the promoter balance; a
// lower override shows its real lower amount, never overstated);
// admin-direct/no-username lead = gross x global % with NO name line
// at all (Pobitra: no name = it's his, reader understands). Coins
// follow the site rate COINS_PER_USD (1000 coins = $1).
function publicLeadMessage(l, user, split) {
  const clean = (v) => { const t = String(v || "").trim();
    return t && !/^[{[%<].*[}%>\]]$/.test(t) && !/^(undefined|null|none|n\/a|unknown)$/i.test(t) ? t : ""; };
  const amount = Math.max(0, split && split.tied
    ? Number(split.globalPool) || 0
    : (Number(split && split.gross) || 0) * (Number(split && split.globalPercent) || 0) / 100);
  const name = clean(user && user.username);
  const ci = countryInfo(l.country_code);
  const lines = [
    `🎉 <b>New Lead Completed!</b>`,
    ``,
  ];
  if (name) lines.push(`👤 <b>Promoter:</b> ${escHtml(name)}`);
  lines.push(`🎯 <b>Offer:</b> ${escHtml(clean(l.offer_name) || "an offer")}`);
  if (ci) lines.push(`🌍 <b>Country:</b> ${ci.flag} ${escHtml(ci.name)}`);
  else if (clean(l.country_code)) lines.push(`🌍 <b>Country:</b> ${escHtml(clean(l.country_code))}`);
  lines.push(
    `💰 <b>Reward:</b> $${amount.toFixed(2)} (🪙 ${Math.round(amount * COINS_PER_USD).toLocaleString("en-US")} coins)`,
    `🕒 <b>Time:</b> ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC`,
    ``,
    `🎁 <b>GiftCash</b> — giftcash.fun`,
  );
  return lines.join("\n");
}
// Two channels (Pobitra, 2026-12-27 gc-v49): the EXISTING channel_id
// setting is now the PRIVATE admin channel — full detail (split, IP,
// device, lead ID) + cashouts, for admins / moderators only, so his
// friend/admin sees lead/cashout detail. New-promoter joins are
// BOT-ONLY (Pobitra, 2026-12-28 gc-v52) — never either channel.
// public_channel_id is the NEW public user channel: public lead format
// only, never %/split/bonus/IP, never joins/cashouts/alerts.
async function notifyBotOnly(db, text) {
  const botToken = await getSetting(db, "bot_token");
  if (!botToken) return;
  const chatId = await getSetting(db, "chat_id");
  if (chatId) await sendTelegram(botToken, chatId, text).catch(() => {});
}
async function notifyPrivate(db, text, forceChat = false) {
  const botToken = await getSetting(db, "bot_token");
  if (!botToken) return;
  const targets = [];
  const chatId = await getSetting(db, "chat_id");
  if (chatId && (forceChat || (await getSetting(db, "send_to_chat")) !== "0"))
    targets.push(chatId);
  const privateId = await getSetting(db, "channel_id");
  if (privateId && (await getSetting(db, "send_to_channel")) !== "0" &&
      String(privateId) !== String(chatId || ""))
    targets.push(privateId);
  for (const id of targets) await sendTelegram(botToken, id, text).catch(() => {});
}
function parseGoal(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : 1;
}
function money(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function hexToken(n = 8) {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function parseMargin(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 50;
  return Math.min(100, Math.max(0, n));
}
// Promote links pay the visitor automatically, so the promoter cut can
// never take the whole pool: at 100% the visitor reward is $0 and every
// offer was filtered out ("No offers available"). Cap promote cut at
// 90% (visitor keeps at least 10% of the pool); 100% is My Link's job.
// Existing 100% promote links read as 90% everywhere (display + split).
const PROMOTE_MARGIN_MAX = 90;
function parsePromoteMargin(v) { return Math.min(PROMOTE_MARGIN_MAX, parseMargin(v)); }
// ---- Visitor rules + coins + LTC Rate (BulletCash-style, label only "Rate") ----
const COINS_PER_USD = 1000;
function coinsOf(usd) { return Math.max(0, Math.floor((Number(usd) || 0) * COINS_PER_USD)); }
async function visitorRules(db) {
  const [minS, maxS, marginS] = await Promise.all([
    getSetting(db, "visitor_min_coins"), getSetting(db, "visitor_max_offers"), getSetting(db, "ltc_margin_percent")]);
  const minCoinsRaw = minS === null || minS === undefined || minS === "" ? NaN : Number(minS);
  const maxRaw = maxS === null || maxS === undefined || maxS === "" ? NaN : Number(maxS);
  const marginRaw = marginS === null || marginS === undefined || marginS === "" ? NaN : Number(marginS);
  return {
    minCoins: Number.isFinite(minCoinsRaw) && minCoinsRaw >= 0 ? Math.min(1000000, Math.floor(minCoinsRaw)) : 500,
    maxOffers: Number.isInteger(maxRaw) && maxRaw >= 1 ? Math.min(10, maxRaw) : 2,
    ltcMargin: Number.isFinite(marginRaw) && marginRaw >= 0 ? Math.min(20, marginRaw) : 3,
  };
}
async function creditedCountForVisitor(db, visitorKey) {
  if (!visitorKey) return 0;
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE visitor_key=? AND COALESCE(credited,1)=1`)
    .bind(visitorKey).first().catch(() => null);
  return row ? Number(row.c) || 0 : 0;
}
// Pobitra Shield rule 2026-12-25: ONE completed offer per IP, ever.
// A visitor may still complete up to maxOffers (2) total, but the second
// must come from a different IP. Entering without completing is fine.
const IP_COMPLETED_LIMIT = 1;
const IP_COMPLETED_MSG = "⛔ IP address offer completed — change IP to do another offer. One completed offer per IP address.";
async function creditedCountForIp(db, ip) {
  if (!ip || ip === "unknown") return 0;
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE ip=? AND COALESCE(credited,1)=1 AND visitor_key IS NOT NULL`)
    .bind(ip).first().catch(() => null);
  return row ? Number(row.c) || 0 : 0;
}
let ltcPriceCache = { at: 0, price: 0 };
async function ltcMarketPrice() {
  if (ltcPriceCache.price > 0 && Date.now() - ltcPriceCache.at < 60000) return ltcPriceCache.price;
  try {
    const r = await fetch("https://api.kraken.com/0/public/Ticker?pair=LTCUSD", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
    const d = await r.json();
    const pair = d && d.result ? (d.result.XXLTCZUSD || d.result.XLTCZUSD || Object.values(d.result)[0]) : null;
    const price = pair && pair.c ? Number(pair.c[0]) : 0;
    if (price > 0) { ltcPriceCache = { at: Date.now(), price }; return price; }
  } catch {}
  try {
    const r = await fetch("https://api.coinbase.com/v2/prices/LTC-USD/spot", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
    const d = await r.json();
    const price = d && d.data ? Number(d.data.amount) : 0;
    if (price > 0) { ltcPriceCache = { at: Date.now(), price }; return price; }
  } catch {}
  return ltcPriceCache.price || 0;
}
// Our Rate = market price with margin added, so sending cost is covered.
// User UI shows only the label "Rate" — never market/fee wording.
async function ltcRateInfo(db, usdAmount) {
  const [rules, market] = await Promise.all([visitorRules(db), ltcMarketPrice()]);
  if (!(market > 0)) return { rate: 0, ltc_amount: 0, margin: rules.ltcMargin };
  const rate = Math.round(market * (1 + rules.ltcMargin / 100) * 10000) / 10000;
  const ltc = Math.floor((Number(usdAmount) || 0) / rate * 1e8) / 1e8;
  return { rate, ltc_amount: ltc, margin: rules.ltcMargin };
}
async function promoFromToken(db, token) {
  if (!/^[a-f0-9]{16}$/.test(String(token || ""))) return null;
  const row = await db.prepare(`SELECT p.token AS token, p.username_lower AS username_lower,
      p.margin_percent AS margin_percent, p.name AS name, p.kind AS kind,
      u.username AS username, u.cut_percent AS cut_percent, u.cut_override AS cut_override
    FROM promo_links p JOIN users u ON u.username_lower = p.username_lower
    WHERE p.token=?`).bind(token).first().catch(() => null);
  if (!row) return null;
  return { token: row.token, username: row.username, username_lower: row.username_lower,
           cut_percent: row.cut_percent, cut_override: row.cut_override ?? null, margin_percent: row.kind === "own" ? parseMargin(row.margin_percent) : parsePromoteMargin(row.margin_percent), name: row.name || "", kind: row.kind === "own" ? "own" : "promote" };
}
function promoTokenFromLead(s1, s2) {
  const a = String(s1 || "").match(/^gc_([a-f0-9]{16})$/);
  if (a) return a[1];
  const b = String(s2 || "").match(/^gc1_([a-f0-9]{16})_[a-f0-9]{12}$/);
  return b ? b[1] : "";
}
function visitorKeyForLead(s1, s2) {
  const a = String(s2 || "").match(/^gc1_([a-f0-9]{16})_([a-f0-9]{12})$/);
  if (a) return `p:${a[1]}:${a[2]}`;
  if (s2 === "promoter_self") return null;
  if (/^[a-f0-9]{12}$/.test(String(s2 || "")))
    return s1 ? `s:${String(s1).toLowerCase()}:${s2}` : `d:${s2}`;
  return null;
}
async function creditedLeadForVisitor(db, visitorKey) {
  if (!visitorKey) return null;
  return db.prepare(`SELECT lead_id FROM leads WHERE visitor_key=? AND COALESCE(credited,1)=1 LIMIT 1`)
    .bind(visitorKey).first().catch(() => null);
}
// Two-level split: admin cut % of gross = pool; promoter margin % of pool
// stays with promoter, rest is the visitor's reward. Direct (no promo link)
// leads: promoter keeps the whole pool.
async function splitForLead(db, payout, s1, s2) {
  const gross = Math.max(0, Number(payout) || 0);
  const token = promoTokenFromLead(s1, s2);
  const promo = token ? await promoFromToken(db, token) : null;
  let user = promo;
  if (!user && s1 && !token)
    user = await db.prepare(`SELECT username, cut_percent, cut_override FROM users WHERE username_lower=?`)
      .bind(String(s1).toLowerCase()).first().catch(() => null);
  const [globalPercent, poolPercent] = await Promise.all([globalPoolPercent(db), poolPercentFor(db, user)]);
  // Tied = arrived through a GiftCash promo/My Link, or s1 is a
  // registered promoter. Anything else (empty s1, or another
  // locker/source id Admin used outside GiftCash) is an Admin/direct
  // lead: full payout is Admin's, NO cut, and no promoter/visitor
  // balance is credited (Pobitra, 2026-12-22).
  const tied = !!(promo || user);
  const kind = !tied ? "admin" : promo && promo.kind === "own" ? "own" : "promote";
  // Admin cut % = pool % of gross, and that pool is the 100% base price
  // shown on My Link. My Link: promoter receives the full pool (margin
  // 100% of pool) and pays own users manually — never the full gross.
  // Promote links: pool split by promoter margin. Plain s1 lead (no promo
  // link): promoter owns the whole pool, visitor share 0 in GiftCash,
  // never pay the same pool to both.
  const margin = kind === "own" ? 100 : promo ? promo.margin_percent : 100;
  const r4 = (n) => Math.round(n * 10000) / 10000;
  // Public pool = global % (or the lower override); excess override %
  // is bonus to the promoter only. Visitor share always comes from the
  // public pool, so a bonus never changes what the visitor earns/sees.
  const publicPercent = tied ? Math.min(globalPercent, poolPercent) : 0;
  const bonusPercent = tied ? Math.max(0, poolPercent - globalPercent) : 0;
  const globalPool = tied ? gross * publicPercent / 100 : 0;
  const bonusAmount = tied ? gross * bonusPercent / 100 : 0;
  const pool = globalPool + bonusAmount;
  const visitorShare = tied ? r4(globalPool * (100 - margin) / 100) : 0;
  return { gross, poolPercent, globalPercent, publicPercent, bonusPercent,
           globalPool: r4(globalPool), bonusAmount: r4(bonusAmount),
           pool: r4(pool), margin, kind, tied,
           adminShare: r4(gross - pool),
           promoterShare: tied ? r4(globalPool * margin / 100 + bonusAmount) : 0,
           visitorShare,
           publicAmount: kind === "own" || !promo ? r4(globalPool) : visitorShare,
           promo, user };
}
// Snapshot split: shares frozen on the lead at postback time. Later cut/
// margin/link-delete changes never rewrite past earnings.
async function splitForRow(db, row) {
  if (row && row.promoter_share !== null && row.promoter_share !== undefined &&
      row.visitor_share !== null && row.visitor_share !== undefined) {
    const kind = row.kind_snapshot === "own" ? "own" : row.kind_snapshot === "admin" ? "admin" : "promote";
    const tok = promoTokenFromLead(row.s1, row.s2);
    const promo = tok ? await promoFromToken(db, tok) : null;
    const gross = Number(row.payout) || 0, pool = Number(row.pool_amount) || 0;
    const bonusAmount = Number(row.bonus_amount) || 0;
    const globalPool = row.global_pool_amount !== null && row.global_pool_amount !== undefined
      ? Number(row.global_pool_amount) || 0 : Math.max(0, pool - bonusAmount);
    const visitorShare = Number(row.visitor_share) || 0;
    return { gross, pool, globalPool, bonusAmount,
      bonusPercent: Number(row.bonus_percent) || 0,
      globalPercent: row.global_percent !== null && row.global_percent !== undefined ? Number(row.global_percent) : null,
      publicPercent: gross > 0 ? Math.round(globalPool / gross * 10000) / 100 : 0,
      poolPercent: gross > 0 ? Math.round(pool / gross * 10000) / 100 : 0,
      publicAmount: kind === "own" || !promo ? globalPool : visitorShare,
      promoterShare: Number(row.promoter_share) || 0,
      visitorShare,
      adminShare: Math.round((gross - pool) * 10000) / 10000,
      tied: kind !== "admin",
      kind, margin: promo ? promo.margin_percent : kind === "own" ? 100 : null,
      promo: promo || (tok ? { kind, name: "" } : null),
      user: promo ? { username: promo.username } : null };
  }
  return splitForLead(db, row.payout, row.s1, row.s2);
}
function shortCode() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const a = new Uint8Array(6); crypto.getRandomValues(a);
  return [...a].map(b => chars[b % chars.length]).join("");
}
async function ensureShortCode(db, row) {
  if (row.short_code) return row.short_code;
  for (let i = 0; i < 8; i++) {
    const code = shortCode();
    try {
      const r = await db.prepare(`UPDATE promo_links SET short_code=? WHERE token=? AND (short_code IS NULL OR short_code='')`)
        .bind(code, row.token).run();
      if (r && r.meta && r.meta.changes === 1) return code;
      const cur = await db.prepare(`SELECT short_code FROM promo_links WHERE token=?`).bind(row.token).first().catch(() => null);
      if (cur && cur.short_code) return cur.short_code;
    } catch {}
  }
  return "";
}
function promoLinkUrl(row) {
  // Short light link for sharing; old long ?p=<token> links keep working.
  return row.short_code ? `https://giftcash.fun/p/${row.short_code}` : `https://giftcash.fun/?p=${row.token}`;
}
async function latestPromoLink(db, usernameLower) {
  const row = await db.prepare(`SELECT token, margin_percent, short_code FROM promo_links WHERE username_lower=? AND COALESCE(kind,'promote')='promote' ORDER BY created_at DESC LIMIT 1`)
    .bind(usernameLower).first().catch(() => null);
  if (!row) return null;
  row.short_code = await ensureShortCode(db, row);
  return { token: row.token, margin_percent: parsePromoteMargin(row.margin_percent), link: promoLinkUrl(row) };
}
async function allPromoLinks(db, usernameLower) {
  const res = await db.prepare(`SELECT token, margin_percent, name, created_at, short_code FROM promo_links WHERE username_lower=? AND COALESCE(kind,'promote')='promote' ORDER BY created_at ASC`)
    .bind(usernameLower).all().catch(() => ({ results: [] }));
  const out = [];
  for (const r of res.results || []) {
    r.short_code = await ensureShortCode(db, r);
    out.push({ token: r.token, margin_percent: parsePromoteMargin(r.margin_percent),
      name: r.name || "", link: promoLinkUrl(r) });
  }
  return out;
}
async function makePromoLink(db, usernameLower, margin, name = "", kind = "promote") {
  // Every generate creates a NEW link; old links are never deleted or
  // changed, so previously shared promoted links keep working forever.
  const token = hexToken(8);
  let code = "";
  for (let i = 0; i < 8 && !code; i++) {
    const c = shortCode();
    const exists = await db.prepare(`SELECT token FROM promo_links WHERE short_code=?`).bind(c).first().catch(() => null);
    if (!exists) code = c;
  }
  await db.prepare(`INSERT INTO promo_links(token,username_lower,margin_percent,created_at,name,short_code,kind) VALUES(?,?,?,?,?,?,?)`)
    .bind(token, usernameLower, margin, Date.now(), cap(name || "", 40).trim(), code || null, kind).run();
  if (kind !== "own") await db.prepare(`UPDATE users SET margin_percent=? WHERE username_lower=?`)
    .bind(margin, usernameLower).run().catch(() => {});
  return { token, margin_percent: margin, name: cap(name || "", 40).trim(),
           link: code ? `https://giftcash.fun/p/${code}` : `https://giftcash.fun/?p=${token}` };
}
async function ensureOwnLink(db, account) {
  const row = await db.prepare(`SELECT token, margin_percent, short_code FROM promo_links WHERE username_lower=? AND kind='own' ORDER BY created_at ASC LIMIT 1`)
    .bind(account.username_lower).first().catch(() => null);
  if (row) { row.short_code = await ensureShortCode(db, row); return { token: row.token, link: promoLinkUrl(row) }; }
  const made = await makePromoLink(db, account.username_lower, 100, "My Link", "own");
  return { token: made.token, link: made.link };
}
async function ensurePromoLink(db, account) {
  return (await latestPromoLink(db, account.username_lower)) ||
         (await makePromoLink(db, account.username_lower, parsePromoteMargin(account.margin_percent)));
}
// What this browser's visitor page shows as earned: promote link =
// visitor share; My Link (own) = the full pool price they saw on the
// offer (promoter pays them manually, withdraw stays blocked there).
function visitorVisibleShare(sp) { return sp.kind === "own" ? (sp.globalPool ?? sp.pool) : sp.visitorShare; }
async function visitorBalance(db, token, visitorId) {
  const empty = { balance: 0, earned: 0, pending: 0, paid: 0, completed: 0, lastLead: null, lastLeadId: "" };
  if (!/^[a-f0-9]{16}$/.test(token || "") || !/^[a-f0-9]{12}$/.test(visitorId || "")) return empty;
  const s2key = `gc1_${token}_${visitorId}`;
  const rows = await db.prepare(
    `SELECT lead_id, offer_name, payout, s1, s2, created_at, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount FROM leads WHERE s2=? AND COALESCE(credited,1)=1 ORDER BY created_at DESC`
  ).bind(s2key).all().catch(() => ({ results: [] }));
  const splits = await Promise.all((rows.results || []).map((l) => splitForRow(db, l)));
  let earned = 0;
  splits.forEach((sp) => { earned += visitorVisibleShare(sp); });
  const firstRow = (rows.results || [])[0];
  const lastLead = firstRow ? { lead_id: firstRow.lead_id, offer_name: cap(firstRow.offer_name || "", 120),
    payout: visitorVisibleShare(splits[0]).toFixed(2), created_at: firstRow.created_at } : null;
  earned = Math.round(earned * 10000) / 10000;
  let pending = 0, paid = 0;
  const wres = await db.prepare(`SELECT amount, status FROM withdrawals WHERE username_lower=?`)
    .bind("v:" + s2key).all().catch(() => ({ results: [] }));
  for (const w of wres.results || []) {
    if (w.status === "pending") pending += Number(w.amount) || 0;
    else if (w.status === "paid") paid += Number(w.amount) || 0;
  }
  pending = Math.round(pending * 10000) / 10000; paid = Math.round(paid * 10000) / 10000; // 4dp: sub-cent bonus earnings must deduct exactly, cents rounding left them withdrawable twice
  return { balance: Math.max(0, Math.round((earned - pending - paid) * 10000) / 10000), earned, pending, paid,
           completed: (rows.results || []).length, lastLead,
           lastLeadId: lastLead ? lastLead.lead_id : "" };
}
async function identityBalance(db, visitorKey) {
  const empty = { balance: 0, earned: 0, pending: 0, paid: 0, completed: 0, lastLead: null, lastLeadId: "" };
  if (!visitorKey) return empty;
  const rows = await db.prepare(
    `SELECT lead_id, offer_name, payout, s1, s2, created_at, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount FROM leads WHERE visitor_key=? AND COALESCE(credited,1)=1 ORDER BY created_at DESC`
  ).bind(visitorKey).all().catch(() => ({ results: [] }));
  const splits = await Promise.all((rows.results || []).map((l) => splitForRow(db, l)));
  let earned = 0;
  splits.forEach((sp) => { earned += visitorVisibleShare(sp); });
  const firstRow = (rows.results || [])[0];
  const lastLead = firstRow ? { lead_id: firstRow.lead_id, offer_name: cap(firstRow.offer_name || "", 120),
    payout: visitorVisibleShare(splits[0]).toFixed(2), created_at: firstRow.created_at } : null;
  earned = Math.round(earned * 10000) / 10000;
  let pending = 0, paid = 0;
  const pm = visitorKey.match(/^p:([a-f0-9]{16}):([a-f0-9]{12})$/);
  const wkeys = pm ? ["v:" + visitorKey, `v:gc1_${pm[1]}_${pm[2]}`] : ["v:" + visitorKey];
  const wparts = await Promise.all(wkeys.map((wk) =>
    db.prepare(`SELECT amount, status FROM withdrawals WHERE username_lower=?`).bind(wk).all().catch(() => ({ results: [] }))));
  const wrows = wparts.flatMap((wr) => wr.results || []);
  const wres = { results: wrows };
  for (const w of wres.results || []) {
    if (w.status === "pending") pending += Number(w.amount) || 0;
    else if (w.status === "paid") paid += Number(w.amount) || 0;
  }
  pending = Math.round(pending * 10000) / 10000; paid = Math.round(paid * 10000) / 10000; // 4dp: sub-cent bonus earnings must deduct exactly, cents rounding left them withdrawable twice
  return { balance: Math.max(0, Math.round((earned - pending - paid) * 10000) / 10000), earned, pending, paid,
           completed: (rows.results || []).length, lastLead,
           lastLeadId: lastLead ? lastLead.lead_id : "" };
}
async function promoterBalance(db, s1) {
  const empty = { balance: 0, earned: 0, pending: 0, paid: 0, registered: false, username: "" };
  if (!s1) return empty;
  const [user, leadRows, wres] = await Promise.all([
    db.prepare(`SELECT username, cut_percent FROM users WHERE username_lower=?`)
      .bind(s1.toLowerCase()).first().catch(() => null),
    db.prepare(`SELECT payout, s1, s2, created_at, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount FROM leads WHERE lower(s1)=lower(?) AND COALESCE(credited,1)=1`)
      .bind(s1).all().catch(() => ({ results: [] })),
    db.prepare(`SELECT amount, status FROM withdrawals WHERE username_lower=?`)
      .bind(s1.toLowerCase()).all().catch(() => ({ results: [] })),
  ]);
  const splits = await Promise.all((leadRows.results || []).map((l) => splitForRow(db, l)));
  let earnedSum = 0;
  splits.forEach((sp) => { earnedSum += sp.promoterShare; });
  const earned = Math.round(earnedSum * 10000) / 10000;
  let pending = 0, paid = 0;
  for (const w of wres.results || []) {
    if (w.status === "pending") pending += Number(w.amount) || 0;
    else if (w.status === "paid") paid += Number(w.amount) || 0;
  }
  pending = Math.round(pending * 10000) / 10000; paid = Math.round(paid * 10000) / 10000; // 4dp: sub-cent bonus earnings must deduct exactly, cents rounding left them withdrawable twice
  return {
    balance: Math.max(0, Math.round((earned - pending - paid) * 10000) / 10000),
    earned, pending, paid,
    registered: !!user,
    username: user ? user.username : s1,
  };
}
function validBinanceUid(a) {
  return /^[0-9]{5,20}$/.test(String(a || "").trim());
}
function validLtcAddress(a) {
  a = String(a || "").trim();
  return /^[LM][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a) || /^ltc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38,59}$/.test(a);
}
async function promoterStats(db, s1) {
  const [user, rows, wres] = await Promise.all([
    db.prepare(`SELECT username, cut_percent FROM users WHERE username_lower=?`)
      .bind(String(s1).toLowerCase()).first().catch(() => null),
    db.prepare(`SELECT payout, s1, s2, visitor_key, created_at, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount FROM leads WHERE lower(s1)=lower(?) AND COALESCE(credited,1)=1 ORDER BY created_at DESC`)
      .bind(s1).all().catch(() => ({ results: [] })),
    db.prepare(`SELECT amount, status FROM withdrawals WHERE username_lower=?`)
      .bind(String(s1).toLowerCase()).all().catch(() => ({ results: [] })),
  ]);
  const leads = rows.results || [];
  const splits = await Promise.all(leads.map((l) => splitForRow(db, l)));
  const todayStart = new Date(); todayStart.setHours(0,0,0,0);
  const visitors = new Set();
  let visitorEarned = 0, earnedSum = 0, ownEarned = 0, promoteEarned = 0, ownLeads = 0, promoteLeads = 0, bonusEarned = 0;
  leads.forEach((l, i) => {
    if (l.visitor_key) visitors.add(l.visitor_key);
    earnedSum += splits[i].promoterShare;
    bonusEarned += splits[i].bonusAmount || 0;
    if (splits[i].kind === "own") { ownEarned += splits[i].promoterShare; ownLeads++; }
    else { promoteEarned += splits[i].promoterShare; promoteLeads++; }
    if (splits[i].promo) visitorEarned += splits[i].visitorShare;
  });
  const earned = Math.round(earnedSum * 10000) / 10000;
  let pending = 0, paid = 0;
  for (const w of wres.results || []) {
    if (w.status === "pending") pending += Number(w.amount) || 0;
    else if (w.status === "paid") paid += Number(w.amount) || 0;
  }
  pending = Math.round(pending * 10000) / 10000; paid = Math.round(paid * 10000) / 10000; // 4dp: sub-cent bonus earnings must deduct exactly, cents rounding left them withdrawable twice
  return { balance: Math.max(0, Math.round((earned - pending - paid) * 10000) / 10000), earned, pending, paid,
    registered: !!user, username: user ? user.username : s1,
    completed: leads.length, totalLeads: leads.length,
    todayLeads: leads.filter(l => Number(l.created_at) >= todayStart.getTime()).length,
    uniqueVisitors: visitors.size, bonusEarned: money(bonusEarned), visitorEarned: money(visitorEarned), ownEarned: money(ownEarned), promoteEarned: money(promoteEarned), ownLeads, promoteLeads,
    lastLeadId: "", lastLead: null };
}
async function visitorOfferLocked(db, visitorKey, rules) {
  if (!visitorKey) return false;
  const vb = await identityBalance(db, visitorKey);
  return vb.completed >= rules.maxOffers || (vb.completed >= 1 && coinsOf(vb.earned) >= rules.minCoins);
}
async function userProgress(db, s1, visitorCtx = null) {
  if (visitorCtx) {
    const vb = visitorCtx.identityKey
      ? await identityBalance(db, visitorCtx.identityKey)
      : await visitorBalance(db, visitorCtx.token, visitorCtx.visitorId);
    const rules = await visitorRules(db);
    const balanceCoins = coinsOf(vb.balance), earnedCoins = coinsOf(vb.earned);
    return { completed: vb.completed, goal: rules.maxOffers, balance: vb.balance, earned: vb.earned,
             pending: vb.pending, registered: false, lastLeadId: vb.lastLeadId, lastLead: vb.lastLead,
             coins: balanceCoins, earnedCoins, minCoins: rules.minCoins, maxOffers: rules.maxOffers,
             canCashout: balanceCoins >= rules.minCoins && vb.completed >= 1 && vb.pending <= 0,
             locked: vb.completed >= rules.maxOffers || (vb.completed >= 1 && earnedCoins >= rules.minCoins) };
  }
  const stats = await promoterStats(db, s1);
  return { ...stats, goal: 1, locked: false };
}

async function liveLeads(db) {
  // Public live ticker for EVERY page (gate, visitor, promoter dashboard,
  // admin): real credited leads + real PAID withdrawals only. Pobitra's
  // order 2026-12-22: show the PROMOTER username (so a promoter sees the
  // lead came through their direct link), never "A member". No lead/
  // withdrawal id ever leaves the server.
  try {
    const [rows, wd] = await Promise.all([
      db.prepare(
        `SELECT l.lead_id AS lead_id, l.s1 AS s1, l.offer_name AS offer_name, l.payout AS payout,
                l.country_code AS country_code, l.created_at AS created_at, l.promoter_share AS promoter_share, l.visitor_share AS visitor_share, l.pool_amount AS pool_amount, l.kind_snapshot AS kind_snapshot, l.bonus_amount AS bonus_amount, l.bonus_percent AS bonus_percent, l.global_percent AS global_percent, l.global_pool_amount AS global_pool_amount,
                u.username AS username, u.cut_percent AS cut_percent, l.s2 AS s2
         FROM leads l LEFT JOIN users u ON u.username_lower = lower(l.s1)
         WHERE COALESCE(l.credited,1)=1
         ORDER BY l.created_at DESC LIMIT 12`
      ).all(),
      db.prepare(
        `SELECT amount, status, created_at, decided_at, username FROM withdrawals
         WHERE status='paid' ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 12`
      ).all().catch(() => ({ results: [] })),
    ]);
    // gc-v51 (Pobitra, 2026-12-28): ticker follows the public channel
    // rule — EVERY credited lead shows at the global allocation.
    // Admin/other-source/no-username lead: NO name (never the raw
    // s1), amount = gross x global % frozen at credit. Promoter
    // leads keep their existing public amount (global pool / visitor
    // share, bonus never shown).
    const picked = rows.results || [];
    const splits = await Promise.all(picked.map((r) => splitForRow(db, r)));
    const liveGlobalPercent = await globalPoolPercent(db).catch(() => DEFAULT_PROMOTER_PERCENT);
    const out = [];
    picked.forEach((r, i) => {
      const sp = splits[i];
      const isAdminLead = r.kind_snapshot === "admin" || !(r.username || "").trim();
      const amt = isAdminLead
        ? (Number(r.payout) || 0) * (sp.globalPercent ?? liveGlobalPercent) / 100
        : (sp.publicAmount ?? (sp.kind === "own" ? (sp.globalPool ?? sp.pool) : sp.visitorShare));
      out.push({
        id: "",
        kind: "lead",
        user: isAdminLead ? "" : cap((r.username || "").trim(), 40),
        offer: cap(r.offer_name || "an offer", 60),
        amount: amt.toFixed(2),
        coins: Math.round(amt * COINS_PER_USD),
        country: cap(r.country_code || "", 8),
        created_at: Number(r.created_at) || 0,
      });
    });
    for (const w of (wd.results || [])) {
      if (w.status && w.status !== "paid") continue;
      const amt = Number(w.amount) || 0;
      if (!(amt > 0)) continue;
      const wdName = String(w.username || "").trim();
      const via = wdName.match(/^Visitor \(via (.+)\)$/);
      out.push({
        id: "",
        kind: "withdrawal",
        user: cap(via ? via[1] : wdName, 40) || "A member",
        offer: "withdrawal",
        amount: amt.toFixed(2),
        coins: Math.round(amt * COINS_PER_USD),
        country: "",
        created_at: Number(w.decided_at || w.created_at) || 0,
      });
    }
    out.sort((a, b) => b.created_at - a.created_at);
    return out.slice(0, 12);
  } catch { return []; }
}
function cleanIp(ip) {
  const v = String(ip || "").trim();
  return (!v || v === "unknown" || /^\{[a-z0-9_]*\}?$/i.test(v)) ? "" : v;
}
function maskIp(ip) {
  const v = String(ip || "").trim();
  if (!v || v === "unknown") return "-";
  const m = v.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (m) return `${m[1]}.${m[2]}.*.*`;
  if (v.includes(":")) return v.split(":").slice(0, 2).join(":") + ":*";
  return "*";
}
async function logPostbackAttempt(db, result, httpStatus, lead, reqIp, detail = "") {
  // Every /postback hit is recorded (never the secret) so a missing lead
  // is diagnosable in Admin instead of invisible. Keep last 200 only.
  try {
    await db.prepare(`INSERT INTO postback_attempts(result,http_status,lead_id,offer_name,payout,s1,ip,detail,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(result, httpStatus, cap(lead?.lead_id || "", 64), cap(lead?.offer_name || "", 200),
        cap(lead?.payout || lead?.payout_cents || "", 32), cap(lead?.s1 || "", 128),
        cap(cleanIp(lead?.ip) || reqIp || "", 64), cap(detail, 200), Date.now()).run();
    await db.prepare(`DELETE FROM postback_attempts WHERE id NOT IN
      (SELECT id FROM postback_attempts ORDER BY id DESC LIMIT 200)`).run();
  } catch {}
}
async function handlePostback(request, env, ctx, url) {
  const db = env.DB;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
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
    status: q("status", 32),
    source: q("source", 64),
    unix_ts: q("unix", 20),
    ip: q("ip", 64),
    device: q("device", 80) || q("device_type", 80),
    os: q("os", 80),
    browser: q("browser", 80),
    user_agent: q("user_agent", 300) || q("ua", 300),
    city: q("city", 80),
    region: q("region", 80) || q("state", 80),
  };
  if (!(await rateLimit(db, `pb:${ip}`, 120))) {
    await logPostbackAttempt(db, "rate_limited", 429, lead, ip);
    return new Response("rate limited", { status: 429 });
  }
  const secret = await getSetting(db, "postback_secret");
  const prevSecret = await getSetting(db, "postback_secret_prev");
  const given = (url.searchParams.get("secret") || "").trim();
  const secretOk = !!secret && (timingSafeEqual(given, secret) ||
    (!!prevSecret && timingSafeEqual(given, prevSecret)));
  if (!secretOk) {
    await logPostbackAttempt(db, "forbidden_secret", 403, lead, ip,
      (secret ? "secret mismatch" : "no secret set") + (lead.s2 ? " s2=" + cap(lead.s2, 64) : ""));
    // A REAL lead rejected for secret mismatch must never fail silently
    // (2026-12-24: $7.20 Prograd lead lost this way). Alert Admin on
    // Telegram so the AdBlue panel URL can be re-pasted the same day.
    const looksReal = Number(lead.payout) > 0 && !!lead.lead_id &&
      !/^\{[a-z0-9_]*\}?$/i.test(lead.lead_id);
    if (looksReal) {
      const alert = async () => {
        await notifyPrivate(db,
          "⚠️ <b>Postback REJECTED — secret mismatch</b>\n\n" +
          "🎯 <b>Offer:</b> " + escHtml(lead.offer_name || "-") + "\n" +
          "💰 <b>Payout:</b> $" + escHtml(lead.payout) + "\n" +
          "🧾 <b>Lead ID:</b> " + escHtml(lead.lead_id) + "\n\n" +
          "AdBlue sent a real lead but its postback URL secret does not match GiftCash. " +
          "Copy the postback URL from GiftCash Admin → Postback and paste it again in AdBlue. " +
          "This lead was NOT credited.", true);
      };
      if (ctx && ctx.waitUntil) ctx.waitUntil(alert()); else await alert();
    }
    return new Response("forbidden", { status: 403 });
  }
  // AdBlue "test postback" sends literal unreplaced tokens
  // ({lead_id}, {offer_name}, {ip}...). Only a TRUE test is ignored:
  // no real payout AND no real lead_id. A real lead must NEVER be
  // ignored just because some optional token (s2/click_id/country_code,
  // or even lead_id on another locker) stayed literal — that silently
  // ate real leads (2026-12-23). Real payout + token/missing lead_id
  // gets a deterministic synthetic id so retries dedupe.
  const isToken = (v) => /^\{[a-z0-9_]*\}?$/i.test(String(v || "").trim());
  const realPayout = (Number(lead.payout) > 0) || (Number(lead.payout_cents) > 0);
  const realLeadId = !!lead.lead_id && !isToken(lead.lead_id);
  const tokenFields = Object.keys(lead).filter((k) => isToken(lead[k]));
  if (!realPayout && !realLeadId && tokenFields.length) {
    await logPostbackAttempt(db, "test_ignored", 200, lead, ip, "literal tokens: " + tokenFields.join(","));
    return new Response("OK test ignored", { status: 200 });
  }
  for (const k of Object.keys(lead)) if (isToken(lead[k])) lead[k] = "";
  if (!lead.lead_id) {
    if (!realPayout) {
      await logPostbackAttempt(db, "missing_lead_id", 400, lead, ip, "no lead_id and no payout");
      return new Response("missing lead_id", { status: 400 });
    }
    lead.lead_id = "auto_" + (await sha256hex([lead.offer_id, lead.offer_name, lead.payout, lead.payout_cents,
      lead.ip, lead.unix_ts, lead.click_id, lead.s1, lead.s2].join("|"))).slice(0, 32);
  }
  // Encrypted promoter link: feed s1 = gc_<token>, s2 = visitor id.
  // Normalize to promoter username + gc1_<token>_<visitor> for balance split.
  const gcTok = promoTokenFromLead(lead.s1, lead.s2);
  if (gcTok && /^gc_/.test(lead.s1)) {
    const promo = await promoFromToken(db, gcTok);
    if (promo) {
      lead.s1 = promo.username;
      if (/^[a-f0-9]{12}$/.test(lead.s2)) lead.s2 = `gc1_${gcTok}_${lead.s2}`;
    }
  }
  if (lead.payout && !/^\d+(\.\d+)?$/.test(lead.payout)) lead.payout = "0";
  if (!(Number(lead.payout) > 0) && /^\d+$/.test(lead.payout_cents || ""))
    lead.payout = String(Number(lead.payout_cents) / 100);
  // Security: absurd payout or chargeback/reversal status never credits.
  const payoutNum = Number(lead.payout) || 0;
  const suspicious = payoutNum > 10000 || /chargeback|revers|reject|fraud|cancel/i.test(lead.status || "");
  const visitorKey = visitorKeyForLead(lead.s1, lead.s2);
  // Chargeback/reversal for an already-credited lead: debit it now.
  if (suspicious) {
    const ex = await db.prepare(`SELECT credited FROM leads WHERE lead_id=?`).bind(lead.lead_id).first().catch(() => null);
    if (ex) {
      if (Number(ex.credited) === 1)
        await db.prepare(`UPDATE leads SET credited=0, status=?, telegram_status='chargeback_uncredited' WHERE lead_id=?`)
          .bind(lead.status, lead.lead_id).run().catch(() => {});
      await logPostbackAttempt(db, "suspicious", 200, lead, ip, "chargeback/reversal on existing lead");
      return new Response("OK chargeback", { status: 200 });
    }
  }
  const snapSplit = await splitForLead(db, lead.payout, lead.s1, lead.s2);
  const rules = await visitorRules(db);
  const capped = suspicious || (!!visitorKey && (
    (await creditedCountForVisitor(db, visitorKey)) >= rules.maxOffers ||
    (await creditedCountForIp(db, lead.ip)) >= IP_COMPLETED_LIMIT));

  const ins = await db.prepare(
    `INSERT OR IGNORE INTO leads (lead_id,offer_id,offer_name,payout,payout_cents,country_code,s1,s2,click_id,status,unix_ts,ip,telegram_status,created_at,visitor_key,credited,promoter_share,visitor_share,pool_amount,kind_snapshot,bonus_amount,bonus_percent,global_percent,global_pool_amount)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(lead.lead_id, lead.offer_id, lead.offer_name, lead.payout, lead.payout_cents,
    lead.country_code, lead.s1, lead.s2, lead.click_id, lead.status, lead.unix_ts, lead.ip,
    suspicious ? "suspicious_uncredited" : capped ? "capped_max_offers" : "pending", Date.now(), visitorKey, capped ? 0 : 1,
    snapSplit.promoterShare, snapSplit.visitorShare, snapSplit.pool, snapSplit.kind, snapSplit.bonusAmount, snapSplit.bonusPercent, snapSplit.globalPercent, snapSplit.globalPool).run()
    .catch(async () => {
      // Insert raced/failed: store as capped, never credit twice.
      return db.prepare(
        `INSERT OR IGNORE INTO leads (lead_id,offer_id,offer_name,payout,payout_cents,country_code,s1,s2,click_id,status,unix_ts,ip,telegram_status,created_at,visitor_key,credited,promoter_share,visitor_share,pool_amount,kind_snapshot,bonus_amount,bonus_percent,global_percent,global_pool_amount)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`
      ).bind(lead.lead_id, lead.offer_id, lead.offer_name, lead.payout, lead.payout_cents,
        lead.country_code, lead.s1, lead.s2, lead.click_id, lead.status, lead.unix_ts, lead.ip,
        "capped_max_offers", Date.now(), visitorKey,
        snapSplit.promoterShare, snapSplit.visitorShare, snapSplit.pool, snapSplit.kind, snapSplit.bonusAmount, snapSplit.bonusPercent, snapSplit.globalPercent, snapSplit.globalPool).run().catch(() => ({ meta: { changes: 0 } }));
    });

  if (!ins.meta || ins.meta.changes === 0) {
    await logPostbackAttempt(db, "duplicate", 200, lead, ip, "lead_id already recorded");
    return new Response("OK duplicate", { status: 200 });
  }
  if (!capped && visitorKey) {
    // Race-proof cap: concurrent postbacks may both pass the count check;
    // keep only the earliest maxOffers credited per visitor and per IP.
    try {
      await db.prepare(`UPDATE leads SET credited=0, telegram_status='capped_max_offers' WHERE lead_id IN
        (SELECT lead_id FROM leads WHERE visitor_key=? AND COALESCE(credited,1)=1 ORDER BY created_at ASC, lead_id ASC LIMIT -1 OFFSET ?)`)
        .bind(visitorKey, rules.maxOffers).run();
      if (lead.ip && lead.ip !== "unknown")
        await db.prepare(`UPDATE leads SET credited=0, telegram_status='capped_max_offers' WHERE lead_id IN
          (SELECT lead_id FROM leads WHERE ip=? AND visitor_key IS NOT NULL AND COALESCE(credited,1)=1 ORDER BY created_at ASC, lead_id ASC LIMIT -1 OFFSET ?)`)
          .bind(lead.ip, IP_COMPLETED_LIMIT).run();
    } catch {}
  }
  if (capped) {
    await logPostbackAttempt(db, suspicious ? "suspicious" : "capped", 200, lead, ip,
      suspicious ? "suspicious payout/status, stored uncredited" : "visitor/IP offer cap, stored uncredited");
    return new Response("OK capped", { status: 200 });
  }
  const stored = await db.prepare(`SELECT credited FROM leads WHERE lead_id=?`).bind(lead.lead_id).first().catch(() => null);
  if (stored && Number(stored.credited) === 0) {
    await logPostbackAttempt(db, "capped", 200, lead, ip, "race cap demote, stored uncredited");
    return new Response("OK capped", { status: 200 });
  }

  const notify = async () => {
    const botToken = await getSetting(db, "bot_token");
    const chatId = await getSetting(db, "chat_id");
    const privateId = await getSetting(db, "channel_id");
    const publicId = await getSetting(db, "public_channel_id");
    const sendChat = (await getSetting(db, "send_to_chat")) !== "0";
    const sendPrivate = (await getSetting(db, "send_to_channel")) !== "0";
    const sendPublic = (await getSetting(db, "send_to_public_channel")) !== "0";
    const split = snapSplit; // snapshot frozen at credit: Telegram must match credited shares even if cut changes before notify runs
    const cutPercent = split.poolPercent === 100 ? 0 : split.poolPercent;
    const user = split.user;
    // Split formats (gc-v49, gc-v51): bot chat + PRIVATE admin channel
    // = full detail (split/IP/device/lead ID, incl. admin-direct
    // leads); PUBLIC channel = ticker-style only, for EVERY credited
    // lead at the global allocation (gc-v51: admin-direct/no-username
    // leads included with no name line, never IP/split/%/bonus).
    const fullText = leadMessage(lead, cutPercent, user, split);
    const targets = [];
    if (sendChat && chatId) targets.push(["chat", chatId, fullText]);
    if (sendPrivate && privateId && String(privateId) !== String(chatId || ""))
      targets.push(["private_channel", privateId, fullText]);
    const publicSameAsPrivate = !!(publicId && privateId && String(publicId) === String(privateId));
    if (sendPublic && publicId && !publicSameAsPrivate)
      targets.push(["public_channel", publicId, publicLeadMessage(lead, user, split)]);
    let status = "not_configured";
    if (botToken && targets.length) {
      const parts = [];
      for (const [name, id, text] of targets) {
        try { await sendTelegram(botToken, id, text); parts.push(name + ":sent"); }
        catch (e) { parts.push(name + ":failed " + cap(e.message, 80)); }
      }
      if (sendPublic && publicId && publicSameAsPrivate) parts.push("public_channel:skipped_same_as_private");
      status = parts.join(", ");
    }
    await db.prepare(`UPDATE leads SET telegram_status=? WHERE lead_id=?`).bind(status, lead.lead_id).run().catch(() => {});
  };
  await logPostbackAttempt(db, snapSplit.tied ? "credited" : "unknown", 200, lead, ip,
    snapSplit.tied ? "credited" : "Admin/other-locker, no balance credit");
  if (ctx && ctx.waitUntil) ctx.waitUntil(notify()); else await notify();
  return new Response("OK", { status: 200 });
}



// ---- AdBlue offer feed (keys entered by owner in /admin, server-side only) ----
const ADBLUE_FEED = "https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php";
function pickField(o, names) {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null && o[n] !== "") return o[n];
  return null;
}
function parsePayout(o) {
  // AdBlue payout can arrive as number, "$0.05", "0.05 USD", or nested
  // {usd:..}/{amount:..}; a literal 0 in one field must not hide a real
  // amount in another. Take the first field that parses > 0.
  const fields = ["payout", "payout_usd", "usd", "amount_usd", "amount", "reward_usd", "reward", "price", "epc"];
  for (const f of fields) {
    let v = o ? o[f] : null;
    if (v && typeof v === "object") v = v.usd ?? v.amount ?? v.value ?? v.payout;
    if (v === null || v === undefined || v === "") continue;
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n) && n > 0) return Math.min(10000, n);
  }
  return 0;
}
function normalizeOffers(raw) {
  let list = Array.isArray(raw) ? raw : null;
  if (!list && raw && typeof raw === "object") {
    for (const k of ["offers", "data", "results", "items", "campaigns"])
      if (Array.isArray(raw[k])) { list = raw[k]; break; }
  }
  if (!list) return [];
  const out = [];
  for (const o of list.slice(0, 500)) {
    if (!o || typeof o !== "object") continue;
    const name = cap(pickField(o, ["anchor", "name", "title", "offer_name"]), 200);
    const link = cap(pickField(o, ["url", "link", "tracking_url", "click_url"]), 1000);
    if (!name || !/^https:\/\//i.test(link)) continue;
    let imgRaw = pickField(o, ["network_icon","image","picture","icon","image_url","icon_url","creative","creative_url","thumbnail","thumb","logo","banner","imageUrl","iconUrl","picture_url","img","photo","cover","offer_image","offer_picture","creative_image","image_link","pic","thumbnail_url","preview","screenshot","offer_icon","app_icon","media","asset","visual"]);
    if (Array.isArray(imgRaw)) imgRaw = imgRaw[0];
    if (imgRaw && typeof imgRaw === "object") imgRaw = pickField(imgRaw, ["url","src","href","image"]);
    if (!imgRaw) { const arr = pickField(o, ["creatives","images","banners"]); const first = Array.isArray(arr) ? arr[0] : null;
      imgRaw = first && typeof first === "object" ? pickField(first, ["url","src","href","image"]) : first; }
    let img = cap(imgRaw, 800); if (img.startsWith("//")) img = "https:" + img; if (/^http:\/\//i.test(img)) img = "https://" + img.slice(7);
    const oid = cap(pickField(o, ["offer_id","id","campaign_id","offerId"]) || "", 80).trim();
    out.push({
      key: oid ? "id:" + oid : "name:" + name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(),
      name, link,
      payout: parsePayout(o),
      image: /^https:\/\//i.test(img) ? img : "",
      requirement: cap(pickField(o, ["conversion", "description", "requirements", "requirement"]), 1200),
      category: cap(pickField(o, ["category", "type"]) || "Offer", 40),
      countries: (() => { const v = pickField(o, ["countries","country_codes","country_code","country","geo","geos","allowed_countries"]);
        const arr = Array.isArray(v) ? v : (v ? String(v).split(/[\s,;|]+/) : []);
        return arr.map(x => cap(x, 8).toUpperCase()).filter(x => /^[A-Z]{2}$/.test(x)).slice(0, 30); })(),
      device: cap(pickField(o, ["device","platform","devices","platforms","os"]) || "", 60),
    });
  }
  return out;
}
// AdBlue feed cache (per isolate): key includes s1/s2/ip/ua because offer
// links carry that visitor's tracking — never shared across visitors.
// Fresh 45s, then stale-while-revalidate up to 5min so reloads feel instant
// and a slow AdBlue response never blocks the page render.
const feedCache = new Map();
async function fetchAdblueOffers(db, { s1 = "", s2 = "", ip = "", ua = "" } = {}, ctx = null) {
  const [uidRaw, keyRaw] = await Promise.all([getSetting(db, "adblue_user_id"), getSetting(db, "adblue_api_key")]);
  const userId = (uidRaw || "").trim();
  const apiKey = (keyRaw || "").trim();
  if (!userId || !apiKey) return { configured: false, offers: [] };
  const cacheKey = [s1, s2, ip, ua].join("|");
  const hit = feedCache.get(cacheKey);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < 45000) return hit.value;
  const load = async () => {
    // Feed returns 10 by default; ask for 50 (aliases: documented param name
    // is unpublished, unknown params are ignored by the feed). Our own cap
    // below stays 50, so visitor sees up to 50 — at least 15 when available.
    const params = new URLSearchParams({ user_id: userId, api_key: apiKey, s1, s2, ip, user_agent: ua,
      limit: "50", count: "50", max: "50", num: "50", per_page: "50" });
    try {
      const res = await fetch(`${ADBLUE_FEED}?${params}`, {
        headers: { accept: "application/json", "user-agent": ua || "GiftCash/1.0" },
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) return hit ? hit.value : { configured: true, offers: [] };
      let text = await res.text();
      const j = text.match(/^[\w$.]+\((.*)\)\s*;?\s*$/s);
      if (j) text = j[1];
      const value = { configured: true, offers: normalizeOffers(JSON.parse(text)).slice(0, 50) };
      if (value.offers.length) {
        if (feedCache.size > 200) feedCache.clear();
        feedCache.set(cacheKey, { at: Date.now(), value });
      }
      return value;
    } catch { return hit ? hit.value : { configured: true, offers: [] }; }
  };
  if (hit && age < 300000) {
    if (ctx && ctx.waitUntil) ctx.waitUntil(load().catch(() => {}));
    return hit.value;
  }
  return load();
}

// ---- Country offer preview (view-only catalog for promoter/admin) ----
// AdBlue's documented feed has NO country parameter (ip sets the country),
// so we pass country/country_code and then verify against each offer's own
// country list when the feed provides one. Offers whose country list does
// not include the selected country are dropped. Links are stripped here —
// preview can never start an offer. No fake IP, no VPN spoofing.
// ---- Admin boosted/pinned offers: shown first on visitor page, in order ----
async function getBoosted(db){try{const v=JSON.parse(await getSetting(db,"boosted_offers")||"[]");
 return Array.isArray(v)?v.filter(x=>x&&x.key).slice(0,20).map(x=>({key:cap(x.key,120),name:cap(x.name||"",200)})):[];}catch{return[];}}
function applyBoost(offers,boosted){if(!boosted.length)return offers;
 const rank=new Map(boosted.map((b,i)=>[b.key,i]));
 return offers.map((o,i)=>({...o,boosted:rank.has(o.key),boost_order:rank.has(o.key)?rank.get(o.key):null,_i:i}))
  .sort((a,b)=>(a.boosted&&b.boosted)?a.boost_order-b.boost_order:a.boosted?-1:b.boosted?1:a._i-b._i)
  .map(({_i,...o})=>o);}
const previewCache = new Map();
const PREVIEW_UA = {
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
  ios: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  desktop: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
};
async function fetchPreviewOffers(db, country, device = "android") {
  const cc = String(country || "").toUpperCase();
  const dev = PREVIEW_UA[device] ? device : "android";
  const [uidRaw, keyRaw] = await Promise.all([getSetting(db, "adblue_user_id"), getSetting(db, "adblue_api_key")]);
  const userId = (uidRaw || "").trim(), apiKey = (keyRaw || "").trim();
  if (!userId || !apiKey) return { configured: false, offers: [], verified: false };
  const cacheKey = cc + "|" + dev;
  const hit = previewCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value;
  const params = new URLSearchParams({ user_id: userId, api_key: apiKey, s1: "preview", s2: cc,
    country: cc, country_code: cc, user_agent: PREVIEW_UA[dev],
    limit: "500", count: "500", max: "500", num: "500", per_page: "500" });
  try {
    const res = await fetch(`${ADBLUE_FEED}?${params}`, {
      headers: { accept: "application/json", "user-agent": PREVIEW_UA[dev] },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return hit ? hit.value : { configured: true, offers: [], verified: false };
    let text = await res.text();
    const j = text.match(/^[\w$.]+\((.*)\)\s*;?\s*$/s);
    if (j) text = j[1];
    const all = normalizeOffers(JSON.parse(text));
    let verified = false;
    const offers = all.filter(o => {
      if (o.countries && o.countries.length) {
        if (o.countries.includes(cc) || o.countries.includes("WW")) { verified = true; return true; }
        return false;
      }
      return true;
    }).sort((a, b) => b.payout - a.payout).slice(0, 500)
      .map(o => ({ key: o.key, name: o.name, payout: o.payout, image: o.image, requirement: o.requirement,
        category: o.category, device: o.device || dev, countries: o.countries || [] }));
    const value = { configured: true, offers, verified };
    if (previewCache.size > 200) previewCache.clear();
    previewCache.set(cacheKey, { at: Date.now(), value });
    return value;
  } catch { return hit ? hit.value : { configured: true, offers: [], verified: false }; }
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
function countryInfo(code) {
  const cc = String(code || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc) || cc === "XX" || cc === "T1") return null;
  const flag = String.fromCodePoint(...[...cc].map(ch => 0x1F1E6 + ch.charCodeAt(0) - 65));
  let name = cc;
  try { name = new Intl.DisplayNames(["en"], { type: "region" }).of(cc) || cc; } catch {}
  return { code: cc, flag, name };
}

// ---- Server-side VPN / proxy / datacenter detection (GiftCash Shield) ----
// Decision rules (explicit):
//  HARD BLOCK: known VPN/proxy operator, known VPN/hosting/datacenter ASN or
//    organisation, or proxycheck.io says proxy/VPN/hosting/Tor/residential-proxy.
//  WARNING (allowed): timezone/language mismatch, ambiguous/unknown network
//    organisation, IP-intelligence lookup unavailable, moderate risk score.
//  PASS: regular ISP/mobile network and no proxy signal.
// Timezone mismatch alone is NEVER treated as proof of VPN.
const VPN_ASNS = new Set([13335, 20940, 16625, 54113, 60068, 9009, 212238, 210644, 206092, 39351, 199524, 212151, 51852, 201814, 204287]);
const HOSTING_ASNS = new Set([15169, 396982, 19527, 36040, 16509, 14618, 8075, 14061, 16276, 24940, 20473, 63949, 32934, 714, 2906, 36351, 31898, 45102, 132203, 12876, 51167, 35540, 8560, 46606, 26347, 21859, 46475, 398101, 393406, 55286, 63199, 13649, 40676, 29802, 19318, 46562, 33438, 3223, 27589, 15003, 22612, 46844, 11798, 25761, 12129, 174, 3356, 1299, 2914, 3257, 5511, 1239, 701, 2828, 209, 3561, 7922, 20115, 22773, 7018, 22394, 12271, 11426, 7843, 11351, 5650, 6181, 6327, 6128, 10796, 5650]);
const DATACENTER_ASNS = new Set([...HOSTING_ASNS].filter(a => ![174,3356,1299,2914,3257,5511,1239,701,2828,209,3561,7922,20115,22773,7018,22394,12271,11426,7843,11351,5650,6181,6327,6128,10796].includes(a)));
const VPN_ORG_RE = /(nordvpn|expressvpn|surfshark|proton\s? ?vpn|mullvad|windscribe|cyberghost|private internet access|ipvanish|vyprvpn|tunnelbear|hotspot shield|hola networks|zenmate|astrill|torguard|ivpn|airvpn|perfect privacy|ovpn|azirevpn|cryptostorm|vpn|proxy|anonym|tor exit|private relay|warp)/i;
const HOSTING_ORG_RE = /(hosting|data ?center|datacenter|cloud|colocation|dedicated server|virtual private server|\bvps\b|digitalocean|linode|vultr|hetzner|ovh|amazon|aws|google cloud|microsoft azure|oracle cloud|alibaba cloud|tencent cloud|leaseweb|contabo|scaleway|upcloud|kamatera|hostinger|namecheap|godaddy|ionos|bluehost|siteground|dreamhost|liquid web|softlayer|akamai|fastly|cloudflare)/i;
const ISP_ORG_RE = /(telecom|mobile|cellular|broadband|cable|fiber|fibre|wireless|internet service|communications|grameenphone|banglalink|robi|teletalk|airtel|jio|vodafone|verizon|at&t|t-mobile|orange|telefonica|telstra|rogers|bell canada|comcast|spectrum|charter|cox|bt group|virgin media|sky broadband|deutsche telekom|kpn|telenor|telia|mts|megafon|beeline|claro|movistar|mtn|airtel africa|safaricom|globe telecom|smart communications|pldt|telkomsel|indosat|viettel|true corporation|ais|digi|maxis|celcom|starhub|singtel|ntt|softbank|kddi|sk telecom|kt corporation|lg uplus|china mobile|china telecom|china unicom|reliance|bsnl|ptcl|jazz|zong|telenor pakistan|ncell|dialog|sri lanka telecom|myanmar|mpt|ooredoo|etisalat|du |stc|mobily|zain|turkcell|turk telekom|magyar telekom|orange polska|play|plus|t-mobile polska|kyivstar|vodafone ukraine|lifecell|mts|velcom|a1|yettel|telekom srbija|hrvatski telekom|slovenia|telemach|telenor norway|ice|tre|tele2|elisa|dna|sonera|base|proximus|swisscom|sunrise|salt|a1 telekom|magenta|three|ee limited|o2|giffgaff|tesco mobile|lycamobile|lebara)/i;
function isPublicIp(ip) {
  const s = String(ip || "").trim();
  if (!s || s === "unknown") return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const p = s.split(".").map(Number);
    if (p.some(n => n > 255)) return false;
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
    if (p[0] >= 224) return false;
    return true;
  }
  if (s.includes(":")) return !/^(::1|fe80:|fc|fd)/i.test(s);
  return false;
}
function classifyNetwork(asn, org) {
  const a = Number(asn) || 0;
  const o = cap(org || "", 160).trim();
  if (a && VPN_ASNS.has(a)) return { status: "fail", kind: "vpn", detail: `VPN/proxy detected — turn it off and try again. Network: ${o || "known VPN/relay network"} (AS${a}).` };
  if (o && VPN_ORG_RE.test(o)) return { status: "fail", kind: "vpn", detail: `VPN/proxy detected — turn it off and try again. Network: ${o}${a ? " (AS" + a + ")" : ""}.` };
  if (a && DATACENTER_ASNS.has(a)) return { status: "warn", kind: "datacenter", detail: `Datacenter/hosting network (${o || "hosting network"}, AS${a}) — fix: turn off VPN/proxy and use your normal mobile/home internet, or the reward may be rejected.` };
  if (o && HOSTING_ORG_RE.test(o)) return { status: "warn", kind: "datacenter", detail: `Datacenter/hosting network (${o}${a ? ", AS" + a : ""}) — fix: turn off VPN/proxy and use your normal mobile/home internet, or the reward may be rejected.` };
  if (o && ISP_ORG_RE.test(o)) return { status: "pass", kind: "isp", detail: `Regular ISP/mobile network: ${o}${a ? " (AS" + a + ")" : ""}.` };
  if (o || a) return { status: "warn", kind: "unknown", detail: `Network type could not be fully verified${o ? ": " + o : ""}${a ? " (AS" + a + ")" : ""}. If you use a VPN/proxy, turn it off or the reward may be rejected.` };
  return { status: "warn", kind: "unknown", detail: "Network type could not be verified. If you use a VPN/proxy, turn it off or the reward may be rejected." };
}
async function proxycheckLookup(ip) {
  // proxycheck.io, no API key: 100 queries/day per querying IP (free key = 1,000/day).
  // Only the visitor IP is sent, tag=0, 2.5s timeout; any failure falls back to
  // Cloudflare ASN/organisation heuristics above. Verdicts are cached in D1 (hashed IP).
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch(`https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&asn=1&risk=1&tag=0`, {
      headers: { accept: "application/json", "user-agent": "GiftCashShield/1.0" }, signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    if (!j || (j.status !== "ok" && j.status !== "warning")) return null;
    const row = j[ip] || Object.values(j).find(v => v && typeof v === "object") || null;
    if (!row) return null;
    const type = cap(row.type || "", 60);
    const provider = cap(row.provider || row.organisation || row.organization || "", 120);
    const risk = Number(row.risk) || 0;
    if (/hosting/i.test(type) && String(row.proxy || "").toLowerCase() !== "yes")
      return { status: "warn", kind: "datacenter", detail: `Datacenter/hosting network${provider ? " (" + provider + ")" : ""} — fix: turn off VPN/proxy and use your normal mobile/home internet, or the reward may be rejected.` };
    if (String(row.proxy || "").toLowerCase() === "yes" || /vpn|proxy|tor|compromised|scraper/i.test(type))
      return { status: "fail", kind: "vpn", detail: `VPN/proxy detected — turn it off and try again.${type ? " Type: " + type + "." : ""}${provider ? " Network: " + provider + "." : ""}` };
    if (risk >= 66) return { status: "warn", kind: "risk", detail: `This network looks risky (risk ${risk}/100). If you use a VPN/proxy, turn it off or the reward may be rejected.` };
    return { status: "pass", kind: "isp", detail: `No VPN/proxy signal found${provider ? " — network: " + provider : ""}.` };
  } catch { return null; }
}
async function vpnVerdict(request, db) {
  const cf = request.cf || {};
  const asn = Number(cf.asn) || 0;
  const org = cap(cf.asOrganization || "", 160);
  const local = classifyNetwork(asn, org);
  if (local.status === "fail") return { ...local, asn, org, source: "cloudflare-asn" };
  const ip = request.headers.get("cf-connecting-ip") || "";
  if (!isPublicIp(ip)) return { ...local, asn, org, source: "cloudflare-asn" };
  const ipHash = await sha256hex("gc-ip:" + ip);
  try {
    const cached = await db.prepare(`SELECT status, kind, detail, exp FROM ip_checks WHERE ip_hash=?`).bind(ipHash).first();
    if (cached && Number(cached.exp) > Date.now())
      return { status: cached.status, kind: cached.kind, detail: cached.detail, asn, org, source: "cache" };
  } catch {}
  const remote = await proxycheckLookup(ip);
  if (!remote) return { ...local, asn, org, source: "cloudflare-asn-fallback" };
  if (local.kind === "datacenter" && remote.status === "pass") return { ...local, asn, org, source: "cloudflare-asn" };
  try {
    await db.prepare(`INSERT INTO ip_checks(ip_hash,status,kind,detail,exp,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(ip_hash) DO UPDATE SET status=excluded.status, kind=excluded.kind, detail=excluded.detail, exp=excluded.exp, created_at=excluded.created_at`)
      .bind(ipHash, remote.status, remote.kind, cap(remote.detail, 300), Date.now() + 6 * 3600 * 1000, Date.now()).run();
  } catch {}
  return { ...remote, asn, org, source: "proxycheck" };
}
const TZ_EXPECTED = { BD:["Asia/Dhaka","Asia/Dacca"], IN:["Asia/Kolkata","Asia/Calcutta"], PK:["Asia/Karachi"], US:["America/","Pacific/Honolulu"], GB:["Europe/London"], CA:["America/"], AU:["Australia/"], DE:["Europe/Berlin"], FR:["Europe/Paris"], BR:["America/"], ID:["Asia/Jakarta","Asia/Makassar","Asia/Jayapura"], PH:["Asia/Manila"], NG:["Africa/Lagos"], KE:["Africa/Nairobi"], ZA:["Africa/Johannesburg"], MX:["America/"], ES:["Europe/Madrid"], IT:["Europe/Rome"], NL:["Europe/Amsterdam"], AE:["Asia/Dubai"], SA:["Asia/Riyadh"], TR:["Europe/Istanbul","Asia/Istanbul"], EG:["Africa/Cairo"], VN:["Asia/Ho_Chi_Minh","Asia/Saigon"], TH:["Asia/Bangkok"], MY:["Asia/Kuala_Lumpur"], SG:["Asia/Singapore"], JP:["Asia/Tokyo"], KR:["Asia/Seoul"], CN:["Asia/Shanghai"], RU:["Europe/Moscow","Asia/"], PL:["Europe/Warsaw"], UA:["Europe/Kyiv","Europe/Kiev"], NP:["Asia/Kathmandu"], LK:["Asia/Colombo"], MM:["Asia/Yangon","Asia/Rangoon"], KH:["Asia/Phnom_Penh"], GH:["Africa/Accra"], TZ:["Africa/Dar_es_Salaam"], UG:["Africa/Kampala"], MA:["Africa/Casablanca"], DZ:["Africa/Algiers"], IQ:["Asia/Baghdad"], IR:["Asia/Tehran"], AF:["Asia/Kabul"], UZ:["Asia/Tashkent"], KZ:["Asia/Almaty","Asia/Qyzylorda"], RO:["Europe/Bucharest"], SE:["Europe/Stockholm"], NO:["Europe/Oslo"], DK:["Europe/Copenhagen"], FI:["Europe/Helsinki"], PT:["Europe/Lisbon"], GR:["Europe/Athens"], CZ:["Europe/Prague"], HU:["Europe/Budapest"], IE:["Europe/Dublin"], NZ:["Pacific/Auckland"], CH:["Europe/Zurich"], AT:["Europe/Vienna"], BE:["Europe/Brussels"] };
const LANG_EXPECTED = { BD:["bn","en"], IN:["hi","en","bn","ta","te","mr","gu","kn","ml","pa","ur"], PK:["ur","en"], US:["en","es"], GB:["en"], CA:["en","fr"], AU:["en"], DE:["de"], FR:["fr"], BR:["pt"], ID:["id","en"], PH:["en","fil","tl"], NG:["en"], KE:["en","sw"], ZA:["en","af","zu","xh"], MX:["es"], ES:["es"], IT:["it"], NL:["nl"], AE:["ar","en"], SA:["ar"], TR:["tr"], EG:["ar"], VN:["vi"], TH:["th"], MY:["ms","en"], SG:["en","ms","zh","ta"], JP:["ja"], KR:["ko"], CN:["zh"], RU:["ru"], PL:["pl"], UA:["uk","ru"], NP:["ne","en"], LK:["si","ta","en"], MM:["my"], KH:["km"], GH:["en"], TZ:["sw","en"], UG:["en","sw"], MA:["ar","fr"], DZ:["ar","fr"], IQ:["ar"], IR:["fa"], AF:["ps","fa"], UZ:["uz","ru"], KZ:["kk","ru"], RO:["ro"], SE:["sv"], NO:["no","nb","nn"], DK:["da"], FI:["fi","sv"], PT:["pt"], GR:["el"], CZ:["cs"], HU:["hu"], IE:["en","ga"], NZ:["en","mi"], CH:["de","fr","it"], AT:["de"], BE:["nl","fr","de"] };
async function shieldSettings(db) {
  const tz = await getSetting(db, "shield_tz_block");
  const warn = Number(await getSetting(db, "shield_warn_score"));
  const block = Number(await getSetting(db, "shield_block_score"));
  return {
    // Pobitra order 2026-12-21: timezone mismatch = block early. Admin can turn off.
    tzBlock: tz === null || tz === undefined || tz === "" ? true : tz !== "0",
    warnScore: Number.isFinite(warn) && warn >= 1 && warn <= 100 ? warn : 25,
    blockScore: Number.isFinite(block) && block >= 1 && block <= 200 ? block : 50,
  };
}
// Pobitra order 2026-12-23: Shield simplified so real people are not blocked
// by device trivia. HARD BLOCK only: IP risk (VPN/proxy, datacenter/hosting,
// high threat score) + timezone mismatch vs IP country. Language mismatch is
// a strong warning. Everything else (headless/emulator/fingerprint/screen/
// platform/cookies/network/multi-identity) is WARNING ONLY, never Blocked,
// and the risk score alone never blocks.
// Current UTC offset (minutes east) for an IANA zone, or null if unknown.
function tzOffsetForZone(zone, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(now).reduce((a, x) => (a[x.type] = x.value, a), {});
    const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
    return Math.round((asUTC - now.getTime()) / 60000);
  } catch { return null; }
}
function shieldRisk(request, signals, vpn, opts = {}) {
  const ua = cap(request.headers.get("user-agent") || "", 400);
  const cc = String((request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "").toUpperCase();
  const s = signals && typeof signals === "object" ? signals : {};
  const warnScore = opts.warnScore || 25, blockScore = opts.blockScore || 50;
  let score = 0; const breakdown = []; let hard = "";
  const add = (points, label) => { score += points; breakdown.push({ label, points }); };
  if (vpn && vpn.status === "fail") {
    add(50, "VPN/proxy network");
    hard = vpn.detail;
  } else if (vpn && vpn.kind === "datacenter") {
    add(50, "datacenter/hosting network");
    hard = vpn.detail;
  }
  else if (vpn && vpn.status === "pass" && vpn.kind === "isp") add(-20, "residential/mobile ISP");
  else if (vpn && vpn.status === "warn") add(10, "network type not verified");
  const threat = Number(request.cf && request.cf.threatScore) || 0;
  if (threat >= 50) {
    add(50, "high network threat score");
    hard = hard || "This IP/network has a high threat score. Use a clean mobile/home connection (no VPN/proxy), then try again.";
  }
  else if (threat >= 25) add(15, "network threat score");
  else if (threat >= 10) add(5, "network threat score");
  if (s.webdriver === true || /HeadlessChrome|PhantomJS|Selenium|Puppeteer|Playwright/i.test(ua))
    add(30, "headless/automated browser"); // warning only (2026-12-23)
  const renderer = cap(s.renderer || "", 160);
  if (/BlueStacks|Nox|MuMu|Genymotion|sdk_gphone|Emulator|Android SDK built for/i.test(ua) ||
      /BlueStacks|Nox|MuMu|Genymotion|sdk_gphone|Android Emulator/i.test(renderer))
    add(30, "emulator"); // warning only (2026-12-23)
  const tz = cap(s.timezone || "", 80);
  const zones = TZ_EXPECTED[cc];
  // iPhone/Safari gap (2026-12-25): zone NAME alone can look right while
  // the device clock offset is wrong (manual time / wrong region), and
  // some iOS in-app browsers send no zone name at all. Cross-check the
  // device UTC offset the client reports against the real offset.
  const tzOff = Number(s.tz_offset);
  const hasOff = Number.isFinite(tzOff) && Math.abs(tzOff) <= 14 * 60;
  const tzHard = (detail) => { add(30, "timezone does not match IP country");
    if (opts.tzBlock !== false) hard = hard || detail; };
  if (zones && tz && !zones.some(z => tz.indexOf(z) === 0)) {
    tzHard(`Timezone mismatch: your IP country is ${cc} but device timezone is ${tz}. Turn off VPN/proxy and set the correct timezone, then try again.`);
  } else if (tz && hasOff) {
    const expected = tzOffsetForZone(tz);
    if (expected !== null && Math.abs(tzOff - expected) > 1)
      tzHard(`Timezone mismatch: device timezone is ${tz} but its clock offset does not match that timezone. Set date & time to automatic, turn off VPN/proxy, then try again.`);
  } else if (zones && !tz && hasOff) {
    const expected = zones.filter(z => z.includes("/") && !z.endsWith("/"))
      .map(z => tzOffsetForZone(z)).filter(v => v !== null);
    if (expected.length && !expected.some(v => Math.abs(tzOff - v) <= 1))
      tzHard(`Timezone mismatch: your IP country is ${cc} but device clock offset does not match it. Set date & time to automatic, turn off VPN/proxy, then try again.`);
    else if (!expected.length) add(10, "timezone unavailable");
  } else if (zones && !tz) add(10, "timezone unavailable");
  const lang = cap(s.language || "", 20).toLowerCase().split("-")[0];
  const langs = LANG_EXPECTED[cc];
  if (langs && lang && !langs.includes(lang)) add(30, "browser language does not match IP country"); // strong warning, not block alone
  const platform = cap(s.platform || "", 60);
  if (platform && /Android/i.test(ua) && !/android|linux/i.test(platform)) add(20, "device platform does not match browser");
  if (platform && /iPhone|iPad/i.test(ua) && !/iphone|ipad|ios|mac/i.test(platform)) add(20, "device platform does not match browser");
  if (platform && /Windows/i.test(ua) && !/win/i.test(platform)) add(20, "device platform does not match browser");
  if (/SwiftShader|llvmpipe|Software Rasterizer/i.test(renderer)) add(30, "software graphics renderer (virtual machine sign)");
  if (!s.fingerprint && !renderer) add(20, "canvas/WebGL fingerprint unavailable");
  else if (!s.fingerprint) add(10, "canvas fingerprint unavailable");
  const sw = Number(s.screen_w) || 0, sh = Number(s.screen_h) || 0;
  if (!sw || !sh) add(15, "screen size unavailable");
  if (/Android|iPhone/i.test(ua) && Number(s.touch) === 0) add(10, "mobile browser without touch points");
  const cores = Number(s.cores) || 0;
  if (cores && cores < 2) add(5, "very low CPU thread count");
  const multi = Number(opts.multiAccounts) || 0;
  if (multi >= 2) add(30, "same device used by multiple visitor identities");
  else if (multi === 1) add(15, "same device used by another visitor identity");
  score = Math.max(0, Math.min(100, score));
  const reasons = breakdown.filter(b => b.points > 0).map(b => b.label);
  // Score alone never blocks (2026-12-23): only IP risk + timezone hard-block.
  const FIXES = {
    "VPN/proxy network": "turn off VPN/proxy",
    "datacenter/hosting network": "use normal mobile/home internet (no VPN/proxy)",
    "network type not verified": "use normal mobile/home internet (no VPN/proxy)",
    "high network threat score": "change to a clean mobile/home connection",
    "network threat score": "use a clean mobile/home connection",
    "headless/automated browser": "use a normal browser",
    "emulator": "use a real phone/computer",
    "timezone does not match IP country": "set device timezone to your IP country",
    "timezone unavailable": "allow timezone in browser settings",
    "browser language does not match IP country": "set browser language to your country language",
    "device platform does not match browser": "use a real device, no spoofing",
    "software graphics renderer (virtual machine sign)": "use a real device, no virtual machine",
    "canvas/WebGL fingerprint unavailable": "allow canvas/WebGL in browser",
    "canvas fingerprint unavailable": "allow canvas in browser",
    "screen size unavailable": "use a normal browser window",
    "mobile browser without touch points": "use a real phone",
    "very low CPU thread count": "use a real device",
    "same device used by multiple visitor identities": "use one account/device only",
    "same device used by another visitor identity": "use one account/device only",
  };
  const fixes = [...new Set(reasons.map(r => FIXES[r]).filter(Boolean))];
  // A single strong warning signal (>=30) warns even if the ISP bonus
  // pulled the total score below the warn threshold.
  const tier = hard ? "block" : (score >= warnScore || breakdown.some(b => b.points >= 30)) ? "warn" : "pass";
  const warning_detail = tier === "warn"
    ? "Risk score " + score + "/100 (" + reasons.join(", ") + "). Fix: " + fixes.join("; ") + "."
    : "";
  if (hard && !/offer access/i.test(hard))
    hard = hard + " Only offer access is blocked — browsing, login and withdraw still work.";
  return { score, reasons, breakdown, fixes, hard, tier, warning: tier === "warn", warning_detail };
}
async function issueShieldPass(db, clickToken, request, fpHash) {
  const token = randToken(24);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  await db.prepare(`INSERT INTO shield_passes(token_hash,click_token,ip_hash,ua_hash,fp_hash,exp,used_at,created_at) VALUES(?,?,?,?,?,?,NULL,?)`)
    .bind(await sha256hex(token), clickToken, await sha256hex("gc-ip:" + ip),
      await sha256hex(cap(request.headers.get("user-agent") || "", 400)), fpHash || "",
      Date.now() + 30 * 24 * 3600 * 1000, Date.now()).run(); // 30d pass: Pobitra 2026-12-25 — pass must not expire before offers complete; one-time, click+UA bound, IP re-checked at open
  return token;
}
function shieldBlockedPage(detail) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
<title>Bullet Shield — Blocked</title>
<meta name="robots" content="noindex,nofollow">
<style>${SHIELD_CSS}.expired{max-width:520px;margin:12vh auto;padding:28px 24px;text-align:center;background:linear-gradient(180deg,#101f3d,#0a1428);border:1px solid rgba(248,113,113,.4);border-radius:22px}.expired h1{font-size:22px;margin:0 0 10px}.expired p{color:#a9bde0;line-height:1.65}.expired a{display:inline-block;margin-top:16px;padding:14px 26px;border-radius:13px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;text-decoration:none}</style></head><body>
<div class="expired"><h1>🛡️ Offer blocked by Bullet Shield</h1>
<p>${escHtml(detail || "A protection check failed. Turn off VPN/proxy and try again from the GiftCash page.")}</p>
<a href="/">← Back to GiftCash</a></div>
</body></html>`;
}

// ---- GiftCash Shield: honest device/browser checks before an offer opens ----
// Direct protected link /p/<token>: the real offer link is stored server-side in
// D1 (clicks table) and is NEVER sent to the client. Browser checks + server
// VPN/risk verdict issue a short-lived one-time pass; only then does
// /api/shield/open/<token> redirect to the real offer (VPN re-checked there).
function shieldScript() {
  return `var shieldLink='',shieldName='';
function shieldEsc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function webglInfo(){try{var c=document.createElement('canvas');var gl=c.getContext('webgl')||c.getContext('experimental-webgl');if(!gl)return null;var ext=gl.getExtension('WEBGL_debug_renderer_info');var r=ext?String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)||''):'';return{renderer:r};}catch(e){return null;}}
function canvasHash(){try{var c=document.createElement('canvas');c.width=220;c.height=60;var x=c.getContext('2d');x.fillStyle='#123';x.fillRect(0,0,220,60);x.font='16px Arial';x.fillStyle='#4ade80';x.fillText('GiftCash Shield ✓',8,28);x.fillStyle='rgba(56,189,248,.7)';x.beginPath();x.arc(180,30,16,0,7);x.fill();var d=c.toDataURL();var h=0;for(var i=0;i<d.length;i++){h=((h<<5)-h+d.charCodeAt(i))|0;}return ('0000000'+(h>>>0).toString(16)).slice(-8);}catch(e){return '';}}
function shieldSignals(){
 var gl=webglInfo();var tz='';try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||'';}catch(e){}
 var plat='';try{plat=(navigator.userAgentData&&navigator.userAgentData.platform)||navigator.platform||'';}catch(e){}
 return{webdriver:navigator.webdriver===true,timezone:tz,tz_offset:-new Date().getTimezoneOffset(),language:(navigator.languages&&navigator.languages[0])||navigator.language||'',
 platform:plat,renderer:gl?gl.renderer:'',fingerprint:canvasHash(),screen_w:screen.width||0,screen_h:screen.height||0,
 touch:navigator.maxTouchPoints||0,cores:navigator.hardwareConcurrency||0};
}
var TZMAP={BD:['Asia/Dhaka','Asia/Dacca'],IN:['Asia/Kolkata','Asia/Calcutta'],PK:['Asia/Karachi'],US:['America/','Pacific/Honolulu'],GB:['Europe/London'],CA:['America/'],AU:['Australia/'],DE:['Europe/Berlin'],FR:['Europe/Paris'],BR:['America/'],ID:['Asia/Jakarta','Asia/Makassar','Asia/Jayapura'],PH:['Asia/Manila'],NG:['Africa/Lagos'],KE:['Africa/Nairobi'],ZA:['Africa/Johannesburg'],MX:['America/'],ES:['Europe/Madrid'],IT:['Europe/Rome'],NL:['Europe/Amsterdam'],AE:['Asia/Dubai'],SA:['Asia/Riyadh'],TR:['Europe/Istanbul','Asia/Istanbul'],EG:['Africa/Cairo'],VN:['Asia/Ho_Chi_Minh','Asia/Saigon'],TH:['Asia/Bangkok'],MY:['Asia/Kuala_Lumpur'],SG:['Asia/Singapore'],JP:['Asia/Tokyo'],KR:['Asia/Seoul'],CN:['Asia/Shanghai'],RU:['Europe/Moscow','Asia/'],PL:['Europe/Warsaw'],UA:['Europe/Kyiv','Europe/Kiev'],AR:['America/Argentina','America/Buenos_Aires'],CO:['America/Bogota'],CL:['America/Santiago'],PE:['America/Lima'],NP:['Asia/Kathmandu'],LK:['Asia/Colombo'],MM:['Asia/Yangon','Asia/Rangoon'],KH:['Asia/Phnom_Penh'],GH:['Africa/Accra'],TZ:['Africa/Dar_es_Salaam'],UG:['Africa/Kampala'],MA:['Africa/Casablanca'],DZ:['Africa/Algiers'],IQ:['Asia/Baghdad'],IR:['Asia/Tehran'],AF:['Asia/Kabul'],UZ:['Asia/Tashkent'],KZ:['Asia/Almaty','Asia/Qyzylorda'],RO:['Europe/Bucharest'],SE:['Europe/Stockholm'],NO:['Europe/Oslo'],DK:['Europe/Copenhagen'],FI:['Europe/Helsinki'],PT:['Europe/Lisbon'],GR:['Europe/Athens'],CZ:['Europe/Prague'],HU:['Europe/Budapest'],IE:['Europe/Dublin'],NZ:['Pacific/Auckland'],CH:['Europe/Zurich'],AT:['Europe/Vienna'],BE:['Europe/Brussels']};
function shieldChecks(){
 var ua=navigator.userAgent||'';
 var ov=document.getElementById('shieldOverlay');
 var cc=(ov&&ov.dataset.cc)||'';
 var country=(ov&&ov.dataset.country)||'';
 var tz='';try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||'';}catch(e){}
 var gl=webglInfo();
 return [
 {title:'Offer device',desc:'Checking that this device and browser can open the offer…',run:function(){
   var plat=/Android/i.test(ua)?'Android':/iPhone|iPad|iPod/i.test(ua)?'iOS':/Windows/i.test(ua)?'Windows':/Macintosh|Mac OS/i.test(ua)?'macOS':/Linux/i.test(ua)?'Linux':'Unknown device';
   var mob=/Mobile|Android|iPhone/i.test(ua)?'Mobile':'Desktop / tablet';
   if(plat==='Unknown device')return{st:'warn',detail:'Device type could not be identified from the browser. You can continue, but the offer may not credit.'};
   return{st:'pass',detail:plat+' • '+mob+' • touch points: '+(navigator.maxTouchPoints||0)};
 }},
 {title:'Automated browser',desc:'Checking the browser signature for automated traffic…',run:function(){
   if(navigator.webdriver===true||window.__webdriver_evaluate||window.__selenium_evaluate||window.callSelenium||document.__webdriver_script_fn||window.domAutomation||window.domAutomationController)return{st:'warn',detail:'Automated browser (webdriver) sign — warning only. Use a normal browser or the reward may be rejected.'};
   if(/HeadlessChrome|PhantomJS|Selenium|Puppeteer|Playwright/i.test(ua))return{st:'warn',detail:'Headless / automated browser sign — warning only. Open the offer in a normal browser or the reward may be rejected.'};
   if(/Chrome\\//.test(ua)&&!/Mobile|Android/i.test(ua)&&navigator.plugins&&navigator.plugins.length===0&&!(navigator.mimeTypes&&navigator.mimeTypes.length))return{st:'warn',detail:'Desktop Chrome with no plugins/mime types — unusual, but not blocked.'};
   if(!navigator.languages||!navigator.languages.length)return{st:'warn',detail:'Browser language list is empty — unusual, but not blocked.'};
   return{st:'pass',detail:'Normal browser signature, language: '+navigator.languages[0]};
 }},
 {title:'VPN / proxy detection',desc:'Server is checking whether this connection is a VPN, proxy, or datacenter…',run:function(){
   return fetch('/api/shield/vpn',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
     if(j.status==='fail'||j.kind==='datacenter')return{st:'fail',detail:j.detail||'VPN/proxy detected — turn it off and try again.'};
     if(j.status==='warn')return{st:'warn',detail:j.detail||'Network type could not be fully verified.'};
     return{st:'pass',detail:j.detail||'No VPN/proxy signal found.'};
   }).catch(function(){return{st:'warn',detail:'VPN check could not finish. If you use a VPN/proxy, turn it off or the reward may be rejected.'};});
 }},
 {title:'Country / timezone / language',desc:'Checking that your country, IP, timezone, and language match…',run:function(){
   if(!cc)return{st:'warn',detail:'Country could not be detected. Timezone: '+(tz||'unknown')+'. If you use a VPN/proxy, turn it off.'};
   var zones=TZMAP[cc];
   if(zones&&tz){var ok=zones.some(function(z){return tz.indexOf(z)===0;});
     if(!ok)return{st:'fail',detail:'IP country is '+(country||cc)+' but device timezone is '+tz+'. Timezone must match your IP country — turn VPN/proxy off and set the correct timezone.'};
     return{st:'pass',detail:(country||cc)+' • timezone '+tz+' matches.'};}
   return{st:'pass',detail:(country||cc)+' detected • timezone '+(tz||'unknown')+'.'};
 }},
 {title:'Emulator detection',desc:'Checking for BlueStacks, Nox, MuMu, and similar emulators…',run:function(){
   if(/BlueStacks|Nox|MuMu|Genymotion|sdk_gphone|Emulator|Android SDK built for/i.test(ua))return{st:'warn',detail:'Emulator sign — warning only. Use a real phone or computer or the reward may be rejected.'};
   var r=gl?gl.renderer:'';
   if(/SwiftShader|llvmpipe|Software Rasterizer/i.test(r))return{st:'warn',detail:'Software graphics renderer ('+r+') — virtual machine sign, warning only. Use a real device or the reward may be rejected.'};
   if(/BlueStacks|Nox|MuMu|Genymotion|sdk_gphone|Android Emulator/i.test(r))return{st:'warn',detail:'Emulator graphics sign ('+r+') — warning only. Use a real phone or computer or the reward may be rejected.'};
   return{st:'pass',detail:'No emulator signature found.'+(r?' Graphics: '+r.slice(0,70):'')};
 }},
 {title:'Device & screen',desc:'Checking screen resolution, touch, architecture, and display…',run:function(){
   var w=screen.width||0,h=screen.height||0;
   if(!w||!h)return{st:'warn',detail:'Screen size could not be read — warning only, you can continue.'};
   return{st:'pass',detail:w+'×'+h+' • pixel ratio '+(window.devicePixelRatio||1)+' • '+(screen.colorDepth||24)+'-bit colour • CPU threads '+(navigator.hardwareConcurrency||'unknown')};
 }},
 {title:'Browser fingerprint',desc:'Checking Canvas, WebGL, memory, plugins, and browser features…',run:function(){
   var hash=canvasHash();var hash2=canvasHash();
   if(hash&&hash2&&hash!==hash2)return{st:'warn',detail:'Canvas fingerprint changed between reads — possible fingerprint spoofing.'};
   if(!hash&&!gl)return{st:'warn',detail:'Canvas and WebGL are blocked. The offer may not verify correctly.'};
   if(!hash)return{st:'warn',detail:'Canvas fingerprint blocked by the browser. The offer may not verify correctly.'};
   return{st:'pass',detail:'Fingerprint ID '+hash+(gl?' • WebGL available':' • WebGL unavailable')+(navigator.deviceMemory?' • memory ~'+navigator.deviceMemory+' GB':'')};
 }},
 {title:'Network connection',desc:'Checking that the connection is live and stable…',run:function(){
   // navigator.onLine is unreliable on hotspot/VPN links (Android can report
   // offline while traffic flows fine), so it must never hard-block alone.
   // Real proof = a successful response from our own server; retry the ping
   // for slow proxy links. If every ping fails this is only a warning — the
   // server pass request in finish() still fails closed with no contact.
   var c=navigator.connection;
   var label=c&&c.effectiveType?' • connection type '+c.effectiveType+(c.downlink?' • ~'+c.downlink+' Mbps':''):'';
   function ping(left){
     var ctl=('AbortController' in window)?new AbortController():null;
     var timer=ctl?setTimeout(function(){ctl.abort();},6000):null;
     return fetch('/health',{cache:'no-store',signal:ctl?ctl.signal:undefined}).then(function(r){
       if(timer)clearTimeout(timer);
       if(r&&r.ok)return{st:'pass',detail:'Online • server reachable'+label};
       throw new Error('bad status');
     }).catch(function(){
       if(timer)clearTimeout(timer);
       if(left>0)return ping(left-1);
       return{st:'warn',detail:'Connection looks unstable — server ping did not answer. The final server check will decide; if this keeps happening, reconnect and try again.'};
     });
   }
   return ping(2);
 }},
 {title:'Cookies & storage',desc:'Checking that tracking cookies and storage can work…',run:function(){
   var store=false;try{localStorage.setItem('gc_shield_test','1');store=localStorage.getItem('gc_shield_test')==='1';localStorage.removeItem('gc_shield_test');}catch(e){}
   if(!navigator.cookieEnabled&&!store)return{st:'warn',detail:'Cookies and storage are blocked — the advertiser may not be able to credit your reward.'};
   if(!navigator.cookieEnabled)return{st:'warn',detail:'Cookies are disabled — the advertiser may not be able to credit your reward.'};
   return{st:'pass',detail:'Cookies enabled'+(store?' • storage working':'')+'.'};
 }}
 ];
}
var shieldRunning=false,shieldTimer=null;
function cancelShieldRedirect(){if(shieldTimer){clearInterval(shieldTimer);shieldTimer=null;}}
function runShield(link,name){
 if(!link||shieldRunning)return;
 var tokenMatch=String(link).match(/^\\/p\\/([A-Za-z0-9_-]{8,64})$/);
 var clickToken=tokenMatch?tokenMatch[1]:'';
 var openUrl='';
 shieldRunning=true;
 var ov=document.getElementById('shieldOverlay'),card=document.getElementById('shieldCard'),
 badge=document.getElementById('shieldBadge'),title=document.getElementById('shieldTitle'),
 sub=document.getElementById('shieldSub'),list=document.getElementById('shieldList'),
 count=document.getElementById('shieldCount'),pct=document.getElementById('shieldPct'),
 fill=document.getElementById('shieldFill'),cont=document.getElementById('shieldContinue'),
 icon=document.getElementById('shieldIcon');
 card.classList.remove('ok','blocked','redirecting');badge.className='shieldBadge run';badge.textContent='● Checking';
 title.textContent='Bullet Shield — checking your device…';
 sub.textContent='Real device & browser checks before the offer opens.';
 cont.disabled=true;cont.textContent='Checking…';
 var checks=shieldChecks();
 list.innerHTML=checks.map(function(c,i){return '<div class="chk" id="chk'+i+'"><span class="chkIco"></span><div class="chkBody"><div class="chkTitle"><span class="chkName">'+shieldEsc(c.title)+'</span><span class="chkTag">Pending</span></div><div class="chkDetail">'+shieldEsc(c.desc)+'</div></div></div>';}).join('');
 ov.classList.add('open');document.body.style.overflow='hidden';
 var i=0,passed=0,warned=0,failed=0;
 function finish(){
   shieldRunning=false;
   if(failed===0&&!clickToken){failed=1;}
   if(failed===0){
     sub.textContent='Device checks done — server is verifying VPN/proxy and risk before issuing your pass…';
     fetch('/api/shield/pass/'+encodeURIComponent(clickToken),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(shieldSignals())})
     .then(function(r){return r.json().then(function(j){return{status:r.status,j:j};});})
     .then(function(out){
       if(!out.j||!out.j.ok){
         failed=1;card.classList.remove('ok','redirecting');card.classList.add('blocked');
         badge.className='shieldBadge block';badge.textContent='● Blocked';
         title.textContent='Offer blocked by Bullet Shield';
         sub.textContent=(out.j&&out.j.detail)||'Server protection check failed. Turn off VPN/proxy and try again.';
         cont.disabled=true;cont.textContent='Blocked';
         icon.innerHTML='<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fca5a5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="m9.5 9.5 5 5m0-5-5 5"/></svg>';
         return;
       }
       openUrl=out.j.open_url;
       if(out.j.warning&&warned===0)warned=1;
       if(out.j.warning_detail)window.__shieldWarnDetail=out.j.warning_detail;
       verified();
     }).catch(function(){
       failed=1;card.classList.add('blocked');badge.className='shieldBadge block';badge.textContent='● Blocked';
       title.textContent='Offer blocked by Bullet Shield';
       sub.textContent='Server protection check could not finish. Check your connection and try again.';
       cont.disabled=true;cont.textContent='Blocked';
     });
     return;
   }
   blocked();
   count.textContent=passed+' of '+checks.length+' checks passed';
   pct.textContent='100%';fill.style.width='100%';
 }
 function blocked(){
     card.classList.add('blocked');badge.className='shieldBadge block';badge.textContent='● Blocked';
     title.textContent='Offer blocked on this device';
     sub.textContent=clickToken?'A protection check failed (see below). Fix it and try again — opening the offer now would not credit your reward.':'This offer link is not a protected GiftCash link, so it cannot be opened safely. Go back and open the offer again.';
     cont.disabled=true;cont.textContent='Blocked';
     icon.innerHTML='<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fca5a5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="m9.5 9.5 5 5m0-5-5 5"/></svg>';
 }
 function verified(){
     card.classList.add('ok');card.classList.add('redirecting');
     badge.className='shieldBadge pass';badge.textContent='● Verified';
     title.textContent=warned>0?'Bullet Shield Verified — with warnings':'✅ Bullet Shield Verified';
     cont.disabled=false;
     icon.innerHTML='<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="m9 11.5 2 2 4-4"/></svg>';
     var left=warned>0?5:3;
     function tick(){
       sub.textContent=(warned>0?'⚠️ '+(window.__shieldWarnDetail||'Yellow warning can affect your reward.')+' ':'Device looks genuine. ')+'Opening in '+left+'… Back to cancel.';
       cont.textContent='Open Offer Now ('+left+') →';
       if(left<=0){cancelShieldRedirect();location.href=openUrl;return;}
       left--;
     }
     tick();
     shieldTimer=setInterval(tick,1000);
 }
 function step(){
   if(i>=checks.length){finish();return;}
   var row=document.getElementById('chk'+i);
   row.classList.add('run');
   setTimeout(function(){
     var runRes;try{runRes=checks[i].run();}catch(e){runRes={st:'warn',detail:'This check could not finish on your browser.'};}
     Promise.resolve(runRes).catch(function(){return{st:'warn',detail:'This check could not finish on your browser.'};}).then(function(res){
     row.classList.remove('run');row.classList.add(res.st);
     row.querySelector('.chkIco').textContent=res.st==='pass'?'✓':res.st==='warn'?'!':'✕';
     row.querySelector('.chkTag').textContent=res.st==='pass'?'Passed':res.st==='warn'?'Warning':'Failed';
     row.querySelector('.chkDetail').textContent=res.detail;
     if(res.st==='pass')passed++;else if(res.st==='warn')warned++;else failed++;
     i++;
     count.textContent=passed+' of '+checks.length+' checks passed';
     var p=Math.round(i/checks.length*100);pct.textContent=p+'%';fill.style.width=p+'%';
     step();
     });
   },360);
 }
 cont.onclick=function(){
   if(cont.disabled||!openUrl)return;
   cancelShieldRedirect();
   location.href=openUrl;
 };
 step();
}
function closeShield(){
 cancelShieldRedirect();
 var ov=document.getElementById('shieldOverlay');
 if(ov.dataset.mode==='page'){location.href='/';return;}
 ov.classList.remove('open');document.body.style.overflow='';
}
`;
}
function shieldOverlayHtml(country, mode = "overlay", open = false) {
  const vc = countryInfo(country);
  return `<div class="shieldOverlay${open ? " open" : ""}" id="shieldOverlay" role="dialog" aria-modal="true" aria-labelledby="shieldTitle" data-mode="${mode}" data-cc="${escAttr(vc ? vc.code : "")}" data-country="${escAttr(vc ? vc.flag + " " + vc.name : "")}">
<div class="shieldCard" id="shieldCard">
<div class="shieldTop"><div class="shieldMark"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="m9 11.5 2 2 4-4"/></svg></div>
<div class="shieldBrand"><small>🛡️ BULLET SHIELD</small><b>Bullet Shield Activated</b></div>
<span class="shieldBadge run" id="shieldBadge">● Checking</span></div>
<div class="shieldHero">
<div class="shieldIcon" id="shieldIcon"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="M12 8v5"/><circle cx="12" cy="16.4" r=".6" fill="#fbbf24"/></svg></div>
<h3 id="shieldTitle">Bullet Shield — checking your device…</h3>
<p id="shieldSub">Real checks on this device and browser before the offer opens. Nothing is faked — if a check fails, the offer stays blocked.</p>
</div>
<div class="shieldProg"><span id="shieldCount">0 of 9 checks passed</span><b id="shieldPct">0%</b></div>
<div class="shieldBar"><div class="shieldFill" id="shieldFill"></div></div>
<div class="checks"><div class="checksHead"><span>SECURITY CHECKS</span><span>9 layers</span></div><div id="shieldList"></div></div>
<div class="shieldBtns"><button type="button" id="shieldBack">← Back</button><button type="button" id="shieldContinue" disabled>Checking…</button></div>
<div class="shieldNote">No VPN/proxy, no bots, no emulator, one account only — breaking these rules can cancel your reward.</div>
</div></div>`;
}
const SHIELD_CSS = `
*{box-sizing:border-box}html{background:#070d1d;scroll-padding-top:84px}section,.progressCard,.historyCard,.gateCard{scroll-margin-top:84px}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;min-height:100dvh;background:radial-gradient(900px 520px at 50% -220px,rgba(34,197,94,.18),transparent 65%),linear-gradient(180deg,#0b1734,#070d1d 420px)}
.shieldOverlay{position:fixed;inset:0;display:none;align-items:flex-start;justify-content:center;z-index:90;padding:14px;overflow-y:auto}
.shieldOverlay.open{display:flex}
.shieldCard{width:100%;max-width:560px;margin:auto;background:linear-gradient(180deg,#101f3d,#0a1428);border:1px solid rgba(148,184,255,.38);border-radius:24px;padding:22px;box-shadow:0 28px 70px rgba(0,0,0,.6)}
.shieldCard.ok{border-color:rgba(74,222,128,.55)}
.shieldCard.blocked{border-color:rgba(248,113,113,.55)}
.shieldCard.redirecting{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.35),0 0 44px rgba(34,197,94,.35);animation:shieldGlow 1.2s ease-in-out infinite}
@keyframes shieldGlow{0%,100%{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.3),0 0 30px rgba(34,197,94,.25)}50%{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.55),0 0 54px rgba(34,197,94,.45)}}
.shieldTop{display:flex;align-items:center;gap:12px}
.shieldMark{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 12px 28px rgba(34,197,94,.35);flex:0 0 48px}
.shieldBrand{flex:1;min-width:0}.shieldBrand small{display:inline-block;font-size:13px;font-weight:950;letter-spacing:1.6px;color:#04160a;background:linear-gradient(135deg,#4ade80,#22d3ee);padding:4px 10px;border-radius:999px;box-shadow:0 0 18px rgba(74,222,128,.55)}.shieldBrand b{display:block;font-size:16px;line-height:1.2;white-space:nowrap}
.shieldBadge{flex:0 0 auto;font-size:12px;font-weight:950;padding:7px 13px;border-radius:999px;border:1px solid rgba(148,184,255,.4);color:#dbeafe;background:rgba(15,28,56,.8)}
.shieldBadge.run{color:#fde68a;border-color:rgba(251,191,36,.55)}
.shieldBadge.pass{color:#bbf7d0;border-color:rgba(74,222,128,.6);background:rgba(20,83,45,.55)}
.shieldBadge.block{color:#fecaca;border-color:rgba(248,113,113,.65);background:rgba(69,26,26,.6)}
.shieldHero{text-align:center;padding:20px 4px 4px}
.shieldIcon{width:74px;height:74px;margin:0 auto 14px;border-radius:22px;display:grid;place-items:center;background:rgba(120,53,15,.4);border:1px solid rgba(251,191,36,.5)}
.shieldCard.ok .shieldIcon{background:rgba(20,83,45,.5);border-color:rgba(74,222,128,.6)}
.shieldCard.blocked .shieldIcon{background:rgba(69,26,26,.45);border-color:rgba(248,113,113,.55)}
.shieldHero h3{margin:0;font-size:22px;line-height:1.25}
.shieldHero p{margin:9px auto 0;max-width:430px;color:#a9bde0;font-size:14px;line-height:1.6;overflow-wrap:anywhere}
.shieldProg{display:flex;justify-content:space-between;gap:12px;margin-top:20px;font-size:13px;color:#a9bde0;font-weight:700}
.shieldProg b{color:#fbbf24}.shieldCard.blocked .shieldProg b{color:#fca5a5}.shieldCard.ok .shieldProg b{color:#4ade80}
.shieldBar{height:9px;border-radius:999px;background:rgba(10,20,44,.85);border:1px solid rgba(148,184,255,.25);margin-top:8px;overflow:hidden}
.shieldFill{height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,#f59e0b,#22c55e);transition:width .4s ease}
.checks{margin-top:16px;background:rgba(9,17,36,.6);border:1px solid rgba(148,184,255,.18);border-radius:17px;padding:8px 14px}
.checksHead{display:flex;justify-content:space-between;padding:9px 2px 7px;font-size:11.5px;font-weight:950;letter-spacing:1px;color:#8fa5cc}
.chk{display:flex;gap:11px;padding:11px 2px;border-top:1px solid rgba(148,184,255,.12);align-items:flex-start}
.chkIco{flex:0 0 26px;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:950;border:2px solid rgba(148,184,255,.4);color:#8fa5cc;margin-top:1px}
.chk.run .chkIco{border-color:rgba(251,191,36,.8);border-top-color:transparent;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.chk.pass .chkIco{background:#16a34a;border-color:#22c55e;color:#fff}
.chk.warn .chkIco{background:#b45309;border-color:#f59e0b;color:#fff}
.chk.fail .chkIco{background:#b91c1c;border-color:#ef4444;color:#fff}
.chkBody{flex:1;min-width:0}
.chkTitle{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;font-weight:850;font-size:14.5px}
.chkName{flex:1;min-width:0}
.chkTag{flex:0 0 auto;margin-left:auto;font-size:10.5px;font-weight:950;letter-spacing:.5px;padding:3px 8px;border-radius:999px;background:rgba(36,51,86,.9);color:#a9bde0}
.chk.pass .chkTag{background:rgba(20,83,45,.8);color:#bbf7d0}
.chk.warn .chkTag{background:rgba(120,53,15,.85);color:#fde68a}
.chk.fail .chkTag{background:rgba(127,29,29,.85);color:#fecaca}
.chkDetail{color:#8fa5cc;font-size:12.5px;line-height:1.55;margin-top:2px;overflow-wrap:anywhere}
.shieldBtns{display:flex;gap:10px;margin-top:18px}
.shieldBtns button{flex:1;padding:15px 12px;border-radius:14px;font:inherit;font-weight:950;font-size:15.5px;cursor:pointer;border:0}
#shieldContinue{background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;box-shadow:0 14px 30px rgba(34,197,94,.32)}
#shieldContinue:disabled{background:rgba(51,65,85,.85);color:#94a3b8;cursor:not-allowed;box-shadow:none}
#shieldBack{background:rgba(36,51,86,.9);color:#e8eefc;border:1px solid rgba(148,184,255,.3)}
.shieldNote{text-align:center;color:#647aa3;font-size:12px;line-height:1.6;margin-top:13px}
@media(max-width:480px){.shieldOverlay{padding:10px}.shieldCard{padding:18px 16px;border-radius:20px}.shieldTop{gap:10px}.shieldMark{width:42px;height:42px;flex-basis:42px;border-radius:13px}.shieldBrand small{font-size:10px;letter-spacing:1.2px}.shieldBrand b{font-size:14.5px}.shieldBadge{font-size:11px;padding:6px 10px}.shieldIcon{width:62px;height:62px;border-radius:19px;margin-bottom:11px}.shieldHero{padding-top:16px}.shieldHero h3{font-size:20px}.chkTitle{font-size:13.5px}.shieldBtns button{padding:14px 8px;font-size:14.5px}}
@media(min-width:900px){.shieldOverlay{padding:28px}.shieldCard{max-width:940px;padding:28px 34px}.shieldHero{padding-top:16px}.shieldHero p{max-width:560px}#shieldList{display:grid;grid-template-columns:1fr 1fr;column-gap:30px}.checks{padding:10px 18px}.shieldBtns{max-width:560px;margin-left:auto;margin-right:auto}.shieldNote{max-width:640px;margin-left:auto;margin-right:auto}}
@media(prefers-reduced-motion:reduce){.shieldCard.redirecting,.chk.run .chkIco{animation:none}}
/* Bullet Shield compact one-page v2 — truly fits one phone viewport, no scroll (Pobitra 2026-12-21) */
.shieldBrand small{font-size:15px;letter-spacing:1.8px;color:#1a1200;background:linear-gradient(135deg,#fef08a,#facc15 55%,#f59e0b);padding:6px 14px;box-shadow:0 0 26px rgba(250,204,21,.85),0 0 6px rgba(250,204,21,.9);border:1px solid #fde68a;white-space:nowrap}
.shieldBrand b{color:#fde047;text-shadow:0 0 14px rgba(250,204,21,.55)}
@media(max-width:640px){
.shieldOverlay{padding:6px;align-items:center;overflow:hidden}
.shieldCard{max-height:calc(100dvh - 12px);padding:12px 13px 11px;border-radius:19px;display:flex;flex-direction:column}
.shieldTop{gap:8px}.shieldMark{width:36px;height:36px;flex-basis:36px;border-radius:11px}.shieldMark svg{width:20px;height:20px}
.shieldBrand small{font-size:12.5px;letter-spacing:1.1px;padding:4px 10px}.shieldBrand b{font-size:12.5px;margin-top:3px}
.shieldBadge{font-size:10.5px;padding:5px 8px;white-space:nowrap}
.shieldHero{padding:8px 2px 0}.shieldIcon{display:none}
.shieldHero h3{font-size:16.5px;line-height:1.25}
.shieldHero p{font-size:11.5px;line-height:1.35;margin-top:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.shieldProg{margin-top:9px;font-size:12px}.shieldBar{height:6px;margin-top:4px}
.checks{margin-top:8px;padding:1px 10px;border-radius:13px}.checksHead{padding:5px 2px 3px;font-size:10.5px}
.chk{gap:8px;padding:4.5px 2px;align-items:center}.chkIco{flex-basis:20px;width:20px;height:20px;font-size:10.5px;margin-top:0;border-width:1.5px}
.chkTitle{font-size:12.5px;line-height:1.25}.chkName{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chkTag{font-size:9.5px;padding:2px 7px}
.chkDetail{display:none}
.chk.fail .chkDetail,.chk.warn .chkDetail{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:11px;line-height:1.3;margin-top:2px}
.shieldBtns{margin-top:9px;gap:8px}.shieldBtns button{padding:11px 6px;font-size:13.5px;border-radius:12px;white-space:nowrap}
.shieldNote{display:none}
}
@media(max-width:640px) and (max-height:680px){
.shieldHero p{display:none}.shieldHero h3{font-size:15.5px}.chk{padding:3.5px 2px}
.shieldCard{padding:10px 12px}.shieldBtns button{padding:10px 8px}
}

`;
function shieldPage({ token, name, country }) {
  const safeLink = JSON.stringify("/p/" + String(token || "")).replace(/</g, "\\u003c");
  const safeName = JSON.stringify(cap(name || "Offer", 160)).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
<title>Bullet Shield — Protected Offer Link</title>
<meta name="robots" content="noindex,nofollow">
<style>${SHIELD_CSS}</style></head><body>
${shieldOverlayHtml(country, "page", true)}
<script>
${shieldScript()}
document.getElementById('shieldBack').addEventListener('click',closeShield);
runShield(${safeLink},${safeName});
</script>
</body></html>`;
}
function shieldExpiredPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
<title>Bullet Shield — Link Expired</title>
<style>${SHIELD_CSS}.expired{max-width:520px;margin:12vh auto;padding:28px 24px;text-align:center;background:linear-gradient(180deg,#101f3d,#0a1428);border:1px solid rgba(248,113,113,.4);border-radius:22px}.expired h1{font-size:22px;margin:0 0 10px}.expired p{color:#a9bde0;line-height:1.65}.expired a{display:inline-block;margin-top:16px;padding:14px 26px;border-radius:13px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;text-decoration:none}</style></head><body>
<div class="expired"><h1>🛡️ This protected link has expired</h1>
<p>Offer links stay valid for 7 days. Go back to GiftCash and open the offer again to get a fresh protected link.</p>
<a href="/">← Back to GiftCash</a></div>
</body></html>`;
}
async function makeProtectedLinks(db, items, s1, visitorKey = null) {
  // One D1 batch for every offer on the page (was one sequential INSERT per
  // offer — up to 50 round trips blocking the landing render).
  const tokens = items.map(() => randToken(12));
  try {
    const stmts = items.map((it, i) =>
      db.prepare(`INSERT INTO clicks(token,link,offer_name,s1,created_at,visitor_key) VALUES(?,?,?,?,?,?)`)
        .bind(tokens[i], cap(it.link, 1000), cap(it.name || "", 200), cap(s1 || "", 64), Date.now(), visitorKey));
    if (Math.random() < 0.05)
      stmts.push(db.prepare(`DELETE FROM clicks WHERE created_at < ?`).bind(Date.now() - 30 * 24 * 3600 * 1000));
    await db.batch(stmts);
    return tokens.map((t) => "/p/" + t);
  } catch { return items.map(() => ""); }
}
async function makeProtectedLink(db, link, name, s1, visitorKey = null) {
  if (!/^https:\/\//i.test(link || "")) return link;
  const [go] = await makeProtectedLinks(db, [{ link, name }], s1, visitorKey);
  return go || "";
}

async function promoterHistory(db, s1) {
  const links = await db.prepare(`SELECT token, name, kind FROM promo_links WHERE username_lower=?`)
    .bind(String(s1).toLowerCase()).all().catch(() => ({ results: [] }));
  const gcS1 = (links.results || []).map(r => "gc_" + r.token);
  const placeholders = gcS1.map(() => "?").join(",");
  const res = await db.prepare(
    `SELECT lead_id, offer_name, payout, country_code, s1, s2, visitor_key, credited, created_at, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount FROM leads WHERE lower(s1)=lower(?)${gcS1.length ? ` OR s1 IN (${placeholders})` : ""} ORDER BY created_at DESC LIMIT 100`
  ).bind(s1, ...gcS1).all().catch(() => ({ results: [] }));
  const histSplits = await Promise.all((res.results || []).map((l) => splitForRow(db, l)));
  const out = [];
  (res.results || []).forEach((l, hi) => {
    const sp = histSplits[hi];
    const vk = String(l.visitor_key || "");
    const tok = promoTokenFromLead(l.s1, l.s2);
    const named = tok ? (links.results || []).find(r => r.token === tok) : null;
    const source = vk.startsWith("p:") || tok
      ? (named && named.kind === "own" ? "My Link" : named && named.name ? `Promote: ${named.name}` : "Promote link")
      : vk.startsWith("s:") ? "s1 link" : vk.startsWith("d:") ? "Direct" : "—";
    out.push({
      offer: cap(l.offer_name || "Offer", 120), source,
      country: cap(l.country_code || "", 8), date: Number(l.created_at) || 0,
      amount: money(sp.promoterShare), coins: coinsOf(sp.promoterShare),
      bonus: money(sp.bonusAmount || 0), bonus_percent: sp.bonusPercent || 0,
      base_amount: money(sp.promoterShare - (sp.bonusAmount || 0)),
      status: l.credited === 0 ? "Not credited" : "Credited",
    });
  });
  return out;
}
// Landing CSS/JS served as versioned immutable assets (/assets/gc-v47.*):
// 86KB HTML -> ~8KB, repeat visits load them from browser cache.
// Bump the version in the filename whenever CSS/JS changes.
const LANDING_CSS = `*{box-sizing:border-box}html{background:#070d1d}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;min-height:100dvh;overflow-x:hidden;background:radial-gradient(900px 520px at 50% -220px,rgba(34,197,94,.20),transparent 65%),radial-gradient(800px 520px at 110% 30%,rgba(59,130,246,.16),transparent 65%),linear-gradient(180deg,#0b1734 0%,#070d1d 420px)}
.wrap{position:relative;max-width:1280px;margin:0 auto;padding:22px 16px 30px;min-height:100dvh;display:flex;flex-direction:column}
.wrap>footer{margin-top:auto;padding-top:30px}
.wrap>nav{position:sticky;top:0;z-index:60;display:flex;align-items:center;justify-content:flex-start;margin:-22px -16px 0;padding:12px 16px;background:#081024;border-bottom:1px solid rgba(148,184,255,.28);box-shadow:0 10px 28px rgba(0,0,0,.38);backdrop-filter:blur(10px)}
.wrap>nav .logo{font-size:20px}
.headerBalance{margin-left:auto;flex:0 0 auto;padding:8px 14px;border-radius:999px;background:rgba(34,197,94,.14);border:1px solid rgba(74,222,128,.5);color:#4ade80;font-weight:950;font-size:15px;white-space:nowrap}
.wrap>nav .logoMark{width:36px;height:36px;border-radius:11px}
.logo{display:flex;align-items:center;gap:10px;font-weight:900;font-size:23px;letter-spacing:.2px}
.logoMark{width:42px;height:42px;border-radius:13px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 10px 28px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.45)}
.logo .wordmark{white-space:nowrap}.logo .wordmark span{color:#4ade80}
.hero{text-align:center;padding:26px 6px 4px}
h1{font-size:clamp(30px,6vw,44px);line-height:1.08;margin:0 0 10px;font-weight:950}
h1 .grad{background:linear-gradient(90deg,#4ade80,#38bdf8,#c084fc);-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{max-width:560px;margin:0 auto;color:#b9c9ea;font-size:16px;line-height:1.6}
.chip{margin:16px auto 0;width:fit-content;max-width:100%;padding:8px 15px;border-radius:999px;background:rgba(15,28,56,.72);border:1px solid rgba(148,184,255,.35);color:#dbeafe;font-size:14px;overflow-wrap:anywhere}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 5px rgba(34,197,94,.18);margin-right:8px}
.cta{display:inline-block;border:0;cursor:pointer;font:inherit;margin-top:26px;padding:16px 36px;border-radius:16px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;font-size:18px;text-decoration:none;box-shadow:0 16px 36px rgba(34,197,94,.35)}
.soon{margin:24px auto 0;width:100%;max-width:560px;padding:20px 22px;border-radius:16px;background:rgba(15,28,56,.72);border:1px dashed rgba(148,184,255,.45);color:#c7d6f5;font-weight:700;text-align:center;line-height:1.55}
.progressCard{margin:24px auto 0;max-width:560px;background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(74,222,128,.35);border-radius:18px;padding:18px 20px;box-shadow:0 16px 36px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.08);text-align:left}
.progressTop{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:15px;font-weight:800;white-space:nowrap}
.progressTop b{color:#4ade80;white-space:nowrap}
.bar{height:14px;border-radius:999px;background:rgba(10,20,44,.8);border:1px solid rgba(148,184,255,.25);margin-top:13px;overflow:hidden}
.barFill{height:100%;border-radius:999px;background:repeating-linear-gradient(45deg,rgba(255,255,255,.22) 0 10px,transparent 10px 20px),linear-gradient(90deg,#22c55e,#38bdf8);box-shadow:0 0 18px rgba(34,197,94,.55);transition:width .8s ease}
.progressSub{margin-top:10px;color:#b9c9ea;font-size:13.5px}
.balanceTop{display:flex;justify-content:space-between;align-items:center;gap:12px}
.balanceLabel{font-size:15px;font-weight:850}
.balanceAmt{font-size:30px;line-height:1;color:#4ade80;font-weight:950;white-space:nowrap}
.balanceCoins{color:#7d90b8;font-size:12px;font-weight:700}.rewardBadge small{font-size:11px;font-weight:800;opacity:.75;margin-left:5px}.balanceSub{margin-top:7px;color:#b9c9ea;font-size:13.5px;line-height:1.55}
.amountRow{display:flex;gap:9px}.amountRow input{flex:1;min-height:48px}.maxBtn{flex:0 0 84px;min-height:48px;border:0;border-radius:12px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font:inherit;font-weight:950;cursor:pointer}.cashOutBtn:disabled{opacity:1;background:#2b3a55;color:#8fa3c4;cursor:not-allowed;box-shadow:none}.progressNote{margin-top:8px;color:#7d90b8;font-size:12px;line-height:1.55}.gateCard{margin:26px auto 0;max-width:560px;background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(74,222,128,.35);border-radius:18px;padding:24px 22px;text-align:center}.gateCard h2{margin:0 0 10px;font-size:22px}.gateCard p{color:#b9c9ea;line-height:1.65;margin:0}.gateRow{margin-top:18px}.gateRow .accountBtn{min-height:48px}.cashOutBtn{display:block;min-height:50px;width:100%;margin-top:14px;padding:15px;border:0;border-radius:14px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font:inherit;font-weight:950;font-size:16.5px;cursor:pointer;box-shadow:0 14px 30px rgba(34,197,94,.35),inset 0 1px 0 rgba(255,255,255,.5)}
.cashOutBtn:active{transform:scale(.98)}
.progressMini{margin-top:18px;font-size:13.5px}
.promoTabs{display:flex;gap:8px;width:100%;margin:18px auto 0;max-width:860px;padding:4px 2px}
.promoTabs button{flex:1 1 0;min-width:0;min-height:48px;display:flex;align-items:center;justify-content:center;gap:7px;padding:10px 8px;border-radius:999px;border:1px solid rgba(148,184,255,.35);background:rgba(15,28,56,.72);color:#dbeafe;font:inherit;font-weight:850;font-size:13.5px;cursor:pointer}
.promoTabs button svg{width:18px;height:18px;flex:0 0 18px}
.promoTabs button.on{background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;border-color:transparent}
@media(max-width:899px){
.promoTabs{position:fixed;top:auto;left:0;right:0;bottom:0;z-index:70;margin:0;max-width:none;padding:6px 6px calc(6px + env(safe-area-inset-bottom));gap:2px;background:rgba(7,13,29,.97);border-top:1px solid rgba(148,184,255,.3);box-shadow:0 -12px 32px rgba(0,0,0,.45);backdrop-filter:blur(12px)}
.promoTabs button{flex:1 1 0;min-height:56px;flex-direction:column;gap:3px;padding:7px 2px;border:0;border-radius:14px;background:transparent;color:#9db0d6;font-size:10.5px;line-height:1.1}
.promoTabs button svg{width:21px;height:21px;flex-basis:21px}
.promoTabs button.on{background:rgba(34,197,94,.16);color:#4ade80}
.wrap.ownPage{padding-bottom:calc(96px + env(safe-area-inset-bottom))}
.wrap.ownPage~.toast{bottom:calc(92px + env(safe-area-inset-bottom))}
.wrap>nav .logo{font-size:19px;min-width:0}
.headerBalance{padding:7px 11px;font-size:13.5px}
}
.settingsBox{margin-top:18px;padding-top:16px;border-top:1px solid rgba(148,184,255,.22)}
.promoStats{margin-top:18px;padding-top:16px;border-top:1px solid rgba(148,184,255,.22)}
.promoStatsHead{display:flex;justify-content:space-between;gap:12px;font-weight:900;font-size:15px}.promoStatsHead b{color:#4ade80;white-space:nowrap}
.promoStatsGrid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px}
.promoStatsGrid>div{background:rgba(9,17,36,.62);border:1px solid rgba(148,184,255,.2);border-radius:13px;padding:11px 12px;min-width:0}
.promoStatsGrid small{display:block;color:#8fa5cc;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.4px;line-height:1.35}
.promoStatsGrid b{display:block;margin-top:5px;font-size:20px;color:#eef4ff}
.offer.lockedOffer{opacity:.62;cursor:not-allowed;filter:saturate(.55)}
.offer.lockedOffer .openBtn{background:rgba(51,65,85,.9);color:#cbd5e1;box-shadow:none}
.cashField{margin-top:15px}
.cashField label{display:block;font-size:12px;font-weight:900;letter-spacing:.6px;color:#86efac;text-transform:uppercase;margin-bottom:7px}
.cashField input{width:100%;padding:14px;border-radius:13px;border:1px solid rgba(148,184,255,.35);background:rgba(9,17,36,.85);color:#fff;font-size:16px;outline:none}
.cashField input:focus{border-color:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}
.pwWrap{position:relative}.pwWrap input{padding-right:52px}.eyeBtn{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:42px;height:42px;border:0;border-radius:11px;background:transparent;color:#9db0d6;font-size:19px;cursor:pointer;display:grid;place-items:center}.eyeBtn:active{transform:translateY(-50%) scale(.94)}.termsRow{display:flex;gap:11px;align-items:flex-start;margin-top:16px;padding:13px 14px;border:1px solid rgba(148,184,255,.28);border-radius:13px;background:rgba(9,17,36,.55);cursor:pointer}.termsRow input{width:21px;height:21px;flex:0 0 21px;margin:1px 0 0;accent-color:#22c55e;cursor:pointer}.termsRow span{font-size:13.5px;line-height:1.55;color:#c7d4f2}.termsRow b{color:#fff}
.cashMsg{margin-top:13px;font-size:14px;line-height:1.55;min-height:20px}
.cashMsg.ok{color:#4ade80}.cashMsg.err{color:#f87171}
.accountRow{display:flex;gap:10px;margin-top:11px}
.accountBtn{flex:1;padding:12px 10px;border-radius:12px;border:1px solid rgba(74,222,128,.55);background:rgba(20,83,45,.45);color:#bbf7d0;font:inherit;font-weight:850;font-size:14px;cursor:pointer}
.accountBtn.ghost{background:rgba(36,51,86,.75);border-color:rgba(148,184,255,.35);color:#dbeafe}
.accountBtn:active{transform:scale(.98)}
.marginBox{margin-top:14px;background:rgba(10,20,44,.65);border:1px solid rgba(148,184,255,.25);border-radius:14px;padding:14px}
.marginBox label{display:block;font-size:13px;font-weight:850;color:#bbf7d0;line-height:1.5}
.marginRow{display:flex;gap:9px;margin-top:10px}
.marginRow input{width:92px;padding:12px;border-radius:12px;border:1px solid rgba(148,184,255,.35);background:rgba(9,17,36,.85);color:#fff;font-size:16px;font-weight:850;text-align:center;outline:none}
.marginRow button{flex:1;padding:12px;border:0;border-radius:12px;background:linear-gradient(135deg,#38bdf8,#2563eb);color:#fff;font:inherit;font-weight:900;font-size:14px;cursor:pointer}
.marginNote{margin-top:10px;color:#9db0d6;font-size:12.5px;line-height:1.6}
.genLinkFull{width:100%;min-height:48px;margin-top:9px;border:0;border-radius:12px;background:linear-gradient(135deg,#38bdf8,#2563eb);color:#fff;font:inherit;font-weight:950;cursor:pointer}
.marginRow input[type=text]{flex:1;min-width:0}.marginRow input[type=number]{flex:0 0 84px}
.myLinksHead{display:flex;align-items:center;gap:10px;margin-top:14px}
.myLinksHead b{flex:0 0 auto;font-size:14px}
.myLinksHead input{flex:1;min-width:0;min-height:44px;padding:10px 12px;border-radius:11px;border:1px solid rgba(148,184,255,.35);background:rgba(9,17,36,.85);color:#fff;font-size:14px;outline:none}
.myLinks{margin-top:10px;display:grid;gap:8px;max-height:420px;overflow-y:auto}
.myLinkInfo small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.myLinkRow{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09);border-radius:12px;padding:10px 12px}
.myLinkInfo{flex:1;min-width:0;display:grid;gap:1px}.myLinkInfo b{font-size:14px}.myLinkInfo span{font-size:12px;color:#9db4dd}
.myLinkInfo small{font-size:12px;color:#4ade80;word-break:break-all}
.myLinkDel{flex:0 0 36px;width:36px;min-height:36px;font-size:14px;border:1px solid rgba(248,113,113,.45);border-radius:11px;background:rgba(248,113,113,.12);color:#fca5a5;font:inherit;font-weight:950;cursor:pointer}.delDanger{width:100%;min-height:48px;border:0;border-radius:12px;background:linear-gradient(135deg,#ef4444,#b91c1c);color:#fff;font:inherit;font-weight:950;cursor:pointer}.delDanger:disabled{opacity:.45;cursor:not-allowed}.myLinkCopy{flex:0 0 88px;min-height:48px;font-size:15px;box-shadow:0 10px 22px rgba(34,197,94,.35);border:0;border-radius:11px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font:inherit;font-weight:950;cursor:pointer}
.promoLinkOut{user-select:all;-webkit-user-select:all;cursor:text;margin-top:9px;color:#4ade80;font-size:13px;font-weight:800;word-break:break-all;line-height:1.55}
.authTabs{display:flex;gap:8px;margin-top:16px}
.authTab{flex:1;padding:12px;border-radius:12px;border:1px solid rgba(148,184,255,.35);background:rgba(15,28,56,.7);color:#9db0d6;font:inherit;font-weight:900;cursor:pointer}
.authTab.on{background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;border-color:transparent}
.authSheet{max-width:440px;padding:26px 24px calc(24px + env(safe-area-inset-bottom))}
.authHead{text-align:center;margin-top:2px}
.authMark{width:52px;height:52px;margin:0 auto 12px;border-radius:16px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 12px 30px rgba(34,197,94,.35)}
.authHead h3{font-size:22px;margin:0}
.authSub{color:#9db0d6;font-size:13.5px;line-height:1.55;margin-top:6px}
.authSheet .authTabs{background:rgba(9,17,36,.7);border:1px solid rgba(148,184,255,.22);border-radius:14px;padding:4px;gap:4px}
.authSheet .authTab{border:0;background:transparent;min-height:44px;border-radius:11px}
.authSheet .authTab.on{background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a}
.authSheet .sheetTop{justify-content:flex-end}
.authSheet .cashField input{min-height:52px}
.authSwitch{text-align:center;margin-top:16px;color:#9db0d6;font-size:13.5px}
.authSwitch button{border:0;background:none;color:#4ade80;font:inherit;font-weight:900;cursor:pointer;padding:6px 4px}
@media(min-width:700px){.overlay{align-items:center;padding:20px}.sheet{border-radius:22px}.authSheet{width:440px}}
.toast{position:fixed;bottom:calc(18px + env(safe-area-inset-bottom));left:50%;transform:translate(-50%,220%);opacity:0;visibility:hidden;z-index:120;width:min(92vw,460px);background:linear-gradient(135deg,#14532d,#166534);border:1px solid rgba(74,222,128,.65);color:#ecfdf5;border-radius:16px;padding:15px 18px;box-shadow:0 22px 50px rgba(0,0,0,.5);font-weight:800;text-align:center;transition:transform .45s cubic-bezier(.2,.9,.3,1.2),opacity .3s,visibility .3s;pointer-events:none}
.toast.show{transform:translate(-50%,0);opacity:1;visibility:visible}
.toast small{display:block;margin-top:4px;color:#bbf7d0;font-weight:700}
.payTabs{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0 0 14px}
.payTab{border:2px solid transparent;border-radius:16px;padding:13px 10px;font:inherit;font-weight:950;font-size:15px;cursor:pointer;opacity:.55;transition:opacity .15s,transform .15s,box-shadow .15s;color:#fff}
.payTab small{display:block;font-size:11px;font-weight:800;opacity:.85;margin-top:2px}
.payTabLtc{background:linear-gradient(135deg,#2563eb,#38bdf8);box-shadow:0 8px 22px rgba(37,99,235,.35)}
.payTabBinance{background:linear-gradient(135deg,#f0b90b,#f8d33a);color:#1a1200;box-shadow:0 8px 22px rgba(240,185,11,.35)}
.payTab.on{opacity:1;transform:translateY(-1px)}
.payTabLtc.on{border-color:#bae6fd}
.payTabBinance.on{border-color:#fff7cc}
.ticker{display:flex;align-items:center;gap:12px;padding-top:10px;padding-bottom:10px;margin:0 -16px;background:linear-gradient(90deg,rgba(34,197,94,.12),rgba(13,24,48,.94) 32%,rgba(13,24,48,.94));border-bottom:1px solid rgba(74,222,128,.32);padding:8px 16px;overflow:hidden}
.liveBadge{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;font-size:10.5px;font-weight:950;letter-spacing:1.4px;color:#4ade80;background:linear-gradient(120deg,rgba(34,197,94,.28),rgba(20,184,166,.16));border:1px solid rgba(74,222,128,.7);padding:7px;border-radius:50%;box-shadow:0 0 16px rgba(74,222,128,.55),0 0 34px rgba(34,197,94,.3),inset 0 1px 0 rgba(255,255,255,.18);animation:liveGlow 1.6s ease-in-out infinite}
@keyframes liveGlow{0%,100%{box-shadow:0 0 12px rgba(74,222,128,.45),0 0 26px rgba(34,197,94,.22),inset 0 1px 0 rgba(255,255,255,.18)}50%{box-shadow:0 0 20px rgba(74,222,128,.8),0 0 42px rgba(34,197,94,.42),inset 0 1px 0 rgba(255,255,255,.18)}}
.liveDot{width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 4px rgba(34,197,94,.18),0 0 14px rgba(74,222,128,.9);animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.72)}}
.tickViewport{flex:1;min-width:0;overflow:hidden;mask-image:linear-gradient(90deg,#000 0,#000 96%,transparent)}
.tickTrack{display:inline-flex;align-items:center;gap:16px;white-space:nowrap;animation:tickScroll 28s linear infinite;will-change:transform}
.ticker:hover .tickTrack{animation-play-state:paused}
@keyframes tickScroll{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.tickItem{display:inline-flex;align-items:center;gap:10px;background:linear-gradient(135deg,rgba(255,255,255,.09),rgba(255,255,255,.03));border:1px solid rgba(148,184,255,.35);border-radius:14px;padding:7px 13px 7px 8px;box-shadow:0 6px 18px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.14);color:#c7d6f5}
.tickLogo{width:36px;height:36px;border-radius:11px;display:grid;place-items:center;font-size:19px;flex:0 0 36px;background:linear-gradient(135deg,#ec4899,#8b5cf6 55%,#2563eb);box-shadow:0 4px 12px rgba(139,92,246,.5)}
.tickLogo.wd{background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 4px 12px rgba(34,197,94,.5)}
.tickMain{display:flex;flex-direction:column;line-height:1.25;min-width:0}
.tickWho{font-size:13.5px;font-weight:950;color:#fff;white-space:nowrap}
.tickWho .tickVerb{color:#86efac;font-weight:800;font-size:11.5px}
.tickOffer{color:#9db0d6;font-size:11.5px;font-weight:700;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tickReward{display:flex;flex-direction:column;align-items:flex-end;line-height:1.25;padding-left:10px;border-left:1px solid rgba(148,184,255,.25)}
.tickCoins{font-size:13.5px;font-weight:950;color:#fbbf24;white-space:nowrap}.coinIco{display:inline-block;width:13px;height:13px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#fde68a,#f59e0b 65%,#b45309);border:1px solid #fbbf24;vertical-align:-2px;margin-right:3px;box-shadow:inset 0 0 0 2px rgba(120,53,15,.35)}
.tickAmt{font-size:11.5px;font-weight:900;color:#4ade80;white-space:nowrap}
.tickDot{display:none}
.coverArt{position:absolute;inset:0;width:100%;height:100%}
.coverInitial{position:relative;z-index:1}
.listHead{display:flex;align-items:center;justify-content:space-between;margin:28px 2px 12px}
.listHead h2{margin:0;font-size:19px}
.forCountry{font-size:13.5px;font-weight:800;color:#86efac;white-space:nowrap}
.count{font-size:12.5px;font-weight:800;color:#86efac;background:rgba(34,197,94,.14);border:1px solid rgba(74,222,128,.4);padding:4px 11px;border-radius:999px;white-space:nowrap}
.headRight{display:inline-flex;align-items:center;gap:9px}
.viewToggle{display:inline-flex;background:rgba(15,28,56,.8);border:1px solid rgba(148,184,255,.35);border-radius:999px;padding:3px;gap:2px}
.vtBtn{display:grid;place-items:center;width:40px;height:38px;border:0;border-radius:999px;background:transparent;color:#9db0d6;cursor:pointer}
.vtBtn.on{background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;box-shadow:0 6px 16px rgba(34,197,94,.4)}
.offers.listView{grid-template-columns:1fr}
.offers.listView .offer{flex-direction:row}
.offers.listView .cover{flex:0 0 132px;aspect-ratio:auto;min-height:104px}
.offers.listView .catChip{display:none}
.offers.listView .flagChip{left:8px;right:auto;top:8px;padding:3px 8px;font-size:11px}
.offers.listView .rewardBadge{left:8px;right:auto;bottom:8px;font-size:12px;padding:5px 9px;white-space:nowrap}.offers.listView .rewardBadge small{display:none}
.offers.listView .oname{min-height:0}
@media(max-width:400px){.offers.listView .cover{flex-basis:104px}}
.offers{display:grid;grid-template-columns:repeat(2,1fr);gap:14px;align-items:stretch}
@media(min-width:760px){.offers{grid-template-columns:repeat(3,1fr);gap:18px}}
.offer{display:flex;flex-direction:column;width:100%;height:100%;text-align:left;cursor:pointer;color:#eef4ff;font:inherit;padding:0;overflow:hidden;background:linear-gradient(180deg,rgba(26,44,82,.95),rgba(13,24,48,.95));border:1px solid rgba(148,184,255,.24);border-radius:20px;box-shadow:0 16px 34px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.08);transition:transform .15s,border-color .15s,box-shadow .15s}
.offer:hover{transform:translateY(-3px);border-color:rgba(74,222,128,.6);box-shadow:0 22px 44px rgba(0,0,0,.45),0 0 0 1px rgba(74,222,128,.25)}
.offer:active{transform:translateY(-1px) scale(.995)}
.cover{position:relative;display:block;aspect-ratio:16/10;overflow:hidden;background:linear-gradient(135deg,hsl(var(--h,150) 75% 32%),hsl(calc(var(--h,150) + 70) 80% 22%))}
.coverImg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.cover::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(3,7,18,.05) 40%,rgba(3,7,18,.55));pointer-events:none}
.coverFallback{display:none;position:absolute;inset:0;place-items:center}
.cover.noImg .coverFallback{display:grid}
.coverInitial{position:absolute;left:12px;bottom:12px;z-index:2;width:46px;height:46px;border-radius:15px;display:grid;place-items:center;font-size:22px;font-weight:950;color:#fff;background:rgba(3,10,26,.5);border:1px solid rgba(255,255,255,.45);box-shadow:0 10px 22px rgba(0,0,0,.35);backdrop-filter:blur(3px)}
.catChip{position:absolute;z-index:2;top:10px;left:10px;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:900;letter-spacing:.4px;text-transform:uppercase;color:#dbeafe;background:rgba(3,10,26,.68);border:1px solid rgba(148,184,255,.45);padding:5px 9px;border-radius:999px;backdrop-filter:blur(4px)}
.flagChip{position:absolute;z-index:2;top:10px;right:10px;display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:900;letter-spacing:.4px;color:#fff;background:rgba(3,10,26,.68);border:1px solid rgba(148,184,255,.45);padding:4px 9px;border-radius:999px;backdrop-filter:blur(4px)}
.flagEmoji{font-size:16px;line-height:1}
.rewardBadge{position:absolute;z-index:2;right:10px;bottom:10px;font-weight:950;color:#04160a;background:linear-gradient(135deg,#4ade80,#22c55e);padding:7px 13px;border-radius:999px;font-size:15px;box-shadow:0 10px 24px rgba(34,197,94,.45)}
.obody{display:flex;flex-direction:column;gap:6px;padding:14px 15px 15px;flex:1}
.oname{font-weight:900;font-size:15.5px;line-height:1.35;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.7em}
.oreq{color:#9db0d6;font-size:13px;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:3em;margin-bottom:12px}
.offers.listView .oreq{min-height:0}
.openBtn{display:flex;align-items:center;justify-content:center;gap:7px;min-height:46px;margin-top:auto;padding:12px 14px;border-radius:13px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font-weight:950;font-size:15.5px;line-height:1;letter-spacing:.2px;box-shadow:0 12px 26px rgba(34,197,94,.38),inset 0 1px 0 rgba(255,255,255,.5);transition:filter .15s,transform .15s}
.offer:hover .openBtn{filter:brightness(1.08)}
.offer:active .openBtn{transform:scale(.98)}
@media(max-width:400px){.openBtn{min-height:44px;font-size:14.5px;padding:11px 10px}}
@media(max-width:400px){.offers{gap:10px}.obody{padding:11px 12px 12px}.oname{font-size:14px}.oreq{font-size:12px}.rewardBadge{font-size:13px;padding:6px 10px}}
.note{text-align:center;color:#8fa5cc;font-size:13px;margin-top:20px;line-height:1.65}
.warning{margin:30px auto 0;max-width:none;background:linear-gradient(180deg,rgba(69,26,26,.42),rgba(40,16,20,.5));border:1px solid rgba(248,113,113,.42);border-radius:18px;padding:18px 20px;box-shadow:0 16px 36px rgba(0,0,0,.35)}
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
footer{text-align:center;color:#647aa3;font-size:13px;margin-top:22px;line-height:1.5}.footerSub{font-size:11px;opacity:.65;letter-spacing:.02em}
.historyCard{margin:26px auto 0;max-width:760px;background:linear-gradient(180deg,rgba(24,40,74,.92),rgba(13,24,48,.92));border:1px solid rgba(96,165,250,.28);border-radius:18px;padding:18px;text-align:left}
.historyHead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}.historyHead h2{margin:0;font-size:20px}
.historyRow{display:grid;grid-template-columns:1fr auto;gap:4px 12px;width:100%;text-align:left;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:11px 13px;margin:7px 0;color:inherit;font:inherit;cursor:pointer;min-height:52px}
.historyRow b{font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.historyRow .hAmt{font-weight:900;color:#4ade80;white-space:nowrap}
.historyRow .hSub{font-size:12px;color:#9db4dd}.historyRow .hStatus{font-size:12px;font-weight:800;text-align:right;white-space:nowrap}
.historyRow .hDetail{grid-column:1/-1;font-size:12.5px;color:#c7d6f5;line-height:1.65;border-top:1px solid rgba(255,255,255,.08);padding-top:8px;display:none}
.historyRow.open .hDetail{display:block}
.historyPager{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px}
.historyPager button{flex:0 0 104px;min-height:40px;border-radius:11px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:inherit;font:inherit;font-weight:800;cursor:pointer}
.historyPager button:disabled{opacity:.35;cursor:default}.historyPager span{font-size:13px;color:#9db4dd;font-weight:700}
.historyEmpty{color:#9db4dd;font-size:14px;padding:10px 2px}
.overlay{position:fixed;inset:0;background:rgba(3,7,18,.72);backdrop-filter:blur(4px);display:none;align-items:flex-end;justify-content:center;z-index:90;padding:0}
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
.popCopyRow{display:flex;justify-content:flex-end;margin-top:12px}
.popCopy{border:1px solid rgba(74,222,128,.55);background:rgba(20,83,45,.45);color:#bbf7d0;font:inherit;font-size:13px;font-weight:900;padding:8px 14px;border-radius:999px;cursor:pointer}
.popCopy:active{transform:scale(.97)}
.popCopy.copied{background:rgba(22,163,74,.85);color:#fff;border-color:#22c55e}
.start{display:block;margin-top:18px;text-align:center;padding:16px;border-radius:15px;background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;font-weight:950;font-size:17px;text-decoration:none;box-shadow:0 14px 32px rgba(34,197,94,.35)}
.sheetNote{text-align:center;color:#8fa5cc;font-size:12.5px;margin-top:13px;line-height:1.6}
.shieldOverlay{position:fixed;inset:0;background:rgba(3,7,18,.82);backdrop-filter:blur(5px);display:none;align-items:flex-start;justify-content:center;z-index:90;padding:14px;overflow-y:auto}
.shieldOverlay.open{display:flex}
.shieldCard{width:100%;max-width:560px;margin:auto;background:linear-gradient(180deg,#101f3d,#0a1428);border:1px solid rgba(148,184,255,.38);border-radius:24px;padding:22px;box-shadow:0 28px 70px rgba(0,0,0,.6);animation:up .22s ease}
.shieldCard.ok{border-color:rgba(74,222,128,.55)}
.shieldCard.blocked{border-color:rgba(248,113,113,.55)}
.shieldCard.redirecting{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.35),0 0 44px rgba(34,197,94,.35);animation:shieldGlow 1.2s ease-in-out infinite}
@keyframes shieldGlow{0%,100%{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.3),0 0 30px rgba(34,197,94,.25)}50%{box-shadow:0 28px 70px rgba(0,0,0,.6),0 0 0 1px rgba(74,222,128,.55),0 0 54px rgba(34,197,94,.45)}}
.shieldTop{display:flex;align-items:center;gap:12px}
.shieldMark{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(135deg,#22c55e,#0ea5e9);box-shadow:0 12px 28px rgba(34,197,94,.35);flex:0 0 48px}
.shieldBrand{flex:1;min-width:0}
.shieldBrand small{display:inline-block;font-size:13px;font-weight:950;letter-spacing:1.6px;color:#04160a;background:linear-gradient(135deg,#4ade80,#22d3ee);padding:4px 10px;border-radius:999px;box-shadow:0 0 18px rgba(74,222,128,.55)}
.shieldBrand b{display:block;font-size:16px;line-height:1.2;white-space:nowrap}
.shieldBadge{flex:0 0 auto;font-size:12px;font-weight:950;padding:7px 13px;border-radius:999px;border:1px solid rgba(148,184,255,.4);color:#dbeafe;background:rgba(15,28,56,.8)}
.shieldBadge.run{color:#fde68a;border-color:rgba(251,191,36,.55)}
.shieldBadge.pass{color:#bbf7d0;border-color:rgba(74,222,128,.6);background:rgba(20,83,45,.55)}
.shieldBadge.block{color:#fecaca;border-color:rgba(248,113,113,.65);background:rgba(69,26,26,.6)}
.shieldHero{text-align:center;padding:20px 4px 4px}
.shieldIcon{width:74px;height:74px;margin:0 auto 14px;border-radius:22px;display:grid;place-items:center;background:rgba(120,53,15,.4);border:1px solid rgba(251,191,36,.5);transition:background .3s,border-color .3s}
.shieldCard.ok .shieldIcon{background:rgba(20,83,45,.5);border-color:rgba(74,222,128,.6)}
.shieldCard.blocked .shieldIcon{background:rgba(69,26,26,.45);border-color:rgba(248,113,113,.55)}
.shieldHero h3{margin:0;font-size:22px;line-height:1.25}
.shieldHero p{margin:9px auto 0;max-width:430px;color:#a9bde0;font-size:14px;line-height:1.6;overflow-wrap:anywhere}
.shieldProg{display:flex;justify-content:space-between;gap:12px;margin-top:20px;font-size:13px;color:#a9bde0;font-weight:700}
.shieldProg b{color:#fbbf24}.shieldCard.blocked .shieldProg b{color:#fca5a5}
.shieldCard.ok .shieldProg b{color:#4ade80}
.shieldBar{height:9px;border-radius:999px;background:rgba(10,20,44,.85);border:1px solid rgba(148,184,255,.25);margin-top:8px;overflow:hidden}
.shieldFill{height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,#f59e0b,#22c55e);transition:width .4s ease}
.checks{margin-top:16px;background:rgba(9,17,36,.6);border:1px solid rgba(148,184,255,.18);border-radius:17px;padding:8px 14px}
.checksHead{display:flex;justify-content:space-between;padding:9px 2px 7px;font-size:11.5px;font-weight:950;letter-spacing:1px;color:#8fa5cc}
.chk{display:flex;gap:11px;padding:11px 2px;border-top:1px solid rgba(148,184,255,.12);align-items:flex-start}
.chkIco{flex:0 0 26px;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:950;border:2px solid rgba(148,184,255,.4);color:#8fa5cc;margin-top:1px}
.chk.run .chkIco{border-color:rgba(251,191,36,.8);border-top-color:transparent;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.chk.pass .chkIco{background:#16a34a;border-color:#22c55e;color:#fff}
.chk.warn .chkIco{background:#b45309;border-color:#f59e0b;color:#fff}
.chk.fail .chkIco{background:#b91c1c;border-color:#ef4444;color:#fff}
.chkBody{flex:1;min-width:0}
.chkTitle{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;font-weight:850;font-size:14.5px}
.chkName{flex:1;min-width:0}
.chkTag{flex:0 0 auto;margin-left:auto;font-size:10.5px;font-weight:950;letter-spacing:.5px;padding:3px 8px;border-radius:999px;background:rgba(36,51,86,.9);color:#a9bde0}
.chk.pass .chkTag{background:rgba(20,83,45,.8);color:#bbf7d0}
.chk.warn .chkTag{background:rgba(120,53,15,.85);color:#fde68a}
.chk.fail .chkTag{background:rgba(127,29,29,.85);color:#fecaca}
.chkDetail{color:#8fa5cc;font-size:12.5px;line-height:1.55;margin-top:2px;overflow-wrap:anywhere}
.shieldBtns{display:flex;gap:10px;margin-top:18px}
.shieldBtns button{flex:1;padding:15px 12px;border-radius:14px;font:inherit;font-weight:950;font-size:15.5px;cursor:pointer;border:0}
#shieldContinue{background:linear-gradient(135deg,#22c55e,#16a34a);color:#04160a;box-shadow:0 14px 30px rgba(34,197,94,.32)}
#shieldContinue:disabled{background:rgba(51,65,85,.85);color:#94a3b8;cursor:not-allowed;box-shadow:none}
#shieldBack{background:rgba(36,51,86,.9);color:#e8eefc;border:1px solid rgba(148,184,255,.3)}
.shieldNote{text-align:center;color:#647aa3;font-size:12px;line-height:1.6;margin-top:13px}
@media(max-width:480px){.shieldOverlay{padding:10px}.shieldCard{padding:18px 16px;border-radius:20px}.shieldTop{gap:10px}.shieldMark{width:42px;height:42px;flex-basis:42px;border-radius:13px}.shieldBrand small{font-size:10px;letter-spacing:1.2px}.shieldBrand b{font-size:14.5px}.shieldBadge{font-size:11px;padding:6px 10px}.shieldIcon{width:62px;height:62px;border-radius:19px;margin-bottom:11px}.shieldHero{padding-top:16px}.shieldHero h3{font-size:20px}.chkTitle{font-size:13.5px}.shieldBtns button{padding:14px 8px;font-size:14.5px}}
@media(min-width:900px){.shieldOverlay{padding:28px}.shieldCard{max-width:940px;padding:28px 34px}.shieldHero{padding-top:16px}.shieldHero p{max-width:560px}#shieldList{display:grid;grid-template-columns:1fr 1fr;column-gap:30px}.checks{padding:10px 18px}.shieldBtns{max-width:560px;margin-left:auto;margin-right:auto}.shieldNote{max-width:640px;margin-left:auto;margin-right:auto}}
@media(prefers-reduced-motion:reduce){.shieldCard.redirecting,.chk.run .chkIco{animation:none}}
/* Bullet Shield compact one-page v2 — truly fits one phone viewport, no scroll (Pobitra 2026-12-21) */
.shieldBrand small{font-size:15px;letter-spacing:1.8px;color:#1a1200;background:linear-gradient(135deg,#fef08a,#facc15 55%,#f59e0b);padding:6px 14px;box-shadow:0 0 26px rgba(250,204,21,.85),0 0 6px rgba(250,204,21,.9);border:1px solid #fde68a;white-space:nowrap}
.shieldBrand b{color:#fde047;text-shadow:0 0 14px rgba(250,204,21,.55)}
@media(max-width:640px){
.shieldOverlay{padding:6px;align-items:center;overflow:hidden}
.shieldCard{max-height:calc(100dvh - 12px);padding:12px 13px 11px;border-radius:19px;display:flex;flex-direction:column}
.shieldTop{gap:8px}.shieldMark{width:36px;height:36px;flex-basis:36px;border-radius:11px}.shieldMark svg{width:20px;height:20px}
.shieldBrand small{font-size:12.5px;letter-spacing:1.1px;padding:4px 10px}.shieldBrand b{font-size:12.5px;margin-top:3px}
.shieldBadge{font-size:10.5px;padding:5px 8px;white-space:nowrap}
.shieldHero{padding:8px 2px 0}.shieldIcon{display:none}
.shieldHero h3{font-size:16.5px;line-height:1.25}
.shieldHero p{font-size:11.5px;line-height:1.35;margin-top:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.shieldProg{margin-top:9px;font-size:12px}.shieldBar{height:6px;margin-top:4px}
.checks{margin-top:8px;padding:1px 10px;border-radius:13px}.checksHead{padding:5px 2px 3px;font-size:10.5px}
.chk{gap:8px;padding:4.5px 2px;align-items:center}.chkIco{flex-basis:20px;width:20px;height:20px;font-size:10.5px;margin-top:0;border-width:1.5px}
.chkTitle{font-size:12.5px;line-height:1.25}.chkName{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chkTag{font-size:9.5px;padding:2px 7px}
.chkDetail{display:none}
.chk.fail .chkDetail,.chk.warn .chkDetail{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:11px;line-height:1.3;margin-top:2px}
.shieldBtns{margin-top:9px;gap:8px}.shieldBtns button{padding:11px 6px;font-size:13.5px;border-radius:12px;white-space:nowrap}
.shieldNote{display:none}
}
@media(max-width:640px) and (max-height:680px){
.shieldHero p{display:none}.shieldHero h3{font-size:15.5px}.chk{padding:3.5px 2px}
.shieldCard{padding:10px 12px}.shieldBtns button{padding:10px 8px}
}

button.start{width:100%;border:0;cursor:pointer;font:inherit}
button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid #4ade80;outline-offset:2px}
@media(min-width:900px){.wrap{padding:22px 28px 38px}.wrap>nav{margin:-22px -28px 0;padding:13px 28px}.ticker{margin:0 -28px;padding:9px 28px}.listHead{margin-top:34px}.listHead h2{font-size:23px}.warning{padding:22px 26px}.warning ul{display:grid;grid-template-columns:1fr 1fr;gap:2px 36px}.steps{margin-top:42px}.step{padding:24px 20px}.sheet{max-width:620px}}
@media(min-width:980px){.wrap:has(.gateCard) .hero{display:block;text-align:center}.hero{display:grid;grid-template-columns:1.02fr .98fr;grid-template-areas:"title card" "chip card";align-items:center;column-gap:44px;text-align:left;padding:40px 4px 12px}.hero h1{grid-area:title;font-size:57px;margin:0}.hero .chip{grid-area:chip;margin:18px 0 0;justify-self:start}.progressCard{grid-area:card;margin:0;max-width:none;width:100%;padding:22px 24px}.offers.listView{grid-template-columns:1fr 1fr}.offers.listView .cover{flex-basis:150px}}
@media(min-width:1120px){.offers{grid-template-columns:repeat(4,1fr);gap:20px}.offers.listView{grid-template-columns:1fr 1fr}}
@media(prefers-reduced-motion:reduce){.tickTrack,.liveDot,.liveBadge,.barFill{animation:none;transition:none}}

/* Promoter dashboard simplify: one centered column, compact nav, filled sections */
.wrap.ownPage .hero{display:block;text-align:center;padding:16px 0 0;max-width:720px;margin:0 auto;width:100%}
.wrap.ownPage .hero h1{font-size:26px;margin:0}
.wrap.ownPage .hero .chip{margin:10px auto 0}
.wrap.ownPage .progressCard{max-width:720px;width:100%;margin:12px auto 0;text-align:left;padding:18px;display:flex;flex-direction:column}.wrap.ownPage #accountRow{order:99;margin-top:14px}
.wrap.ownPage .promoTabs{max-width:720px;margin:12px auto 0;gap:6px}
.wrap.ownPage .promoTabs button{min-height:40px;padding:8px 6px;font-size:13px}
.wrap.ownPage .promoTabs button svg{width:16px;height:16px;flex-basis:16px}
.wrap.ownPage .listHead,.wrap.ownPage .offers,.wrap.ownPage .warning,.wrap.ownPage .steps{max-width:720px;width:100%;margin-left:auto;margin-right:auto}
.wrap.ownPage .historyCard{max-width:none;margin:0;padding:0;background:none;border:0;box-shadow:none}
.secHead{margin:16px 0 4px;padding-top:14px;border-top:1px solid rgba(148,184,255,.22)}
.secHead h2{margin:0;font-size:17px}
.secHead p{margin:5px 0 0;color:#9db0d6;font-size:13.5px;line-height:1.55}
.quickRow{display:grid;grid-template-columns:1fr 54px 1fr;gap:9px;margin-top:14px}
.quickRow .accountBtn,.quickRow .cashOutBtn{margin-top:0;min-height:48px}
.quickRow .accountBtn{font-size:13.5px;padding:12px 6px}.quickRow .cashOutBtn{font-size:15px;padding:12px 6px}
.qrBtn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;min-height:48px;border:0;border-radius:12px;background:linear-gradient(135deg,#38bdf8,#a855f7);color:#fff;font:inherit;font-weight:950;font-size:10.5px;letter-spacing:.6px;cursor:pointer;box-shadow:0 10px 22px rgba(56,189,248,.35),inset 0 1px 0 rgba(255,255,255,.45)}
.qrBtn:active{transform:scale(.96)}
.qrBtn svg{width:21px;height:21px}
.settingsLinkRow{display:grid;grid-template-columns:1fr 54px;gap:9px;margin-top:9px}
.settingsLinkRow .accountBtn{min-height:48px}
.myLinkQr{flex:0 0 44px;width:44px;min-height:48px;display:grid;place-items:center;border:0;border-radius:11px;background:linear-gradient(135deg,#38bdf8,#a855f7);color:#fff;cursor:pointer;box-shadow:0 10px 22px rgba(56,189,248,.3)}
.myLinkQr:active{transform:scale(.96)}
.myLinkQr svg{width:22px;height:22px}
.qrSheet{max-width:420px;text-align:center}
.qrSheet .sheetTop{text-align:left}
.qrSub{color:#9db0d6;font-size:13.5px;line-height:1.55;margin-top:6px}
.qrFrame{background:linear-gradient(135deg,#22c55e,#38bdf8,#a855f7);padding:3px;border-radius:26px;width:min(306px,80vw);margin:18px auto 0;box-shadow:0 18px 44px rgba(56,189,248,.3)}
.qrCard{background:#fff;border-radius:23px;padding:14px}
.qrCard svg{width:100%;height:auto;display:block}
.qrLink{margin-top:15px;color:#4ade80;font-size:13.5px;font-weight:800;word-break:break-all;line-height:1.55;user-select:all;-webkit-user-select:all}
.qrActions{display:grid;grid-template-columns:1fr 1fr 1fr;gap:9px;margin-top:16px}
.qrActions button{min-height:48px}
.qrDlBtn{border:0;border-radius:12px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font:inherit;font-weight:950;font-size:14px;cursor:pointer;box-shadow:0 12px 26px rgba(34,197,94,.38)}
.qrDlBtn:active{transform:scale(.97)}
.infoRows{margin-top:12px;display:grid;gap:8px}
.infoRow{display:flex;justify-content:space-between;gap:14px;background:rgba(9,17,36,.55);border:1px solid rgba(148,184,255,.18);border-radius:12px;padding:11px 13px;font-size:13.5px}
.infoRow span{color:#9db0d6}.infoRow b{text-align:right;overflow-wrap:anywhere}
.miniSteps{margin-top:12px;display:grid;gap:8px;color:#c7d6f5;font-size:13.5px;line-height:1.55}
.miniSteps div{background:rgba(9,17,36,.45);border:1px solid rgba(148,184,255,.15);border-radius:12px;padding:10px 13px}
@media(min-width:760px){.wrap.ownPage .offers{grid-template-columns:repeat(2,1fr)}.wrap.ownPage .offers.listView{grid-template-columns:1fr}}
@media(max-width:899px){.wrap.ownPage .promoTabs{max-width:none;margin:0}.wrap.ownPage .promoTabs button{min-height:50px;font-size:10px}.wrap.ownPage .promoTabs button svg{width:19px;height:19px;flex-basis:19px}.wrap.ownPage{padding-bottom:calc(84px + env(safe-area-inset-bottom))}}
.exploreBox{margin-top:16px;text-align:left}.exploreRow{display:flex;gap:8px;flex-wrap:wrap}.exploreRow input{flex:1 1 170px;min-height:46px;border-radius:12px;border:1px solid rgba(148,184,255,.35);background:rgba(8,16,36,.7);color:#eef4ff;padding:0 13px;font:inherit}.exploreRow select{min-height:46px;border-radius:12px;border:1px solid rgba(148,184,255,.35);background:#0d1a38;color:#eef4ff;padding:0 10px;font:inherit}.exploreRow button{min-height:46px;border:0;border-radius:12px;padding:0 18px;background:linear-gradient(135deg,#4ade80,#16a34a);color:#04160a;font:inherit;font-weight:900;cursor:pointer}.exploreList{display:none;margin-top:8px;max-height:240px;overflow:auto;border:1px solid rgba(148,184,255,.3);border-radius:12px;background:#0a1530}.exploreList button{display:flex;width:100%;gap:9px;align-items:center;background:none;border:0;color:#eef4ff;padding:11px 13px;font:inherit;cursor:pointer;text-align:left}.exploreList button:hover{background:rgba(74,222,128,.12)}.exploreResults{margin-top:12px;display:grid;gap:9px}.exploreOffer{display:flex;gap:11px;align-items:flex-start;background:rgba(8,16,36,.55);border:1px solid rgba(148,184,255,.22);border-radius:14px;padding:11px}.exploreOffer img{width:52px;height:52px;border-radius:11px;object-fit:cover;flex:0 0 52px;background:#16264d}.exploreOffer b{display:block}.exploreOffer small{color:#9db4dd;line-height:1.45}.explorePay{margin-left:auto;text-align:right;color:#4ade80;font-weight:950;white-space:nowrap}.explorePay small{display:block;color:#9db4dd;font-weight:600}
.ovStats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}.ovStat{background:rgba(9,17,36,.62);border:1px solid rgba(148,184,255,.2);border-radius:14px;padding:13px}.ovStat small{display:block;color:#8fa5cc;font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:.5px}.ovStat b{display:block;margin-top:5px;font-size:22px;color:#4ade80}.wdForm{margin-top:6px}.wdForm .cashField:first-child{margin-top:8px}

body.visitorTheme{background:radial-gradient(900px 520px at 50% -220px,rgba(217,70,239,.22),transparent 65%),radial-gradient(800px 520px at 110% 30%,rgba(245,197,66,.14),transparent 65%),linear-gradient(180deg,#160a24 0%,#050308 420px)}
body.visitorTheme .wrap>nav{background:#0d0518;border-bottom-color:rgba(217,70,239,.35)}
body.visitorTheme .logoMark{background:linear-gradient(135deg,#a855f7,#ec4899);box-shadow:0 10px 28px rgba(217,70,239,.4)}
body.visitorTheme .logo .wordmark span{color:#f0abfc}
body.visitorTheme h1 .grad{background:linear-gradient(90deg,#f5c542,#ec4899,#a855f7);-webkit-background-clip:text;background-clip:text}
body.visitorTheme .cta,body.visitorTheme .cashOutBtn,body.visitorTheme .start,body.visitorTheme .maxBtn{background:linear-gradient(135deg,#f5c542,#ec4899);color:#1a0510;box-shadow:0 16px 36px rgba(236,72,153,.35)}
body.visitorTheme .progressCard,body.visitorTheme .gateCard{border-color:rgba(217,70,239,.4);background:linear-gradient(180deg,rgba(42,16,64,.92),rgba(20,8,32,.92))}
body.visitorTheme .progressTop b,body.visitorTheme .balanceAmt,body.visitorTheme .cashMsg.ok{color:#f5c542}
body.visitorTheme .barFill{background:repeating-linear-gradient(45deg,rgba(255,255,255,.22) 0 10px,transparent 10px 20px),linear-gradient(90deg,#a855f7,#ec4899,#f5c542)}
body.visitorTheme .headerBalance{background:rgba(217,70,239,.14);border-color:rgba(240,171,252,.5);color:#f0abfc}
body.visitorTheme .accountBtn{border-color:rgba(240,171,252,.55);background:rgba(88,28,135,.45);color:#fae8ff}
body.visitorTheme .dot{background:#ec4899;box-shadow:0 0 0 5px rgba(236,72,153,.18)}
body.visitorTheme .offer{border-color:rgba(217,70,239,.28)}
body.visitorTheme .openBtn{background:linear-gradient(135deg,#a855f7,#ec4899)!important;color:#fff!important}
body.visitorTheme .tickAmt{color:#f5c542!important}
body.visitorTheme .rewardBadge{background:linear-gradient(135deg,#fde68a,#f5c542 55%,#f59e0b);color:#1c1000!important;border:1px solid rgba(255,255,255,.65);box-shadow:0 10px 24px rgba(245,197,66,.45)}
body.visitorTheme .rewardBadge small{opacity:1;color:#3d2700;font-weight:900}
body.visitorTheme .offer{background:linear-gradient(180deg,rgba(43,16,64,.96),rgba(18,7,30,.96))}
body.visitorTheme .offer:hover{border-color:rgba(236,72,153,.65);box-shadow:0 22px 44px rgba(0,0,0,.45),0 0 0 1px rgba(236,72,153,.3)}
body.visitorTheme .oname{color:#fff}
body.visitorTheme .oreq{color:#e2d4f5}
body.visitorTheme .forCountry{color:#f0abfc}
body.visitorTheme .count{color:#fae8ff;background:rgba(168,85,247,.22);border-color:rgba(240,171,252,.55)}
body.visitorTheme .viewToggle{background:rgba(30,10,48,.85);border-color:rgba(240,171,252,.4)}
body.visitorTheme .vtBtn{color:#e9d5ff}
body.visitorTheme .vtBtn.on{background:linear-gradient(135deg,#a855f7,#ec4899);color:#fff;box-shadow:0 6px 16px rgba(236,72,153,.45)}
body.visitorTheme .catChip,body.visitorTheme .flagChip{color:#fff;background:rgba(20,5,32,.78);border-color:rgba(240,171,252,.5)}
body.visitorTheme .lead,body.visitorTheme .progressSub,body.visitorTheme .gateCard p{color:#e2d4f5}
body.visitorTheme .chip{background:rgba(42,16,64,.72);border-color:rgba(240,171,252,.4);color:#fae8ff}
body.visitorTheme .ticker{background:linear-gradient(90deg,rgba(236,72,153,.14),rgba(24,8,40,.94) 32%,rgba(24,8,40,.94));border-bottom-color:rgba(236,72,153,.35)}
body.visitorTheme footer{color:#c4b5d9}
body.visitorTheme .footerSub{opacity:.85}
body.visitorTheme .cashOutBtn:disabled{background:#3b2154;color:#d8b4fe}
`;
const LANDING_JS = `(function(){var g=document.getElementById('offersGrid'),bG=document.getElementById('viewGrid'),bL=document.getElementById('viewList');if(!g||!bG||!bL)return;
function setView(v){var list=v==='list';g.classList.toggle('listView',list);bG.classList.toggle('on',!list);bL.classList.toggle('on',list);try{localStorage.setItem('gc_view',v);}catch(e){}}
bG.addEventListener('click',function(){setView('grid');});bL.addEventListener('click',function(){setView('list');});
try{if(localStorage.getItem('gc_view')==='list')setView('list');}catch(e){}})();
function copyText(text){
  function fallback(){
    return new Promise(function(resolve){
      var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');
      ta.style.position='fixed';ta.style.left='-9999px';ta.style.top='0';ta.style.opacity='0';
      document.body.appendChild(ta);ta.focus();ta.select();ta.setSelectionRange(0,text.length);
      var ok=false;try{ok=document.execCommand('copy');}catch(e){ok=false;}
      ta.remove();resolve(!!ok);
    });
  }
  if(navigator.clipboard&&navigator.clipboard.writeText&&window.isSecureContext){
    return navigator.clipboard.writeText(text).then(function(){return true;}).catch(fallback);
  }
  return fallback();
}
var overlay=document.getElementById('overlay');
function closePop(){overlay.classList.remove('open');document.body.style.overflow='';}
document.querySelectorAll('.offer').forEach(function(el){
  el.addEventListener('click',function(){
    document.getElementById('popName').textContent=el.dataset.name||'';
    document.getElementById('popReq').textContent=el.dataset.req||'';
    document.getElementById('popReward').textContent=el.dataset.reward||'';
    shieldLink=el.dataset.link||'';shieldName=el.dataset.name||'Offer';
var gcAudioCtx=null;
function leadSound(){
  try{
    var AC=window.AudioContext||window.webkitAudioContext;if(!AC)return;
    gcAudioCtx=gcAudioCtx||new AC();
    if(gcAudioCtx.state==='suspended')gcAudioCtx.resume();
    var o=gcAudioCtx.createOscillator(),g=gcAudioCtx.createGain();
    o.type='sine';o.frequency.value=880;g.gain.setValueAtTime(.0001,gcAudioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(.12,gcAudioCtx.currentTime+.02);
    g.gain.exponentialRampToValueAtTime(.0001,gcAudioCtx.currentTime+.28);
    o.connect(g);g.connect(gcAudioCtx.destination);o.start();o.stop(gcAudioCtx.currentTime+.3);
  }catch(e){}
}
document.addEventListener('pointerdown',function(){try{if(gcAudioCtx&&gcAudioCtx.state==='suspended')gcAudioCtx.resume();}catch(e){}},{once:true});
var cb=document.getElementById('popCopy');if(cb){cb.textContent='🔗 Copy Link';cb.classList.remove('copied');cb.style.display=shieldLink.indexOf('/p/')===0?'':'none';}
    document.getElementById('popCat').textContent=el.dataset.cat||'Offer';
    var pcEl=document.getElementById('popCountry');pcEl.textContent=el.dataset.country||'';pcEl.style.display=el.dataset.country?'':'none';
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
${shieldScript()}
document.getElementById('shieldBack').addEventListener('click',closeShield);
document.getElementById('popStart').addEventListener('click',function(){
  if(!shieldLink)return;
  closePop();runShield(shieldLink,shieldName);
});
document.getElementById('popCopy').addEventListener('click',function(){
  if(!shieldLink)return;
  var btn=this;
  var link=shieldLink.indexOf('/p/')===0?location.origin+shieldLink:shieldLink;
  copyText(link).then(function(ok){
    if(ok){btn.textContent='✅ Copied!';btn.classList.add('copied');
      setTimeout(function(){btn.textContent='🔗 Copy Link';btn.classList.remove('copied');},2200);}
    else{btn.textContent='⚠️ Copy failed — try again';queueToast('⚠️ Copy failed','Your browser blocked clipboard copy.');}
  });
});
var toastEl=document.getElementById('toast'), toastQueue=[], toastBusy=false;
function showNextToast(){
  if(toastBusy||!toastQueue.length)return;
  toastBusy=true;
  var item=toastQueue.shift();
  toastEl.innerHTML='';
  toastEl.appendChild(document.createTextNode(item.title));
  if(item.sub){var sm=document.createElement('small');sm.textContent=item.sub;toastEl.appendChild(sm);}
  toastEl.classList.add('show');if(item.sound)leadSound();
  setTimeout(function(){
    toastEl.classList.remove('show');
    setTimeout(function(){toastBusy=false;showNextToast();},480);
  },4600);
}
function queueToast(title,sub,sound){toastQueue.push({title:title,sub:sub,sound:!!sound});showNextToast();}
var tickTrack=document.getElementById('tickTrack'), liveTicker=document.getElementById('liveTicker');
var seenLeadIds={};
try{JSON.parse(liveTicker.dataset.ids||'[]').forEach(function(id){if(id)seenLeadIds[id]=1;});}catch(e){}
function tickFlag(cc){cc=String(cc||'').toUpperCase();if(!/^[A-Z]{2}$/.test(cc))return '';return String.fromCodePoint.apply(null,cc.split('').map(function(c){return 127397+c.charCodeAt(0);}));}
function tickItemEl(t){
  var wd=t.kind==='withdrawal';
  var item=document.createElement('span');item.className='tickItem';
  var logo=document.createElement('span');logo.className='tickLogo'+(wd?' wd':'');logo.textContent=wd?'💸':'🎁';
  var main=document.createElement('span');main.className='tickMain';
  var who=document.createElement('span');who.className='tickWho';
  who.textContent=(t.user?t.user+' ':'')+(t.country?tickFlag(t.country)+' ':'');
  var verb=document.createElement('span');verb.className='tickVerb';verb.textContent=wd?'withdrew':'completed ✓';who.appendChild(verb);
  var offer=document.createElement('span');offer.className='tickOffer';offer.textContent=wd?'Withdrawal paid':(t.offer||'an offer');
  main.appendChild(who);main.appendChild(offer);
  var rew=document.createElement('span');rew.className='tickReward';
  var coins=document.createElement('span');coins.className='tickCoins';
  coins.innerHTML='<span class="coinIco"></span>'+((Number(t.coins)||Math.round((Number(t.amount)||0)*1000)).toLocaleString('en-US'));
  var amt=document.createElement('span');amt.className='tickAmt';amt.textContent=(wd?'$':'+$')+t.amount;
  rew.appendChild(coins);rew.appendChild(amt);
  item.appendChild(logo);item.appendChild(main);item.appendChild(rew);
  return item;
}
function renderTicker(leads){
  if(!tickTrack)return;
  tickTrack.innerHTML='';
  var list=leads.length?leads:[null];
  for(var round=0;round<2;round++){
    list.forEach(function(t){
      if(t){tickTrack.appendChild(tickItemEl(t));}
      else{var e=document.createElement('span');e.className='tickItem tickEmpty';
        e.textContent='Live completions will appear here — complete an offer to be the first!';tickTrack.appendChild(e);}
    });
  }
  tickTrack.style.animationDuration=Math.max(18,leads.length*7)+'s';
}
function pollLive(){
  fetch('/api/live',{headers:{accept:'application/json'}})
  .then(function(r){return r.json();}).then(function(d){
    if(!d||!Array.isArray(d.leads))return;
    var keyOf=function(t){return (t.kind||'lead')+'|'+(t.created_at||'')+'|'+(t.offer||'')+'|'+(t.amount||'');};
    var fresh=d.leads.filter(function(t){return !seenLeadIds[keyOf(t)];});
    d.leads.forEach(function(t){seenLeadIds[keyOf(t)]=1;});
    renderTicker(d.leads);
    fresh.reverse().forEach(function(t){
      queueToast(t.kind==='withdrawal'?'💸 '+(t.user||'A member')+' — Withdrawal paid! $'+t.amount:'🎉 '+(t.user||'A member')+' — Offer completed! +$'+t.amount,(t.kind==='withdrawal'?'Litecoin (LTC)':(t.offer||'Reward'))+(t.country?' • '+t.country:''),true);
    });
  }).catch(function(){});
}
setInterval(pollLive,5000);
var pc=document.getElementById('progressCard');
var gcVisitorId='';
try{gcVisitorId=localStorage.getItem('gc_visitor_token')||'';}catch(e){}
if(pc&&pc.dataset.visitorId&&/^[a-f0-9]{12}$/.test(gcVisitorId)&&gcVisitorId!==pc.dataset.visitorId){
  // This browser already has an identity (completed offers/balance);
  // cookie rotated — restore it and reload once so the page shows
  // this browser's real progress instead of 0/2.
  var gcRestored=false;try{gcRestored=sessionStorage.getItem('gc_vrestore')===gcVisitorId;}catch(e){}
  if(!gcRestored){try{sessionStorage.setItem('gc_vrestore',gcVisitorId);}catch(e){}
    fetch('/api/visitor/restore',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({visitor_id:gcVisitorId})})
    .then(function(){location.reload();}).catch(function(){});}
}else if(pc&&pc.dataset.visitorId){gcVisitorId=pc.dataset.visitorId;try{localStorage.setItem('gc_visitor_token',gcVisitorId);}catch(e){}}
var authOverlay=document.getElementById('authOverlay'),authMode='signup';
function openAuth(mode){authMode=mode;
  document.getElementById('tabSignup').classList.toggle('on',mode==='signup');
  document.getElementById('tabLogin').classList.toggle('on',mode==='login');
  document.getElementById('authSubmit').textContent=mode==='signup'?'Create account →':'Login →';
  document.getElementById('authTitle').textContent=mode==='signup'?'Create your account':'Welcome back';
  document.getElementById('authSub').textContent=mode==='signup'?'Get your promoter link and start earning.':'Login to your promoter dashboard.';
  var cf=document.getElementById('confirmField');if(cf)cf.style.display=mode==='signup'?'':'none';
  document.getElementById('authSwitchText').textContent=mode==='signup'?'Already have an account?':'New to GiftCash?';
  document.getElementById('authSwitchBtn').textContent=mode==='signup'?'Login':'Create account';
  var tr=document.getElementById('termsRow');if(tr)tr.style.display=mode==='signup'?'flex':'none';
  var ap=document.getElementById('authPassword');if(ap)ap.autocomplete=mode==='signup'?'new-password':'current-password';
  var m=document.getElementById('authMsg');m.textContent='';m.className='cashMsg';
  authOverlay.classList.add('open');document.body.style.overflow='hidden';setTimeout(function(){var u=document.getElementById('authUsername');if(u&&!u.value)u.focus();},60);}
function closeAuth(){authOverlay.classList.remove('open');document.body.style.overflow='';}
var ts=document.getElementById('tabSignup');if(ts)ts.addEventListener('click',function(){openAuth('signup');});
var tl=document.getElementById('tabLogin');if(tl)tl.addEventListener('click',function(){openAuth('login');});
var ac=document.getElementById('authClose');if(ac)ac.addEventListener('click',closeAuth);
var asw=document.getElementById('authSwitchBtn');if(asw)asw.addEventListener('click',function(){openAuth(authMode==='signup'?'login':'signup');});
if(authOverlay)authOverlay.addEventListener('click',function(e){if(e.target===authOverlay)closeAuth();});
var sb=document.getElementById('signupBtn');if(sb)sb.addEventListener('click',function(){openAuth('signup');});
var lb=document.getElementById('loginBtn2');if(lb)lb.addEventListener('click',function(){openAuth('login');});
var mp=document.getElementById('myPageBtn');if(mp)mp.addEventListener('click',function(){location.href='/';});
function genPromoLink(btn){
  var inp=document.getElementById('marginInput');
  var margin=inp?Number(inp.value):50;
  if(!isFinite(margin)||margin<0||margin>100){queueToast('⚠️ Margin must be 0–100%','');return;}
  if(btn)btn.disabled=true;
  fetch('/api/account/link',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({margin_percent:margin,name:(document.getElementById('linkNameInput')||{}).value||''})})
  .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
  .then(function(x){if(btn)btn.disabled=false;
    if(!x.ok){queueToast('⚠️ '+(x.d.error||'Could not generate link'),'');return;}
    var out=document.getElementById('promoLinkOut');if(out)out.textContent=x.d.link;setTimeout(function(){location.reload();},700);
    copyText(x.d.link).then(function(ok){
      if(ok)queueToast('✅ Link copied!','Margin '+x.d.margin_percent+'% — username stays hidden.');
      else{
        if(out){var range=document.createRange();range.selectNodeContents(out);
          var sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);out.scrollIntoView({block:'center'});}
        queueToast('⚠️ Copy failed — link selected','Long-press / Ctrl+C to copy the selected link.');
      }
    });
  }).catch(function(){if(btn)btn.disabled=false;queueToast('⚠️ Connection failed','Try again.');});
}
var cm=document.getElementById('copyMyLinkBtn');if(cm)cm.addEventListener('click',function(){genPromoLink(cm);});
var co=document.getElementById('copyOwnLinkBtn');if(co)co.addEventListener('click',function(){copyText(co.dataset.copy||'').then(function(ok){queueToast(ok?'✅ My Link copied!':'⚠️ Copy failed',ok?'Share it with your own users.':'Long-press the link to copy.');});});
var cms=document.getElementById('copyMyLinkSettings');if(cms)cms.addEventListener('click',function(){copyText(cms.dataset.copy||'').then(function(ok){queueToast(ok?'✅ My Link copied!':'⚠️ Copy failed',ok?'Share it with your own users.':'Long-press the link to copy.');});});
// Compact QR encoder: byte mode, EC level M, versions 1-6 (links up to ~106 bytes).
function qrMatrix(text){
  var bytes=[];var enc=unescape(encodeURIComponent(text));
  for(var i=0;i<enc.length;i++)bytes.push(enc.charCodeAt(i));
  // [ecPerBlock, [[blocks,dataCwPerBlock],...], alignmentCenters]
  var T=[null,
    [10,[[1,16]],[]],
    [16,[[1,28]],[6,18]],
    [26,[[1,44]],[6,22]],
    [18,[[2,32]],[6,26]],
    [24,[[2,43]],[6,30]],
    [16,[[4,27]],[6,34]]];
  var ver=0,dataCw=0;
  for(var v=1;v<=6;v++){var dc=0;T[v][1].forEach(function(g){dc+=g[0]*g[1];});
    if(bytes.length+2<=dc){ver=v;dataCw=dc;break;}}
  if(!ver)return null;
  var bits=[];
  function put(val,len){for(var i=len-1;i>=0;i--)bits.push((val>>>i)&1);}
  put(4,4);put(bytes.length,8);
  bytes.forEach(function(b){put(b,8);});
  var cap=dataCw*8;
  put(0,Math.min(4,cap-bits.length));
  while(bits.length%8)bits.push(0);
  var data=[];for(var i=0;i<bits.length;i+=8){var b=0;for(var j=0;j<8;j++)b=(b<<1)|bits[i+j];data.push(b);}
  for(var p=0;data.length<dataCw;p++)data.push(p%2?0x11:0xEC);
  // Reed-Solomon over GF(256), primitive 0x11d
  var EXP=[],LOG=[];var x=1;
  for(var i=0;i<255;i++){EXP[i]=x;LOG[x]=i;x<<=1;if(x&256)x^=0x11d;}
  function gmul(a,b){return a&&b?EXP[(LOG[a]+LOG[b])%255]:0;}
  function rsEc(msg,ecLen){
    var gen=[1];
    for(var i=0;i<ecLen;i++){var ng=new Array(gen.length+1).fill(0);
      for(var j=0;j<gen.length;j++){ng[j]^=gmul(gen[j],EXP[i]);ng[j+1]^=gen[j];}
      gen=ng;}
    var res=new Array(ecLen).fill(0);
    msg.forEach(function(b){var f=b^res.shift();res.push(0);
      for(var j=0;j<ecLen;j++)res[j]^=gmul(gen[ecLen-1-j],f);});
    return res;
  }
  var ecLen=T[ver][0],blocks=[],pos=0;
  T[ver][1].forEach(function(g){for(var k=0;k<g[0];k++){
    var blk=data.slice(pos,pos+g[1]);pos+=g[1];
    blocks.push({d:blk,e:rsEc(blk,ecLen)});}});
  var out=[];
  var maxD=Math.max.apply(null,blocks.map(function(b){return b.d.length;}));
  for(var i=0;i<maxD;i++)blocks.forEach(function(b){if(i<b.d.length)out.push(b.d[i]);});
  for(var i=0;i<ecLen;i++)blocks.forEach(function(b){out.push(b.e[i]);});
  var stream=[];out.forEach(function(b){put2(b);});
  function put2(b){for(var i=7;i>=0;i--)stream.push((b>>>i)&1);}
  for(var i=0;i<7;i++)stream.push(0); // remainder bits (v2-6:7, v1:0 extra ignored)
  var size=ver*4+17;
  var mod=[],fn=[];
  for(var r=0;r<size;r++){mod.push(new Array(size).fill(0));fn.push(new Array(size).fill(false));}
  function set(r,c,val){if(r>=0&&r<size&&c>=0&&c<size){mod[r][c]=val?1:0;fn[r][c]=true;}}
  // timing
  for(var i=0;i<size;i++){set(6,i,i%2===0);set(i,6,i%2===0);}
  // finders + separators
  function finder(r0,c0){for(var dr=-1;dr<=7;dr++)for(var dc=-1;dc<=7;dc++){
    var r=r0+dr,c=c0+dc;
    var dark=(dr>=0&&dr<=6&&(dc===0||dc===6))||(dc>=0&&dc<=6&&(dr===0||dr===6))||(dr>=2&&dr<=4&&dc>=2&&dc<=4);
    set(r,c,dark);}}
  finder(0,0);finder(0,size-7);finder(size-7,0);
  // alignment
  var centers=T[ver][2];
  centers.forEach(function(r){centers.forEach(function(c){
    if((r===6&&c===6)||(r===6&&c===size-7)||(r===size-7&&c===6))return;
    for(var dr=-2;dr<=2;dr++)for(var dc=-2;dc<=2;dc++)
      set(r+dr,c+dc,Math.max(Math.abs(dr),Math.abs(dc))!==1);
  });});
  // reserve format info + dark module
  for(var i=0;i<9;i++){if(!fn[8][i])set(8,i,0);if(!fn[i][8])set(i,8,0);}
  for(var i=0;i<8;i++){set(8,size-1-i,0);set(size-1-i,8,0);}
  set(size-8,8,1);
  function drawFormat(mask){
    var dataBits=mask; // EC M indicator = 00
    var rem=dataBits;
    for(var i=0;i<10;i++)rem=(rem<<1)^(((rem>>>9)&1)*0x537);
    var bits15=((dataBits<<10)|rem)^0x5412;
    function bit(i){return (bits15>>>i)&1;}
    for(var i=0;i<=5;i++)set(i,8,bit(i));
    set(7,8,bit(6));set(8,8,bit(7));set(8,7,bit(8));
    for(var i=9;i<15;i++)set(8,14-i,bit(i));
    for(var i=0;i<8;i++)set(8,size-1-i,bit(i));
    for(var i=8;i<15;i++)set(size-15+i,8,bit(i));
    set(size-8,8,1);
  }
  function maskBit(mask,r,c){
    switch(mask){
      case 0:return (r+c)%2===0;
      case 1:return r%2===0;
      case 2:return c%3===0;
      case 3:return (r+c)%3===0;
      case 4:return (Math.floor(r/2)+Math.floor(c/3))%2===0;
      case 5:var p=r*c;return p%2+p%3===0;
      case 6:var p2=r*c;return (p2%2+p2%3)%2===0;
      default:return ((r+c)%2+(r*c)%3)%2===0;
    }
  }
  function place(mask){
    var m=mod.map(function(row){return row.slice();});
    var idx=0;
    for(var col=size-1;col>=1;col-=2){
      if(col===6)col=5;
      for(var vert=0;vert<size;vert++){
        for(var j=0;j<2;j++){
          var c=col-j;
          var upward=((col+1)&2)===0;
          var r=upward?size-1-vert:vert;
          if(!fn[r][c]){
            var bit=idx<stream.length?stream[idx++]:0;
            if(maskBit(mask,r,c))bit^=1;
            m[r][c]=bit;
          }
        }
      }
    }
    return m;
  }
  function penalty(m){
    var score=0;
    function runs(line){
      var s=0,run=1;
      for(var i=1;i<=line.length;i++){
        if(i<line.length&&line[i]===line[i-1])run++;
        else{if(run>=5)s+=run-2;run=1;}
      }
      return s;
    }
    for(var r=0;r<size;r++){score+=runs(m[r]);
      score+=runs(m.map(function(row){return row[r];}));}
    for(var r=0;r<size-1;r++)for(var c=0;c<size-1;c++)
      if(m[r][c]===m[r][c+1]&&m[r][c]===m[r+1][c]&&m[r][c]===m[r+1][c+1])score+=3;
    var pat=[1,0,1,1,1,0,1,0,0,0,0],pat2=[0,0,0,0,1,0,1,1,1,0,1];
    function hasPat(line,i,p){for(var k=0;k<11;k++)if(line[i+k]!==p[k])return false;return true;}
    for(var r=0;r<size;r++)for(var i=0;i+11<=size;i++){
      var col=m.map(function(row){return row[r];});
      if(hasPat(m[r],i,pat)||hasPat(m[r],i,pat2))score+=40;
      if(hasPat(col,i,pat)||hasPat(col,i,pat2))score+=40;
    }
    var dark=0;m.forEach(function(row){row.forEach(function(b){dark+=b;});});
    var pct=dark*100/(size*size);
    score+=Math.floor(Math.abs(pct-50)/5)*10;
    return score;
  }
  var best=null,bestScore=1e18;
  for(var mask=0;mask<8;mask++){
    drawFormat(mask);
    var cand=place(mask);
    // format modules were drawn into mod; copy them over
    for(var r=0;r<size;r++)for(var c=0;c<size;c++)if(fn[r][c])cand[r][c]=mod[r][c];
    var s=penalty(cand);
    if(s<bestScore){bestScore=s;best=cand;}
  }
  return best;
}


// QR code for promoter links: generated on-device, link never leaves the page.
var qrCurrentLink='';
function openQr(link,title){
  var overlay=document.getElementById('qrOverlay');if(!overlay||!link)return;
  var m=qrMatrix(link);
  if(!m){queueToast('⚠️ QR could not be made','Copy the link instead.');return;}
  qrCurrentLink=link;
  document.getElementById('qrTitle').textContent=(title||'⭐ My Link')+' QR';
  document.getElementById('qrLinkText').textContent=link;
  var size=m.length,d='';
  for(var r=0;r<size;r++){var c=0;while(c<size){
    if(m[r][c]){var start=c;while(c<size&&m[r][c])c++;
      d+='M'+start+' '+r+'h'+(c-start)+'v1h-'+(c-start)+'z';}
    else c++;
  }}
  document.getElementById('qrCard').innerHTML=
    '<svg viewBox="-4 -4 '+(size+8)+' '+(size+8)+'" shape-rendering="crispEdges" role="img" aria-label="QR code">'
    +'<rect x="-4" y="-4" width="'+(size+8)+'" height="'+(size+8)+'" fill="#ffffff"/>'
    +'<path d="'+d+'" fill="#0b1734"/></svg>';
  overlay.classList.add('open');document.body.style.overflow='hidden';
}
function closeQr(){var o=document.getElementById('qrOverlay');if(o)o.classList.remove('open');document.body.style.overflow='';}
document.addEventListener('click',function(e){
  var b=e.target.closest?e.target.closest('[data-qr]'):null;
  if(b)openQr(b.dataset.qr||'',b.dataset.qrTitle||'');
});
var qrCloseBtn=document.getElementById('qrClose');if(qrCloseBtn)qrCloseBtn.addEventListener('click',closeQr);
var qrOverlayEl=document.getElementById('qrOverlay');
if(qrOverlayEl)qrOverlayEl.addEventListener('click',function(e){if(e.target===qrOverlayEl)closeQr();});
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeQr();});
var qrCopyBtn=document.getElementById('qrCopyBtn');
if(qrCopyBtn)qrCopyBtn.addEventListener('click',function(){
  copyText(qrCurrentLink).then(function(ok){
    queueToast(ok?'✅ Link copied!':'⚠️ Copy failed',ok?'Share it anywhere.':'Long-press the link to copy.');});
});
var qrDlBtn=document.getElementById('qrDownloadBtn');
if(qrDlBtn)qrDlBtn.addEventListener('click',function(){
  var m=qrMatrix(qrCurrentLink);if(!m)return;
  var size=m.length,quiet=4,scale=24,px=(size+quiet*2)*scale;
  var cv=document.createElement('canvas');cv.width=px;cv.height=px;
  var ctx=cv.getContext('2d');ctx.fillStyle='#ffffff';ctx.fillRect(0,0,px,px);
  ctx.fillStyle='#0b1734';
  for(var r=0;r<size;r++)for(var c=0;c<size;c++)
    if(m[r][c])ctx.fillRect((c+quiet)*scale,(r+quiet)*scale,scale,scale);
  var a=document.createElement('a');
  a.href=cv.toDataURL('image/png');a.download='giftcash-qr.png';
  document.body.appendChild(a);a.click();a.remove();
  queueToast('⬇ QR picture saved','Print it or send it anywhere.');
});
var qrShareBtn=document.getElementById('qrShareBtn');
if(qrShareBtn)qrShareBtn.addEventListener('click',function(){
  if(navigator.share){navigator.share({title:'GiftCash',url:qrCurrentLink}).catch(function(){});}
  else copyText(qrCurrentLink).then(function(ok){
    queueToast(ok?'✅ Link copied!':'⚠️ Copy failed',ok?'Paste it anywhere to share.':'Long-press the link to copy.');});
});
var slb=document.getElementById('saveLtcBtn');if(slb)slb.addEventListener('click',function(){
 var addr=(document.getElementById('setLtcAddress')||{}).value||'';var msg=document.getElementById('ltcMsg');
 slb.disabled=true;
 fetch('/api/account/ltc-address',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ltc_address:addr.trim()})})
 .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
 .then(function(x){slb.disabled=false;
  if(!x.ok){msg.textContent=x.d.error||'Could not save — try again.';msg.className='cashMsg err';return;}
  msg.textContent='✅ LTC address saved — Withdraw page will use it.';msg.className='cashMsg ok';
  var wd=document.getElementById('wdAddress');if(wd)wd.value=addr.trim();})
 .catch(function(){slb.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});});
var sbb=document.getElementById('saveBinanceBtn');if(sbb)sbb.addEventListener('click',function(){
 var uid=(document.getElementById('setBinanceUid')||{}).value||'';var msg=document.getElementById('binanceMsg');
 if(uid.trim()&&!/^[0-9]{5,20}$/.test(uid.trim())){msg.textContent='Binance UID must be numbers only.';msg.className='cashMsg err';return;}
 sbb.disabled=true;
 fetch('/api/account/binance-uid',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({binance_uid:uid.trim()})})
 .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
 .then(function(x){sbb.disabled=false;
  if(!x.ok){msg.textContent=x.d.error||'Could not save — try again.';msg.className='cashMsg err';return;}
  msg.textContent='✅ Binance UID saved — Withdraw page will use it.';msg.className='cashMsg ok';
  var wd=document.getElementById('wdBinanceUid');if(wd)wd.value=uid.trim();})
 .catch(function(){sbb.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});});
var cpb=document.getElementById('changePwBtn');if(cpb)cpb.addEventListener('click',function(){
 var cur=(document.getElementById('curPassword')||{}).value||'';
 var np=(document.getElementById('newPassword')||{}).value||'';
 var np2=(document.getElementById('newPassword2')||{}).value||'';
 var msg=document.getElementById('pwMsg');
 if(np.length<8){msg.textContent='New password must be at least 8 characters.';msg.className='cashMsg err';return;}
 if(np!==np2){msg.textContent='New passwords do not match — type the same password twice.';msg.className='cashMsg err';return;}
 cpb.disabled=true;
 fetch('/api/account/change-password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({current_password:cur,new_password:np})})
 .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
 .then(function(x){cpb.disabled=false;
  if(!x.ok){msg.textContent=x.d.error||'Could not change — try again.';msg.className='cashMsg err';return;}
  msg.textContent='✅ Password changed.';msg.className='cashMsg ok';
  ['curPassword','newPassword','newPassword2'].forEach(function(id){var el=document.getElementById(id);if(el)el.value='';});})
 .catch(function(){cpb.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});});
var slo=document.getElementById('settingsLogout');if(slo)slo.addEventListener('click',function(){
 fetch('/api/account/logout',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
 .then(function(){location.href='/';}).catch(function(){location.href='/';});});
var gl=document.getElementById('genLinkBtn');if(gl)gl.addEventListener('click',function(){genPromoLink(gl);});
(function(){
 var box=document.getElementById('myLinks');if(!box)return;
 var data=[];try{data=JSON.parse(document.getElementById('myLinksData').textContent||'[]');}catch(e){}
 var page=0,per=5,query='';
 var search=document.getElementById('linkSearch'),prevB=document.getElementById('linkPrev'),
     nextB=document.getElementById('linkNext'),pageEl=document.getElementById('linkPage');
 function esc2(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
 function render(){
  var rows=data.filter(function(l){return !query||(l.name+' '+l.link).toLowerCase().indexOf(query)>=0;});
  var pages=Math.max(1,Math.ceil(rows.length/per));
  if(page>=pages)page=pages-1;if(page<0)page=0;
  var slice=rows.slice(page*per,page*per+per);
  box.innerHTML=slice.length?slice.map(function(l){
   return '<div class="myLinkRow"><div class="myLinkInfo"><b>'+esc2(l.name)+'</b><small>'+esc2(l.link)+'</small></div><button type="button" class="myLinkCopy" data-copy="'+esc2(l.link)+'">🔗 Copy</button><button type="button" class="myLinkQr" data-qr="'+esc2(l.link)+'" data-qr-title="🔗 '+esc2(l.name)+'" aria-label="Show QR code"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M18 18h3v3h-3z"/></svg></button><button type="button" class="myLinkDel" data-del="'+esc2(l.token||'')+'" data-name="'+esc2(l.name)+'" aria-label="Delete link">🗑</button></div>';
  }).join(''):'<div class="marginNote">No links match your search.</div>';
  pageEl.textContent='Page '+(page+1)+' / '+pages+' · '+rows.length+' links';
  prevB.disabled=page<=0;nextB.disabled=page>=pages-1;
 }
 box.addEventListener('click',function(e){var b=e.target.closest('.myLinkCopy');if(b){copyText(b.dataset.copy||'').then(function(ok){b.textContent=ok?'✅ Copied':'⚠️ Failed';queueToast(ok?'✅ Link copied!':'⚠️ Copy failed',ok?'Share it anywhere.':'Long-press the link to copy.');setTimeout(function(){b.textContent='🔗 Copy';},1800);});return;}
  var d=e.target.closest('.myLinkDel');if(d)openDelLink(d.dataset.del||'',d.dataset.name||'');});
 var delOverlay=document.getElementById('delLinkOverlay'),delToken='';
 function openDelLink(token,name){delToken=token;var t=document.getElementById('delLinkName');if(t)t.textContent=name;
  var inp=document.getElementById('delLinkInput');if(inp)inp.value='';
  var btn=document.getElementById('delLinkConfirm');if(btn)btn.disabled=true;
  var msg=document.getElementById('delLinkMsg');if(msg)msg.textContent='';
  if(delOverlay){delOverlay.classList.add('open');document.body.style.overflow='hidden';setTimeout(function(){if(inp)inp.focus();},60);}}
 function closeDelLink(){if(delOverlay)delOverlay.classList.remove('open');document.body.style.overflow='';}
 var delInp=document.getElementById('delLinkInput');
 if(delInp)delInp.addEventListener('input',function(){var btn=document.getElementById('delLinkConfirm');if(btn)btn.disabled=delInp.value.trim()!=='DELETE';});
 var delClose=document.getElementById('delLinkClose');if(delClose)delClose.addEventListener('click',closeDelLink);
 if(delOverlay)delOverlay.addEventListener('click',function(e){if(e.target===delOverlay)closeDelLink();});
 var delBtn=document.getElementById('delLinkConfirm');
 if(delBtn)delBtn.addEventListener('click',function(){
  if(!delInp||delInp.value.trim()!=='DELETE')return;
  delBtn.disabled=true;
  fetch('/api/account/link/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:delToken,confirm:'DELETE'})})
  .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
  .then(function(x){if(!x.ok){delBtn.disabled=false;var msg=document.getElementById('delLinkMsg');if(msg){msg.textContent=x.d.error||'Delete failed — try again.';msg.className='cashMsg err';}return;}
   queueToast('🗑 Link deleted','That link no longer works.');closeDelLink();setTimeout(function(){location.reload();},600);})
  .catch(function(){delBtn.disabled=false;queueToast('⚠️ Connection failed','Try again.');});
 });
 if(search)search.addEventListener('input',function(){query=search.value.trim().toLowerCase();page=0;render();});
 prevB.addEventListener('click',function(){page--;render();});
 nextB.addEventListener('click',function(){page++;render();});
 render();
})();
var lo=document.getElementById('logoutBtn2');if(lo)lo.addEventListener('click',function(){
  fetch('/api/account/logout',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
  .then(function(){location.href='/';}).catch(function(){location.href='/';});});
var aeye=document.getElementById('authEye');if(aeye)aeye.addEventListener('click',function(){var ap=document.getElementById('authPassword');var show=ap.type==='password';ap.type=show?'text':'password';aeye.textContent=show?'🙈':'👁️';aeye.setAttribute('aria-label',show?'Hide password':'Show password');ap.focus();});
var ceye=document.getElementById('authConfirmEye');if(ceye)ceye.addEventListener('click',function(){var ap=document.getElementById('authConfirm');var show=ap.type==='password';ap.type=show?'text':'password';ceye.textContent=show?'🙈':'👁️';ap.focus();});
['authUsername','authPassword','authConfirm'].forEach(function(id){var el=document.getElementById(id);if(el)el.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();var b=document.getElementById('authSubmit');if(b)b.click();}});});
var asub=document.getElementById('authSubmit');if(asub)asub.addEventListener('click',function(){
  var msg=document.getElementById('authMsg');
  var username=document.getElementById('authUsername').value.trim();
  var password=document.getElementById('authPassword').value;
  if(!username){msg.textContent='Enter a username.';msg.className='cashMsg err';return;}
  if(password.length<8){msg.textContent='Password must be at least 8 characters.';msg.className='cashMsg err';return;}
  if(authMode==='signup'&&document.getElementById('authConfirm').value!==password){msg.textContent='Passwords do not match — type the same password twice.';msg.className='cashMsg err';document.getElementById('authConfirm').focus();return;}
  if(authMode==='signup'&&!document.getElementById('authTerms').checked){msg.textContent='Please tick ✓ the Terms & Conditions first.';msg.className='cashMsg err';return;}
  var btn=this;btn.disabled=true;msg.textContent='Please wait…';msg.className='cashMsg';
  fetch('/api/account/'+authMode,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:username,password:password,confirm_password:authMode==='signup'?document.getElementById('authConfirm').value:undefined,terms:authMode==='signup'?document.getElementById('authTerms').checked:true})})
  .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
  .then(function(x){btn.disabled=false;
    if(!x.ok){msg.textContent=x.d.error||'Failed — try again.';msg.className='cashMsg err';return;}
    msg.textContent='✅ Welcome, '+x.d.username+'! Opening your page…';msg.className='cashMsg ok';
    setTimeout(function(){location.href='/';},700);
  }).catch(function(){btn.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});
});
var cashOverlay=document.getElementById('cashOverlay');
function fmtMoney(n){return '$'+(Math.round((Number(n)||0)*100)/100).toFixed(2);}
function fmtCoins(n){return Math.max(0,Math.floor(Number(n)||0)).toLocaleString('en-US')+' coins';}
function setBalance(b,pending,coins,canCashout){
  var own=pc&&pc.dataset.own;
  var coinVal=coins!==undefined?coins:Math.floor((Number(b)||0)*1000);
  var el=document.getElementById('balanceAmt');if(el)el.textContent=fmtMoney(b);var bc=document.getElementById('balanceCoins');if(bc)bc.textContent=own?'':fmtCoins(coinVal)+' · 1000 coins = $1';
  var hb=document.getElementById('headerBalance');if(hb&&own)hb.textContent='💰 '+fmtMoney(b);
  var cb=document.getElementById('cashBalance');if(cb)cb.textContent=fmtMoney(b);
  if(pc){pc.dataset.balance=(Math.round((Number(b)||0)*100)/100).toFixed(2);pc.dataset.coins=coinVal;
    if(canCashout!==undefined)pc.dataset.canCashout=canCashout?'1':'';}
  var btn=document.getElementById('cashOutBtn');
  if(btn&&pc&&!own){var minC=Number(pc.dataset.minCoins||500);var can=canCashout!==undefined?!!canCashout:coinVal>=minC;
    btn.disabled=!can;btn.setAttribute('aria-disabled',can?'false':'true');btn.textContent='Cash Out →';}
  if(typeof loadPromoRate==='function')loadPromoRate();
  var sub=document.getElementById('balanceSub');
  if(sub&&pc&&pc.dataset.mainLink)sub.textContent='⭐ The promoter pays you manually.';
  else if(sub&&pc&&pending!==undefined)sub.textContent=Number(pending)>0?'⏳ Withdraw pending — admin will check and pay.':(own?'Earned from completed offers under your promoter link.':(pc.dataset.canCashout?'✅ Ready — cash out now.':'Minimum withdraw '+fmtMoney(Number(pc.dataset.minCoins||500)/1000)+'.'));
}
var wdMethod='ltc',cashMethod='ltc';
function setWdMethod(m){wdMethod=m;
 var a=document.getElementById('wdTabLtc'),b=document.getElementById('wdTabBinance');
 if(a)a.classList.toggle('on',m==='ltc');if(b)b.classList.toggle('on',m==='binance');
 var lf=document.getElementById('wdLtcField'),bf=document.getElementById('wdBinanceField'),rr=document.getElementById('wdRateRow'),note=document.getElementById('wdNote');
 if(lf)lf.style.display=m==='ltc'?'':'none';if(bf)bf.style.display=m==='binance'?'':'none';
 if(rr)rr.style.display=m==='ltc'?'':'none';
 if(note)note.textContent=m==='binance'?'Admin checks and sends payment to your Binance Pay UID.':'Admin checks and sends payment to your LTC address. The Rate above is locked when you request.';
 loadPromoRate();}
function setCashMethod(m){cashMethod=m;
 var a=document.getElementById('cashTabLtc'),b=document.getElementById('cashTabBinance');
 if(a)a.classList.toggle('on',m==='ltc');if(b)b.classList.toggle('on',m==='binance');
 var lf=document.getElementById('cashLtcField'),bf=document.getElementById('cashBinanceField'),rr=document.getElementById('cashRateRow');
 if(lf)lf.style.display=m==='ltc'?'':'none';if(bf)bf.style.display=m==='binance'?'':'none';
 if(rr)rr.style.display=m==='ltc'?'':'none';
 loadCashRate();}
var wtl=document.getElementById('wdTabLtc');if(wtl)wtl.addEventListener('click',function(){setWdMethod('ltc');});
var wtb=document.getElementById('wdTabBinance');if(wtb)wtb.addEventListener('click',function(){setWdMethod('binance');});
var ctl=document.getElementById('cashTabLtc');if(ctl)ctl.addEventListener('click',function(){setCashMethod('ltc');});
var ctb=document.getElementById('cashTabBinance');if(ctb)ctb.addEventListener('click',function(){setCashMethod('binance');});
function loadCashRate(){
  var rateEl=document.getElementById('cashRate'),recEl=document.getElementById('cashReceive'),note=document.getElementById('cashNote');
  if(!rateEl||!pc)return;
  var amountField=document.getElementById('cashAmountField');
  var amountInput=document.getElementById('cashAmount');
  if(amountField)amountField.style.display=pc.dataset.own?'block':'none';
  var amount=Number(pc.dataset.balance||0);
  if(pc.dataset.own&&amountInput&&Number(amountInput.value)>0)amount=Math.min(amount,Number(amountInput.value));
  if(cashMethod==='binance'){
    if(note)note.innerHTML='Admin checks and pays to your <b>Binance Pay UID</b>.';
    rateEl.textContent='—';if(recEl)recEl.textContent=fmtMoney(amount)+' via Binance Pay';return;}
  if(note&&pc.dataset.own)note.innerHTML='Withdraw any amount up to your balance, or tap <b>MAX</b> for the full balance. Admin checks and pays in LTC.';
  if(note&&!pc.dataset.own)note.innerHTML='Minimum withdraw <b>'+fmtMoney(Number(pc.dataset.minCoins||500)/1000)+'</b> (1000 coins = $1). Your full balance will be withdrawn to LTC; admin checks and pays.';
  rateEl.textContent='…';if(recEl)recEl.textContent='≈ — LTC';
  fetch('/api/ltc-rate?amount='+encodeURIComponent(amount),{headers:{accept:'application/json'}})
  .then(function(r){return r.json();}).then(function(d){
    if(d&&d.rate>0){rateEl.textContent='$'+Number(d.rate).toFixed(2)+' / LTC';
      if(recEl)recEl.textContent='≈ '+Number(d.ltc_amount||0).toFixed(8)+' LTC';}
    else{rateEl.textContent='—';if(recEl)recEl.textContent='≈ — LTC';}
  }).catch(function(){rateEl.textContent='—';});
}
function loadPromoRate(){
  var rateEl=document.getElementById('promoRate'),recEl=document.getElementById('promoReceive');
  if(!rateEl||!pc||!pc.dataset.own)return;
  var bal=Number(pc.dataset.balance||0);var amtEl=document.getElementById('wdAmount');
  var amount=amtEl&&Number(amtEl.value)>0?Math.min(bal,Number(amtEl.value)):bal;
  var after=document.getElementById('wdAfter');if(after)after.textContent=fmtMoney(Math.max(0,bal-amount));
  var wdb=document.getElementById('wdBalance');if(wdb)wdb.textContent=fmtMoney(bal);
  var ws=document.getElementById('wdSubmit');if(ws)ws.disabled=!(bal>0&&amount>0&&amount<=bal);
  if(wdMethod==='binance'){rateEl.textContent='—';if(recEl)recEl.textContent=fmtMoney(amount)+' via Binance Pay';return;}
  fetch('/api/ltc-rate?amount='+encodeURIComponent(amount),{headers:{accept:'application/json'}})
  .then(function(r){return r.json();}).then(function(d){
    if(d&&d.rate>0){rateEl.textContent='$'+Number(d.rate).toFixed(2)+' / LTC';
      if(recEl)recEl.textContent='≈ '+Number(d.ltc_amount||0).toFixed(8)+' LTC';}
    else{rateEl.textContent='—';if(recEl)recEl.textContent='≈ — LTC';}
  }).catch(function(){rateEl.textContent='—';});
}
loadPromoRate();setInterval(loadPromoRate,60000);
var wdAmt=document.getElementById('wdAmount');if(wdAmt)wdAmt.addEventListener('input',loadPromoRate);
var wdMax=document.getElementById('wdMaxBtn');if(wdMax)wdMax.addEventListener('click',function(){var a=document.getElementById('wdAmount');if(a&&pc)a.value=Number(pc.dataset.balance||0).toFixed(2);loadPromoRate();});
var wdSub=document.getElementById('wdSubmit');if(wdSub)wdSub.addEventListener('click',function(){
  var msg=document.getElementById('wdMsg');var address=document.getElementById('wdAddress').value.trim();
  var binanceUid=(document.getElementById('wdBinanceUid')||{}).value||'';binanceUid=binanceUid.trim();
  var amount=Number(document.getElementById('wdAmount').value||0);var bal=Number(pc?pc.dataset.balance:0);
  if(!(amount>0)){msg.textContent='Enter an amount.';msg.className='cashMsg err';return;}
  if(amount>bal){msg.textContent='Amount is more than your balance.';msg.className='cashMsg err';return;}
  if(wdMethod==='ltc'&&!address){msg.textContent='Enter your LTC address.';msg.className='cashMsg err';document.getElementById('wdAddress').focus();return;}
  if(wdMethod==='binance'&&!/^[0-9]{5,20}$/.test(binanceUid)){msg.textContent='Enter your Binance Pay UID (numbers only).';msg.className='cashMsg err';document.getElementById('wdBinanceUid').focus();return;}
  var btn=this;btn.disabled=true;msg.textContent='Sending request…';msg.className='cashMsg';
  fetch('/api/withdraw',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({s1:pc?pc.dataset.s1:'',p:pc?pc.dataset.p:'',method:wdMethod,ltc_address:wdMethod==='ltc'?address:'',binance_uid:wdMethod==='binance'?binanceUid:'',visitor_id:gcVisitorId,amount:amount})})
  .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
  .then(function(x){btn.disabled=false;
    if(!x.ok){msg.textContent=x.d.error||'Request failed — try again.';msg.className='cashMsg err';return;}
    setBalance(x.d.balance,x.d.pending,x.d.coins,false);
    msg.textContent=wdMethod==='binance'?'✅ Withdraw request sent! Admin will check and pay to your Binance Pay UID.':'✅ Withdraw request sent! Admin will check and pay to your LTC address.';msg.className='cashMsg ok';var a=document.getElementById('wdAmount');if(a)a.value=Number(x.d.balance||0).toFixed(2);loadPromoRate();
  }).catch(function(){btn.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});
});
function closeCash(){cashOverlay.classList.remove('open');document.body.style.overflow='';}
var cashBtn=document.getElementById('cashOutBtn');
if(cashBtn)cashBtn.addEventListener('click',function(){
  var msg=document.getElementById('cashMsg');msg.textContent='';msg.className='cashMsg';
  setBalance(pc?pc.dataset.balance:0,undefined,pc?Number(pc.dataset.coins||0):0,pc?!!pc.dataset.canCashout:undefined);
  var ai=document.getElementById('cashAmount');if(ai&&pc&&pc.dataset.own)ai.value=Number(pc.dataset.balance||0).toFixed(2);
  loadCashRate();
  if(!pc){msg.textContent='Open GiftCash first.';msg.className='cashMsg err';}
  cashOverlay.classList.add('open');document.body.style.overflow='hidden';
});
document.getElementById('cashClose').addEventListener('click',closeCash);
var maxBtn=document.getElementById('cashMaxBtn');if(maxBtn)maxBtn.addEventListener('click',function(){var ai=document.getElementById('cashAmount');if(ai&&pc)ai.value=Number(pc.dataset.balance||0).toFixed(2);loadCashRate();});
var amtIn=document.getElementById('cashAmount');if(amtIn)amtIn.addEventListener('input',loadCashRate);
(function(){var dataEl=document.getElementById('historyData');if(!dataEl)return;
var items=[];try{items=JSON.parse(dataEl.textContent||'[]');}catch(e){}
var rowsEl=document.getElementById('historyRows'),pageEl=document.getElementById('historyPage');
(function(){
 var tabs=document.getElementById('promoTabs');if(!tabs)return;
 var sections={
  overview:['overviewBox'],
  links:['marginBox'],
  history:['historyCard'],
  withdraw:['withdrawBox'],
  settings:['settingsBox','accountRow']
 };
 function show(id,el){var e=document.getElementById(id);if(e)e.style.display=el?'':'none';}
 function setTab(name){
  tabs.querySelectorAll('button').forEach(function(b){b.classList.toggle('on',b.dataset.tab===name);});
  var all=['overviewBox','marginBox','historyCard','withdrawBox','settingsBox','accountRow'];
  all.forEach(function(id){show(id,(sections[name]||[]).indexOf(id)>=0);});
  var offers=document.querySelector('.listHead');if(offers)offers.style.display=name==='overview'?'':'none';
  var grid=document.getElementById('offersGrid');if(grid)grid.style.display=name==='overview'?'':'none';
  var warn=document.querySelector('.warning');if(warn)warn.style.display=name==='overview'?'':'none';
  var steps=document.querySelector('.steps');if(steps)steps.style.display=name==='overview'?'':'none';
  try{localStorage.setItem('gc_promo_tab',name);}catch(e){}
  if(location.hash)history.replaceState(null,'',location.pathname+location.search);
 }
 tabs.addEventListener('click',function(e){var b=e.target.closest('button[data-tab]');if(b)setTab(b.dataset.tab);});
 document.querySelectorAll('[data-goto]').forEach(function(b){b.addEventListener('click',function(){setTab(b.dataset.goto);window.scrollTo({top:0,behavior:'smooth'});});});
 var start='overview';
 var m=String(location.hash||'').match(/^#tab-(overview|links|history|withdraw|settings)$/);
 if(m)start=m[1];else{try{var saved=localStorage.getItem('gc_promo_tab');if(saved&&sections[saved]!==undefined)start=saved;}catch(e){}}
 setTab(start);
})();
var prev=document.getElementById('historyPrev'),next=document.getElementById('historyNext');
var page=0,per=5,pages=Math.max(1,Math.ceil(items.length/per));
function escH(x){return String(x==null?'':x).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function fmtDate(t){if(!t)return '—';var d=new Date(t);return d.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'})+' '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});}
function render(){if(!items.length){rowsEl.innerHTML='<div class="historyEmpty">No completed offers yet. Share your promoter link — completions will show here.</div>';}
else{rowsEl.innerHTML=items.slice(page*per,page*per+per).map(function(h){
return '<button type="button" class="historyRow"><b>'+escH(h.offer)+'</b><span class="hAmt" style="color:'+(h.status==='Credited'?'#4ade80':'#fbbf24')+'">'+(h.status==='Credited'?'+':'')+'$'+Number(h.amount).toFixed(2)+'</span>'
+'<span class="hSub">'+escH(h.source)+(h.country?' · '+escH(h.country):'')+' · '+escH(fmtDate(h.date))+(Number(h.bonus)>0?' · 🎁 +'+Number(h.bonus_percent||0)+'% bonus +$'+Number(h.bonus).toFixed(2):'')+'</span>'
+'<span class="hStatus" style="color:'+(h.status==='Credited'?'#4ade80':'#fbbf24')+'">'+escH(h.status)+'</span>'
+'<span class="hDetail">Offer: '+escH(h.offer)+'<br>Source: '+escH(h.source)+'<br>Country: '+escH(h.country||'—')+'<br>Date: '+escH(fmtDate(h.date))+'<br>You earned: $'+Number(h.amount).toFixed(2)+(Number(h.bonus)>0?'<br>🎁 Bonus: +'+Number(h.bonus_percent||0)+'% (+$'+Number(h.bonus).toFixed(2)+' included above)':'')+'<br>Status: '+escH(h.status)+'</span></button>';}).join('');
var btns=rowsEl.querySelectorAll('.historyRow');for(var i=0;i<btns.length;i++)btns[i].addEventListener('click',function(){this.classList.toggle('open');});}
pageEl.textContent='Page '+(page+1)+' / '+pages;prev.disabled=page<=0;next.disabled=page>=pages-1;}
prev.addEventListener('click',function(){if(page>0){page--;render();}});
next.addEventListener('click',function(){if(page<pages-1){page++;render();}});
render();})();
cashOverlay.addEventListener('click',function(e){if(e.target===cashOverlay)closeCash();});
document.getElementById('cashSubmit').addEventListener('click',function(){
  var msg=document.getElementById('cashMsg');
  var address=document.getElementById('cashAddress').value.trim();
  var binanceUid=((document.getElementById('cashBinanceUid')||{}).value||'').trim();
  var s1=pc?pc.dataset.s1:'';
  var promoP=pc?pc.dataset.p:'';
  
  if(cashMethod==='ltc'&&!address){msg.textContent='Enter your LTC address.';msg.className='cashMsg err';return;}
  if(cashMethod==='binance'&&!/^[0-9]{5,20}$/.test(binanceUid)){msg.textContent='Enter your Binance Pay UID (numbers only).';msg.className='cashMsg err';return;}
  var btn=this;btn.disabled=true;msg.textContent='Sending request…';msg.className='cashMsg';
  fetch('/api/withdraw',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({s1:s1,p:promoP,method:cashMethod,ltc_address:cashMethod==='ltc'?address:'',binance_uid:cashMethod==='binance'?binanceUid:'',visitor_id:gcVisitorId,amount:(pc&&pc.dataset.own&&document.getElementById('cashAmount'))?Number(document.getElementById('cashAmount').value||0):undefined})})
  .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
  .then(function(x){
    btn.disabled=false;
    if(!x.ok){msg.textContent=x.d.error||'Request failed — try again.';msg.className='cashMsg err';
      if(x.d.error&&x.d.error.indexOf('Login to your promoter account')===0){setTimeout(function(){closeCash();openAuth('login');},1400);}
      return;}
    setBalance(x.d.balance,x.d.pending,x.d.coins,false);
    msg.textContent=cashMethod==='binance'?'✅ Withdraw request sent! Admin will check and pay to your Binance Pay UID.':'✅ Withdraw request sent! Admin will check and pay to your LTC address.';msg.className='cashMsg ok';
    document.getElementById('cashAddress').value='';var cb=document.getElementById('cashBinanceUid');if(cb)cb.value='';
    setTimeout(closeCash,2600);
  }).catch(function(){btn.disabled=false;msg.textContent='Connection failed — try again.';msg.className='cashMsg err';});
});
if(pc){
  function pollProgress(){
    var qs=new URLSearchParams(location.search);
    var q=(pc.dataset.p?('p='+encodeURIComponent(pc.dataset.p)):('s1='+encodeURIComponent(qs.get('s1')||'')))+(gcVisitorId?('&visitor_id='+encodeURIComponent(gcVisitorId)):'');
    fetch('/api/progress?'+q,{headers:{accept:'application/json'}})
    .then(function(r){return r.json();}).then(function(d){
      if(!d||typeof d.completed!=='number')return;
      if(pc.dataset.own){
        var set=function(id,v){var e=document.getElementById(id);if(e)e.textContent=v;};
        set('statTotalLeads',(d.total_leads||0)+' leads');set('statCompleted',d.total_leads||0);
        set('statToday',d.today_leads||0);set('statVisitors',d.unique_visitors||0);
        set('statVisitorEarned',fmtMoney(d.visitor_earned||0));set('ovTotalLeads',d.total_leads||0);if(d.earned!==undefined)set('ovTotalIncome',fmtMoney(d.earned));
      }else{
        var done=d.completed||0,maxO=d.max_offers||2,minC=d.min_coins||500,earnC=d.earned_coins||0;
        var pt=document.getElementById('progressText');if(pt)pt.textContent=Math.min(done,maxO)+'/'+maxO+' offers';
        var bf=document.getElementById('barFill');if(bf)bf.style.width=Math.min(100,Math.round(earnC/minC*100))+'%';
        var ps=document.getElementById('progressSub');if(ps)ps.textContent=d.locked?('✅ '+done+' offer'+(done===1?'':'s')+' completed on this browser — offer limit reached.'+(pc.dataset.mainLink?' ⭐ The promoter pays you manually.':'')):done>0?('✅ '+done+' offer'+(done===1?'':'s')+' completed on this browser.'+(pc.dataset.mainLink?' ⭐ The promoter pays you manually.':'')):pc.dataset.mainLink?'⭐ The promoter pays you manually.':('1 big offer or '+maxO+' offers max. Tip: try a bigger offer to withdraw faster.');
        if(d.locked&&!pc.dataset.locked){pc.dataset.locked='1';setTimeout(function(){location.reload();},1200);}
      }
      if(typeof d.balance==='number')setBalance(d.balance,d.pending,d.coins,d.can_cashout);
    }).catch(function(){});
  }
  setInterval(pollProgress,5000);
}
`;
function landingPage(s1, s2, { offers = [], configured = false, offerUrl = "", cutPercent = 0, progress = null, ticker = [], country = "", account = null, visitorMode = false, promoToken = "", marginPercent = 50, promoLink = "", ownPage = false, gate = false, visitorId = "", history = [], promoLinks = [], myLink = "", adminCut = 0, promoKind = "promote", ipCompleted = false } = {}) {
  const visitorCountry = countryInfo(country);
  const safeUser = /^[A-Za-z0-9_.-]{1,64}$/.test(s1 || "") ? s1 : "";
  const chip = (safeUser && !visitorMode) ? `<div class="chip"><span class="dot"></span> Promoter: <b>${escHtml(safeUser)}</b></div>` : "";
  let progressCard = "";
  if (progress) {
    const done = Math.max(0, Number(progress.completed) || 0);
    const goal = Math.max(1, Number(progress.goal) || 1);
    const pct = Math.min(100, Math.round(done / goal * 100));
    const bal = money(progress.balance).toFixed(2);
    const minCoins = Math.max(0, Number(progress.minCoins) || 500);
    const maxOffers = Math.max(1, Number(progress.maxOffers) || 2);
    const coins = Math.max(0, Number(progress.coins) || 0);
    const earnedCoins = Math.max(coins, Number(progress.earnedCoins) || 0);
    const locked = !ownPage && (done >= maxOffers || !!progress.locked);
    const mainLinkVisitor = visitorMode && promoKind === "own";
    const canCashout = ownPage ? Number(progress.balance) > 0 : !!progress.canCashout;
    const coinPct = minCoins > 0 ? Math.min(100, Math.round(earnedCoins / minCoins * 100)) : 100;
    progressCard = `${ownPage ? `<nav class="promoTabs" id="promoTabs" aria-label="Promoter sections">
<button type="button" data-tab="overview" class="on" aria-label="Overview"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/></svg><span>Overview</span></button><button type="button" data-tab="links" aria-label="My Links"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 14a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg><span>My Links</span></button><button type="button" data-tab="history" aria-label="History"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3.5 2"/></svg><span>History</span></button><button type="button" data-tab="withdraw" aria-label="Withdraw"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1" fill="currentColor"/></svg><span>Withdraw</span></button><button type="button" data-tab="settings" aria-label="Settings"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg><span>Settings</span></button>
</nav>` : ""}<section class="progressCard balanceCard" id="progressCard" data-completed="${done}" data-goal="${goal}" data-last="${escAttr(progress.lastLeadId || "")}" data-s1="${escAttr(visitorMode ? "" : safeUser)}" data-p="${escAttr(promoToken)}" data-balance="${bal}" data-coins="${coins}" data-min-coins="${minCoins}" data-max-offers="${maxOffers}" data-visitor-id="${escAttr(visitorId)}" data-own="${ownPage ? "1" : ""}" data-main-link="${mainLinkVisitor ? "1" : ""}" data-locked="${locked ? "1" : ""}" data-can-cashout="${canCashout ? "1" : ""}">
<div class="balanceTop"><span class="balanceLabel">💰 Your balance</span><b class="balanceAmt" id="balanceAmt">$${bal}</b></div>${ownPage ? "" : `<div class="balanceCoins" id="balanceCoins">${coins.toLocaleString("en-US")} coins · 1000 coins = $1</div>`}
${ownPage && Number(progress.bonusEarned) > 0 ? `<div class="balanceSub" id="balanceBonus">🎁 Bonus included in your balance: <b>+$${money(progress.bonusEarned).toFixed(2)}</b></div>` : ""}
<div class="balanceSub" id="balanceSub">${mainLinkVisitor ? "⭐ The promoter pays you manually." : Number(progress.pending) > 0 ? "⏳ Withdraw pending — admin will check and pay." : ownPage ? "Earned from completed offers under your promoter link." : canCashout ? "✅ Ready — cash out to LTC." : `Minimum withdraw <b>$${(minCoins / COINS_PER_USD).toFixed(2)}</b>.`}</div>
${ownPage || mainLinkVisitor ? "" : `<button type="button" class="cashOutBtn" id="cashOutBtn" ${canCashout ? "" : "disabled aria-disabled=\"true\""}>Cash Out →</button>`}
${visitorMode ? "" : `<div class="accountRow" id="accountRow" ${ownPage ? 'style="display:none"' : ""} data-account="${escAttr(account ? account.username : "")}">
${ownPage
  ? `<button type="button" class="accountBtn ghost" id="logoutBtn2">Logout (${escHtml(account.username)})</button>`
  : account
    ? `<button type="button" class="accountBtn" id="myPageBtn">My page (${escHtml(account.username)})</button><button type="button" class="accountBtn ghost" id="logoutBtn2">Logout</button>`
    : `<button type="button" class="accountBtn" id="signupBtn">Create account</button><button type="button" class="accountBtn ghost" id="loginBtn2">Login</button>`}
</div>`}
${ownPage ? `<div class="marginBox" id="marginBox" style="display:none">
<div class="secHead" style="border:0;padding:0;margin:0 0 10px"><h2>🔗 Promote Links</h2><p>Make up to 5 links. Your cut comes to you, visitor is paid automatically.</p></div>
<label for="marginInput">🤝 Your cut % — you keep this, visitor gets the rest</label>
<div class="marginRow"><input id="marginInput" type="number" min="0" max="90" step="1" inputmode="numeric" value="${escAttr(marginPercent)}"><input id="linkNameInput" type="text" maxlength="40" placeholder="Name e.g. Facebook"></div>
<button type="button" id="genLinkBtn" class="genLinkFull" ${promoLinks.length>=5?"disabled aria-disabled=\"true\"":""}>${promoLinks.length>=5?"Max 5 links — delete one to make a new link":"Generate promote link"}</button>
<div class="marginNote">Max 5 promote links. Name a link (e.g. Facebook, Telegram) to see in History which link a completion came from. Delete a link only if you no longer share it — a deleted link stops working.</div>
<div class="marginNote">Example: your cut 50% → visitor earns half, you keep half. Max cut 90% so the visitor always earns. Your username never shows in the link.</div>
<div class="promoLinkOut" id="promoLinkOut">${promoLink ? escHtml(promoLink) : ""}</div>
<div class="myLinksHead"><b>🔗 Promote links (${promoLinks.length}/5)</b><input id="linkSearch" type="search" placeholder="Search name or link…" aria-label="Search links"></div>
<div class="myLinks" id="myLinks"></div>
<div class="historyPager" id="linkPager"><button type="button" id="linkPrev">‹ Prev</button><span id="linkPage"></span><button type="button" id="linkNext">Next ›</button></div>
<script type="application/json" id="myLinksData">${JSON.stringify([...promoLinks].reverse().map(l => ({ name: l.name || "Default link", margin: l.margin_percent, link: l.link, token: l.token }))).replace(/</g, "\\u003c")}</script>
</div>` : ""}
${ownPage ? `<div id="overviewBox">
<div class="exploreBox" id="myLinkBox"><div class="secHead"><h2>⭐ My Link</h2><p>Full payment comes to your balance. Share with your own people, pay them yourself.</p></div><div class="promoLinkOut">${escHtml(myLink)}</div><div class="quickRow"><button type="button" class="accountBtn" id="copyOwnLinkBtn" data-copy="${escAttr(myLink)}">🔗 Copy My Link</button><button type="button" class="qrBtn" data-qr="${escAttr(myLink)}" data-qr-title="⭐ My Link" aria-label="Show QR code for My Link"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M18 18h3v3h-3z"/></svg><span>QR</span></button><button type="button" class="cashOutBtn" data-goto="withdraw">Cash Out →</button></div><div class="ovStats"><div class="ovStat"><small>Total leads</small><b id="ovTotalLeads">${Number(progress.totalLeads)||0}</b></div><div class="ovStat"><small>Total income</small><b id="ovTotalIncome">$${money(progress.earned).toFixed(2)}</b></div></div></div>
</div>
<div id="withdrawBox" style="display:none">
<div class="secHead"><h2>💸 Withdraw</h2><p>No minimum — withdraw any amount up to your balance. Choose LTC or Binance Pay.</p></div>
<div class="payTabs" role="tablist" aria-label="Withdraw method"><button type="button" class="payTab payTabLtc on" id="wdTabLtc">🔵 Litecoin<small>LTC address</small></button><button type="button" class="payTab payTabBinance" id="wdTabBinance">🟡 Binance Pay<small>UID only</small></button></div>
<div class="wdForm">
<div class="cashField"><label>Amount (USD)</label><div class="amountRow"><input id="wdAmount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${bal}"><button type="button" class="maxBtn" id="wdMaxBtn">MAX</button></div></div>
<div class="cashField" id="wdLtcField"><label>Your LTC (Litecoin) address</label><input id="wdAddress" type="text" placeholder="ltc1... or L..." autocomplete="off" spellcheck="false" value="${escAttr(account.ltc_address || "")}"></div>
<div class="cashField" id="wdBinanceField" style="display:none"><label>Your Binance Pay UID</label><input id="wdBinanceUid" type="text" inputmode="numeric" placeholder="e.g. 123456789" autocomplete="off" spellcheck="false" value="${escAttr(account.binance_uid || "")}"></div>
<div class="infoRows"><div class="infoRow"><span>Available balance</span><b id="wdBalance">$${bal}</b></div><div class="infoRow" id="wdRateRow"><span>Rate</span><b id="promoRate">…</b></div><div class="infoRow"><span>You receive</span><b id="promoReceive">≈ — LTC</b></div><div class="infoRow"><span>Balance after</span><b id="wdAfter">$0.00</b></div><div class="infoRow"><span>Status</span><b>${Number(progress.pending) > 0 ? "⏳ A withdraw is pending admin check" : "Ready"}</b></div></div>
<button type="button" class="cashOutBtn" id="wdSubmit" ${canCashout ? "" : "disabled aria-disabled=\"true\""}>Cash Out →</button>
<div class="cashMsg" id="wdMsg"></div>
<div class="progressSub" id="wdNote">Admin checks and sends payment to your LTC address. The Rate above is locked when you request.</div>
</div>
</div>
<div class="historyCard" id="historyCard" style="display:none">
<div class="secHead"><h2>🕘 History</h2><p>Every completed offer under your links — offer, source link, country, date and what you earned. Tap a row for details.</p></div>
<div class="historyHead"><span class="count">${history.length} completed</span></div><div id="historyRows"></div><div class="historyPager"><button type="button" id="historyPrev">‹ Prev</button><span id="historyPage"></span><button type="button" id="historyNext">Next ›</button></div><script type="application/json" id="historyData">${JSON.stringify(history).replace(/</g, "\\u003c")}</script>
</div>` : `<div class="progressTop progressMini"><span>🎯 Your progress</span><b id="progressText">${Math.min(done,maxOffers)}/${maxOffers} offers</b></div>
<div class="bar"><div class="barFill" id="barFill" style="width:${coinPct}%"></div></div>
<div class="progressSub" id="progressSub">${ipCompleted ? `⛔ IP address offer completed — change IP to do another offer.` : locked ? `✅ ${done} offer${done===1?"":"s"} completed on this browser — offer limit reached.${mainLinkVisitor ? " ⭐ The promoter pays you manually." : ""}` : done > 0 ? `✅ ${done} offer${done===1?"":"s"} completed on this browser.${mainLinkVisitor ? " ⭐ The promoter pays you manually." : ""}` : promoKind === "own" ? "⭐ The promoter pays you manually." : `1 big offer or ${maxOffers} offers max. Tip: try a bigger offer to withdraw faster.`}</div>
<div class="progressNote">${mainLinkVisitor ? "No account needed. Complete offers here — the promoter pays you manually." : "No account needed. Your balance stays in this browser — clearing browser data can lose them, so cash out when ready."}</div>`}
${ownPage ? `<div class="settingsBox" id="settingsBox" style="display:none">
<div class="secHead" style="border:0;padding:0;margin:0"><h2>⚙️ Settings</h2><p>Your account, payout address and password.</p></div>
<div class="infoRows"><div class="infoRow"><span>Promoter</span><b>${escHtml(account.username)}</b></div><div class="infoRow"><span>Member since</span><b>${account.created_at ? new Date(account.created_at).toISOString().slice(0,10) : "—"}</b></div><div class="infoRow"><span>Balance</span><b>$${bal}</b></div><div class="infoRow"><span>Total leads</span><b>${Number(progress.totalLeads)||0}</b></div><div class="infoRow"><span>Total income</span><b>$${money(progress.earned).toFixed(2)}</b></div><div class="infoRow"><span>Promote links</span><b>${promoLinks.length}/5</b></div></div>
<div class="secHead"><h2>⭐ My Link</h2><p>Full payment comes to your balance.</p></div>
<div class="promoLinkOut">${escHtml(myLink)}</div>
<div class="settingsLinkRow"><button type="button" class="accountBtn" id="copyMyLinkSettings" data-copy="${escAttr(myLink)}">🔗 Copy My Link</button><button type="button" class="qrBtn" data-qr="${escAttr(myLink)}" data-qr-title="⭐ My Link" aria-label="Show QR code for My Link"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M18 18h3v3h-3z"/></svg><span>QR</span></button></div>
<div class="secHead"><h2>💸 Saved LTC address</h2><p>Withdraw page will use this address automatically.</p></div>
<div class="cashField"><label>Your LTC (Litecoin) address</label><input id="setLtcAddress" type="text" placeholder="ltc1... or L..." autocomplete="off" spellcheck="false" value="${escAttr(account.ltc_address || "")}"></div>
<button type="button" class="genLinkFull" id="saveLtcBtn">Save LTC address</button>
<div class="cashMsg" id="ltcMsg"></div>
<div class="secHead"><h2>🟡 Saved Binance Pay UID</h2><p>Withdraw page will use this UID automatically.</p></div>
<div class="cashField"><label>Your Binance Pay UID</label><input id="setBinanceUid" type="text" inputmode="numeric" placeholder="e.g. 123456789" autocomplete="off" spellcheck="false" value="${escAttr(account.binance_uid || "")}"></div>
<button type="button" class="genLinkFull" id="saveBinanceBtn" style="background:linear-gradient(135deg,#f0b90b,#f8d33a);color:#1a1200">Save Binance UID</button>
<div class="cashMsg" id="binanceMsg"></div>
<div class="secHead"><h2>🔑 Change password</h2><p>Use at least 8 characters.</p></div>
<div class="cashField"><label>Current password</label><input id="curPassword" type="password" autocomplete="current-password"></div>
<div class="cashField" style="margin-top:9px"><label>New password</label><input id="newPassword" type="password" autocomplete="new-password"></div>
<div class="cashField" style="margin-top:9px"><label>New password again</label><input id="newPassword2" type="password" autocomplete="new-password"></div>
<button type="button" class="genLinkFull" id="changePwBtn">Change password</button>
<div class="cashMsg" id="pwMsg"></div>
<div class="secHead"><h2>💬 Support</h2><p>Problem with a lead or payment? Mail us with your promoter name.</p></div>
<a class="accountBtn" href="mailto:admin@giftcash.fun" style="display:block;text-align:center;text-decoration:none">✉️ admin@giftcash.fun</a>

</div>` : ""}
</section>`;
  }
  const tickFlag = (cc) => /^[A-Z]{2}$/.test(String(cc||"").toUpperCase()) ? String.fromCodePoint(...[...String(cc).toUpperCase()].map(c => 127397 + c.charCodeAt(0))) : "";
  const tickCard = (t) => { const wd = t.kind === "withdrawal"; const coins = Number(t.coins) || Math.round((Number(t.amount)||0)*COINS_PER_USD);
    return `<span class="tickItem"><span class="tickLogo${wd ? " wd" : ""}">${wd ? "💸" : "🎁"}</span><span class="tickMain"><span class="tickWho">${t.user ? escHtml(t.user) + " " : ""}${t.country ? tickFlag(t.country) + " " : ""}<span class="tickVerb">${wd ? "withdrew" : "completed ✓"}</span></span><span class="tickOffer">${escHtml(wd ? "Withdrawal paid" : (t.offer || "an offer"))}</span></span><span class="tickReward"><span class="tickCoins"><span class="coinIco"></span>${coins.toLocaleString("en-US")}</span><span class="tickAmt">${wd ? "$" : "+$"}${escHtml(t.amount)}</span></span></span>`; };
  const tickItems = ticker.length
    ? ticker.map(tickCard).join("")
    : `<span class="tickItem tickEmpty"><span class="tickLogo">🎁</span><span class="tickMain"><span class="tickWho">Live completions</span><span class="tickOffer">Complete an offer to be the first!</span></span></span>`;
  const tickDur = Math.max(18, ticker.length * 7);
  const tickerHtml = `<section class="ticker" id="liveTicker" aria-label="Live leads" data-visitor="${visitorMode ? "1" : ""}" data-ids="${escAttr(JSON.stringify(ticker.map(t => `${t.kind || "lead"}|${t.created_at || ""}|${t.offer || ""}|${t.amount || ""}`)))}"><span class="liveBadge" aria-hidden="true"><span class="liveDot"></span></span><div class="tickViewport"><div class="tickTrack" id="tickTrack" style="animation-duration:${tickDur}s">${tickItems}${tickItems}</div></div></section>`;
  const offersLocked = !ownPage && progress && (!!progress.locked || ipCompleted);
  let body = "";
  // Never show a $0.00 / 0-coins offer: BD payouts are tiny and the split
  // can round to nothing — those offers are dropped, not displayed as zero.
  const rewardOf = (o) => o.payout > 0 ? (visitorMode ? (o.payout * cutPercent / 100) : Number(displayPayout(String(o.payout), cutPercent))) : 0;
  const fmtUsd = (v) => "$" + (v >= 0.01 ? v.toFixed(2) : v.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00"));
  offers = offers.filter(o => Math.floor(rewardOf(o) * COINS_PER_USD) >= 1);
  if (ownPage) { /* Promoter dashboard: NO offers anywhere — offers only via own promote link. */ }
  else if (offers.length) {
    const rows = offers.map((o, i) => {
      const rewardUsd = rewardOf(o);
      const rewardCoins = Math.floor(rewardUsd * COINS_PER_USD);
      const reward = ownPage ? fmtUsd(rewardUsd) : fmtUsd(rewardUsd) + " · " + rewardCoins.toLocaleString("en-US") + " coins";
      const rewardHtml = !ownPage ? fmtUsd(rewardUsd) + "<small>" + rewardCoins.toLocaleString("en-US") + " coins</small>" : escHtml(reward);
      const req = o.requirement || "Complete the offer steps to earn your reward.";
      let hue = 0; for (const ch of o.name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
      const cover = o.image
        ? `<img class="coverImg" src="${escAttr(o.image)}" alt="${escAttr(o.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('noImg');this.remove()">`
        : "";
      return `<button type="button" class="offer${offersLocked ? " lockedOffer" : ""}" ${offersLocked ? "disabled aria-disabled=\"true\"" : ""} data-i="${i}" data-name="${escAttr(o.name)}" data-req="${escAttr(req)}" data-reward="${escAttr(reward)}" data-link="${escAttr(offersLocked ? "" : (o.goLink || ""))}" data-img="${escAttr(o.image || "")}" data-cat="${escAttr(o.category || "Offer")}" data-country="${escAttr(visitorCountry ? visitorCountry.flag + " " + visitorCountry.name : "")}" data-hue="${hue}">
<span class="cover${o.image ? "" : " noImg"}" style="--h:${hue}">${cover}<span class="coverFallback" aria-hidden="true"><svg class="coverArt" viewBox="0 0 200 120" fill="none"><circle cx="172" cy="16" r="36" fill="rgba(255,255,255,.16)"/><circle cx="18" cy="110" r="28" fill="rgba(255,255,255,.12)"/><g><rect x="62" y="52" width="76" height="52" rx="8" fill="rgba(255,255,255,.92)"/><rect x="56" y="38" width="88" height="18" rx="7" fill="rgba(255,255,255,.75)"/><rect x="94" y="38" width="12" height="66" fill="rgba(0,0,0,.18)"/><circle cx="88" cy="30" r="11" stroke="rgba(255,255,255,.9)" stroke-width="6"/><circle cx="112" cy="30" r="11" stroke="rgba(255,255,255,.9)" stroke-width="6"/></g><circle cx="160" cy="88" r="15" fill="#ffd34d"/><text x="160" y="94" text-anchor="middle" font-size="16" font-weight="800" fill="#7a5200">$</text><circle cx="38" cy="66" r="11" fill="#ffd34d"/><text x="38" y="71" text-anchor="middle" font-size="12" font-weight="800" fill="#7a5200">$</text></svg><span class="coverInitial">${escHtml(o.name.slice(0, 1).toUpperCase())}</span></span><span class="catChip">${o.boosted ? "🚀 Boosted" : escHtml(o.category || "Offer")}</span>${visitorCountry ? `<span class="flagChip" title="Offers for ${escAttr(visitorCountry.name)}"><span class="flagEmoji" aria-hidden="true">${visitorCountry.flag}</span>${escHtml(visitorCountry.code)}</span>` : ""}<span class="rewardBadge">${offersLocked ? "🔒 Completed" : rewardHtml}</span></span>
<span class="obody"><span class="oname">${escHtml(o.name)}</span><span class="oreq">${escHtml(req)}</span><span class="oview openBtn">${ipCompleted ? "⛔ IP completed — change IP" : offersLocked ? "🔒 Offer limit reached" : "Open Offer →"}</span></span>
</button>`;
    }).join("\n");
    body = `<div class="listHead"><h2>Available offers${visitorCountry ? ` <span class="forCountry">${visitorCountry.flag} for ${escHtml(visitorCountry.name)}</span>` : ""}</h2><span class="headRight"><span class="count">${offers.length} offers</span><span class="viewToggle" role="group" aria-label="View"><button type="button" id="viewGrid" class="vtBtn on" aria-label="Grid view" title="Grid view"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg></button><button type="button" id="viewList" class="vtBtn" aria-label="List view" title="List view"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.3" fill="currentColor" stroke="none"/></svg></button></span></span></div>
<div class="offers" id="offersGrid">${rows}</div>`;
  } else if (offerUrl) {
    body = offersLocked ? `<div class="soon">✅ Offer limit reached for this visitor.</div>` : `<a class="cta" href="${escAttr(offerUrl)}" rel="noopener">View Offers <span aria-hidden="true">→</span></a>`;
  } else if (configured) {
    body = `<div class="soon">No offers available right now for your country/device — please check back soon.</div>`;
  } else {
    body = `<div class="soon">Offers are being set up — please check back soon.</div>`;
  }
  if (gate) {
    body = `<section class="gateCard"><h2>Create account to see offers</h2><p>Create your free promoter account to get your own link and dashboard, set your margin, and earn from completed offers.</p><div class="accountRow gateRow"><button type="button" class="accountBtn" id="signupBtn">Create account</button><button type="button" class="accountBtn ghost" id="loginBtn2">Login</button></div><div class="progressNote">Already have a promoter link? Open that link to see offers — no account needed for visitors.</div></section>`;
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
<title>GiftCash — Earn Rewards</title>
<meta name="description" content="GiftCash — complete simple offers and earn rewards.">
<link rel="stylesheet" href="/assets/gc-v47.css">
<link rel="preload" as="script" href="/assets/gc-v47.js">
</head><body class="${visitorMode ? "visitorTheme" : ""}"><div class="wrap${ownPage ? " ownPage" : ""}">
<nav><div class="logo"><div class="logoMark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div><span class="wordmark">Gift<span>Cash</span></span></div>${ownPage && progress ? `<div class="headerBalance" id="headerBalance" title="Your balance">💰 $${money(progress.balance).toFixed(2)}</div>` : ""}</nav>
${tickerHtml}
<section class="hero">
<h1>${gate ? "Promote offers.<br><span class=\"grad\">Earn your margin.</span>" : ownPage && account ? `Hi, ${escHtml(account.username)} 👋` : "Complete offers.<br><span class=\"grad\">Earn real rewards.</span>"}</h1>${ownPage ? `<p class="lead" style="font-size:14px">Your promoter dashboard — balance, links, history and withdraw, all in one place.</p>` : ""}
${chip}
${gate ? "" : progressCard}
</section>
${body}
${gate || ownPage ? "" : `<section class="warning"><div class="warnHead">⚠️ Warning — read before you start</div>
<ul>
<li><b>No VPN or proxy</b> — turn them off before opening any offer.</li>
<li><b>No bots or automation</b> — complete every step yourself, by hand.</li>
<li><b>One account only</b> — multiple accounts will be detected and rejected.</li>
<li><b>Each offer once</b> — do not complete the same offer multiple times.</li>
</ul>
<p>Breaking these rules can cancel your reward and block your promoter link.</p></section>
<section class="steps"><h2>How it works</h2><div class="stepGrid">
<div class="step"><div class="stepNum">1</div><b>Open an offer</b><span>Pick any offer above.</span></div>
<div class="step"><div class="stepNum">2</div><b>Finish the steps</b><span>Complete the requirement exactly as shown.</span></div>
<div class="step"><div class="stepNum">3</div><b>Get your reward</b><span>Your progress updates here automatically.</span></div>
</div></section>`}
<footer><div>GiftCash by Pobitra Biswas</div><div class="footerSub">by bulletcash.top</div></footer>
</div>
<div class="toast" id="toast" role="status"></div>
<div class="overlay" id="overlay" role="dialog" aria-modal="true" aria-labelledby="popName">
<div class="sheet">
<div class="popCover noImg" id="popCover"><span class="coverFallback" aria-hidden="true"><span class="coverInitial" id="popInitial">G</span></span><div class="popChips"><span id="popCat">Offer</span><span id="popCountry" style="display:none"></span><span id="popRewardChip"></span></div></div>
<div class="sheetTop"><h3 id="popName"></h3><button type="button" class="x" id="popClose" aria-label="Close">×</button></div>
<div class="reqLabel">Requirement</div>
<div class="reqText" id="popReq"></div>
<div class="sheetReward"><span>Your reward</span><b id="popReward"></b></div>
<div class="popCopyRow"><button type="button" class="popCopy" id="popCopy">🔗 Copy Link</button></div>
<button type="button" class="start" id="popStart">Start Offer →</button>
<div class="sheetNote">🛡️ Protected by <b>Bullet Shield</b> — a quick device &amp; country check runs before the offer opens. Complete the steps exactly as described so your reward can be verified.</div>
</div></div>
${visitorMode ? "" : `<div class="overlay" id="authOverlay" role="dialog" aria-modal="true" aria-labelledby="authTitle">
<div class="sheet authSheet">
<div class="sheetTop"><span></span><button type="button" class="x" id="authClose" aria-label="Close">×</button></div>
<div class="authHead"><div class="authMark"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div><h3 id="authTitle">Create your account</h3><div class="authSub" id="authSub">Get your promoter link and start earning.</div></div>
<div class="authTabs"><button type="button" class="authTab on" id="tabSignup">Create account</button><button type="button" class="authTab" id="tabLogin">Login</button></div>
<div class="cashField"><label>Username</label><input id="authUsername" type="text" placeholder="e.g. rahim" autocomplete="username" spellcheck="false"></div>
<div class="cashField"><label>Password</label><div class="pwWrap"><input id="authPassword" type="password" placeholder="Minimum 8 characters" autocomplete="new-password"><button type="button" class="eyeBtn" id="authEye" aria-label="Show password" title="Show password">👁️</button></div></div>
<div class="cashField" id="confirmField"><label>Confirm password</label><div class="pwWrap"><input id="authConfirm" type="password" placeholder="Type the password again" autocomplete="new-password"><button type="button" class="eyeBtn" id="authConfirmEye" aria-label="Show confirm password" title="Show password">👁️</button></div></div>
<label class="termsRow" id="termsRow"><input type="checkbox" id="authTerms"><span>I agree to the <b>Terms &amp; Conditions</b> — no VPN/proxy, no bots, no multiple accounts.</span></label>
<button type="button" class="start" id="authSubmit">Create account →</button>
<div class="cashMsg" id="authMsg"></div>
<div class="authSwitch"><span id="authSwitchText">Already have an account?</span> <button type="button" id="authSwitchBtn">Login</button></div>
</div></div>
`}
<div class="overlay" id="delLinkOverlay" role="dialog" aria-modal="true" aria-labelledby="delLinkTitle">
<div class="sheet">
<div class="sheetTop"><h3 id="delLinkTitle">🗑 Delete link?</h3><button type="button" class="x" id="delLinkClose" aria-label="Close">×</button></div>
<p class="sheetNote">Delete <b id="delLinkName"></b>? This link will stop working for everyone who has it. This cannot be undone.</p>
<div class="cashField"><label>Type DELETE to confirm</label><input id="delLinkInput" type="text" placeholder="DELETE" autocomplete="off" spellcheck="false"></div>
<button type="button" class="delDanger" id="delLinkConfirm" disabled>Delete this link</button>
<div class="cashMsg" id="delLinkMsg"></div>
</div></div>
<div class="overlay" id="qrOverlay" role="dialog" aria-modal="true" aria-labelledby="qrTitle">
<div class="sheet qrSheet">
<div class="sheetTop"><h3 id="qrTitle">⭐ My Link</h3><button type="button" class="x" id="qrClose" aria-label="Close">×</button></div>
<div class="qrSub">📷 Scan with any phone camera to open this link.</div>
<div class="qrFrame"><div class="qrCard" id="qrCard"></div></div>
<div class="qrLink" id="qrLinkText"></div>
<div class="qrActions"><button type="button" class="accountBtn" id="qrCopyBtn">🔗 Copy</button><button type="button" class="qrDlBtn" id="qrDownloadBtn">⬇ PNG</button><button type="button" class="accountBtn ghost" id="qrShareBtn">↗ Share</button></div>
<div class="sheetNote">Print it, stick it in your shop, or send the picture — anyone who scans lands on your link.</div>
</div></div>
<div class="overlay" id="cashOverlay" role="dialog" aria-modal="true" aria-labelledby="cashTitle">
<div class="sheet">
<div class="sheetTop"><h3 id="cashTitle">💸 Cash Out</h3><button type="button" class="x" id="cashClose" aria-label="Close">×</button></div>
<div class="payTabs" role="tablist" aria-label="Withdraw method"><button type="button" class="payTab payTabLtc on" id="cashTabLtc">🔵 Litecoin<small>LTC address</small></button><button type="button" class="payTab payTabBinance" id="cashTabBinance">🟡 Binance Pay<small>UID only</small></button></div>
<div class="sheetReward"><span>Your balance</span><b id="cashBalance">$0.00</b></div>
<div class="sheetReward" id="cashRateRow"><span>Rate</span><b id="cashRate">—</b></div>
<div class="sheetReward"><span>You receive</span><b id="cashReceive">≈ — LTC</b></div>
<div class="cashField" id="cashAmountField" style="display:none"><label>Amount (USD)</label><div class="amountRow"><input id="cashAmount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00"><button type="button" class="maxBtn" id="cashMaxBtn">MAX</button></div></div>
<div class="cashField" id="cashLtcField"><label>Your LTC (Litecoin) address</label><input id="cashAddress" type="text" placeholder="ltc1... or L..." autocomplete="off" spellcheck="false"></div>
<div class="cashField" id="cashBinanceField" style="display:none"><label>Your Binance Pay UID</label><input id="cashBinanceUid" type="text" inputmode="numeric" placeholder="e.g. 123456789" autocomplete="off" spellcheck="false"></div>
<button type="button" class="start" id="cashSubmit">Request Withdraw →</button>
<div class="cashMsg" id="cashMsg"></div>
<div class="sheetNote" id="cashNote">Your <b>full balance</b> will be withdrawn to LTC. The request goes to admin, who checks and pays.</div>
</div></div>
${shieldOverlayHtml(country)}
<script src="/assets/gc-v47.js" defer></script>
</body></html>`;
}

function maskToken(t){if(!t)return "";const a=t.slice(0,4),b=t.slice(-4);return a+"…"+"•".repeat(6)+"…"+b}
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
<title>GiftCash Admin — Promoters & Postback</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#eef4ff;background:#070d1d;min-height:100vh}
.bg{position:fixed;inset:0;background:radial-gradient(720px 420px at 12% -5%,rgba(34,197,94,.32),transparent 60%),radial-gradient(720px 460px at 92% 0%,rgba(59,130,246,.36),transparent 60%),radial-gradient(620px 520px at 50% 115%,rgba(168,85,247,.26),transparent 60%),linear-gradient(180deg,#0a1430,#070d1d 55%)}
.wrap{position:relative;max-width:1180px;margin:0 auto;padding:22px 16px 52px}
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
.tableWrap{overflow-x:auto;margin-top:6px;-webkit-overflow-scrolling:touch}@media(max-width:700px){table{min-width:0}th,td{padding:8px 6px;font-size:12.5px}th:nth-child(6),td:nth-child(6){max-width:110px}}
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
.pwWrap{position:relative}.pwWrap input{padding-right:52px}.eyeBtn{position:absolute;right:5px;top:50%;transform:translateY(-50%);width:40px;height:40px;margin:0;border-radius:10px;background:transparent;color:#9db0d6;font-size:18px;box-shadow:none;display:grid;place-items:center}.eyeBtn:active{transform:translateY(-50%) scale(.94)}
.check{display:flex;gap:9px;align-items:center}
.check input{width:auto;accent-color:#22c55e}
@media(max-width:680px){.stats{grid-template-columns:repeat(2,1fr)}}
@media(min-width:900px){.wrap{padding:28px 28px 60px}.card{padding:25px 28px}}

/* GiftCash Admin — black + gold, distinct from visitor/promoter UI */
:root{--bg:#050505;--card:#111111;--card2:#171717;--line:rgba(212,175,55,.28);--gold:#d4af37;--gold2:#f5d76e;--text:#f5f0dc;--muted:#b8ad8d;--input:#0a0a0a}
html.light{--bg:#faf6ea;--card:#ffffff;--card2:#fffdf4;--line:rgba(146,110,10,.35);--gold:#926e0a;--gold2:#b8860b;--text:#241d08;--muted:#6b5f3d;--input:#fffdf4}
body{background:var(--bg);color:var(--text)}
.bg{background:radial-gradient(720px 420px at 12% -5%,rgba(212,175,55,.20),transparent 60%),radial-gradient(720px 460px at 92% 0%,rgba(212,175,55,.10),transparent 60%),linear-gradient(180deg,var(--bg),var(--bg))}
.logoMark{background:linear-gradient(135deg,var(--gold2),var(--gold));box-shadow:0 12px 30px rgba(212,175,55,.30)}
h1 .wordmark span{color:var(--gold)}
.adminBadge{display:inline-block;margin-left:8px;padding:3px 10px;border-radius:999px;background:var(--gold);color:#171200;font-size:11px;font-weight:950;letter-spacing:1.2px;vertical-align:middle}
.sub{color:var(--muted)}
.stat,.card{background:linear-gradient(180deg,var(--card2),var(--card));border:1px solid var(--line);box-shadow:none}
.stat small{color:var(--muted)}.stat b.g,.stat b.b,.stat b.p{color:var(--gold)}
label{color:var(--muted)}
input{min-height:44px;background:var(--input);border:1px solid var(--line);color:var(--text)}
input:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(212,175,55,.20)}
button{min-height:44px;background:linear-gradient(135deg,var(--gold2),var(--gold));color:#171200;box-shadow:none}
button.secondary{background:transparent;color:var(--text);border:1px solid var(--line)}
.linkbox{background:var(--input);border:1px dashed var(--line)}
.postbackCard{border-color:var(--gold);box-shadow:none}
.postbackCard .linkbox{border:1px solid var(--line);color:var(--text)}
.sectionNum{background:linear-gradient(135deg,var(--gold2),var(--gold));color:#171200}
.badge{background:rgba(212,175,55,.18);color:var(--text)}
/* gc-v50: badge variants carry their own text color — readable in light + dark */
.badge.set{background:#14532d;color:#bbf7d0}.badge.unset{background:#243356;color:#dbeafe}.badge.warnb{background:#713f12;color:#fde68a}.badge.badb{background:#7f1d1d;color:#fecaca}.badge.blueb{background:#2563eb;color:#dbeafe}
html.light .ok{color:#15803d}html.light .err{color:#b91c1c}html.light .steps{color:var(--text)}html.light .eyeBtn{color:var(--muted)}
code{background:var(--input)}
td,th{border-bottom:1px solid var(--line)}th{color:var(--muted)}
.ok{color:#4ade80}.check input{accent-color:var(--gold)}
.adminNav{position:sticky;top:0;z-index:50;display:flex;gap:8px;overflow-x:auto;padding:12px 2px;margin:14px -2px 2px;background:var(--bg);scrollbar-width:none}
.adminNav::-webkit-scrollbar{display:none}
.adminNav a{flex:0 0 auto;min-height:38px;display:flex;align-items:center;padding:8px 15px;border-radius:999px;border:1px solid var(--line);color:var(--text);text-decoration:none;font-size:13.5px;font-weight:800;background:var(--card)}
.adminNav a:active{background:var(--gold);color:#171200}
.themeBtn{margin-left:auto;flex:0 0 auto;width:44px;height:44px;padding:0;border-radius:12px;font-size:19px}
header{align-items:center}
select{min-height:44px;background:var(--input);border:1px solid var(--line);color:var(--text);border-radius:11px;padding:10px 12px;font-size:14px;width:100%}
.leadFilters{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin:12px 0}
@media(min-width:900px){.leadFilters{grid-template-columns:repeat(5,1fr)}}
.leadRow{border:1px solid var(--line);border-radius:13px;padding:11px 13px;margin:8px 0;background:var(--card2);cursor:pointer}
.leadRow:active{transform:scale(.995)}
.leadTop{display:flex;justify-content:space-between;gap:10px;align-items:center}
.leadTop b{font-size:14.5px;word-break:break-word}
.leadMeta{color:var(--muted);font-size:12.5px;margin-top:4px;line-height:1.55}
.leadDetail{display:none;margin-top:10px;border-top:1px dashed var(--line);padding-top:10px;font-size:13px;line-height:1.8}
.leadRow.open .leadDetail{display:block}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:800;white-space:nowrap}
.pill.ok{background:#14532d;color:#bbf7d0}.pill.bad{background:#7f1d1d;color:#fecaca}.pill.warn{background:#713f12;color:#fde68a}
.wrap{max-width:1320px}.adminShell{display:flex;gap:18px;align-items:flex-start}.adminMain{flex:1;min-width:0}
.adminNav{flex-direction:column;overflow:visible;position:sticky;top:14px;width:212px;flex:0 0 212px;padding:10px;border:1px solid var(--line);border-radius:18px;background:var(--card)}
.adminNav button{display:flex;align-items:center;gap:10px;width:100%;margin:0;padding:11px 13px;border-radius:12px;background:transparent;color:var(--text);font-size:14px;text-align:left;box-shadow:none}
.adminNav button.on{background:linear-gradient(135deg,var(--gold2),var(--gold));color:#171200}
.adminPage{display:none}.adminPage.on{display:block}.pageTitle{font-size:21px;margin:6px 2px 2px}.pageSub{color:var(--muted);font-size:13.5px;margin:0 2px 8px}
.onlineRow{display:flex;justify-content:space-between;gap:10px;padding:10px 4px;border-bottom:1px solid var(--line);font-size:14px}.onlineRow small{color:var(--muted);display:block;margin-top:2px}
@media(max-width:899px){.adminShell{display:block}.adminNav{position:fixed;left:0;right:0;bottom:0;top:auto;z-index:60;width:auto;flex-direction:row;overflow-x:auto;border-radius:0;border-left:0;border-right:0;border-bottom:0;padding:7px 8px calc(7px + env(safe-area-inset-bottom))}.adminNav button{flex:0 0 auto;width:auto;flex-direction:column;gap:2px;padding:7px 11px;font-size:17px}.adminNav button span{font-size:10px;font-weight:800}.wrap{padding-bottom:96px}}
.adminTicker{display:flex;align-items:center;gap:10px;margin:0 0 16px;background:linear-gradient(90deg,rgba(34,197,94,.14),rgba(13,24,48,.9) 35%);border:1px solid rgba(74,222,128,.35);border-radius:14px;padding:9px 14px;overflow:hidden;font-size:13.5px}.adminTicker .liveDot{flex:0 0 auto;width:9px;height:9px;border-radius:50%;background:#4ade80;box-shadow:0 0 10px #4ade80}.adminTickView{overflow:hidden;flex:1}.adminTickCard{background:linear-gradient(135deg,rgba(255,255,255,.09),rgba(255,255,255,.03));border:1px solid rgba(148,184,255,.35);border-radius:12px;padding:7px 12px;font-weight:800;color:#e8f0ff}.adminTickTrack{display:inline-flex;gap:12px;align-items:center;white-space:nowrap;animation:adminTick 30s linear infinite}@keyframes adminTick{from{transform:translateX(0)}to{transform:translateX(-50%)}}@media(prefers-reduced-motion:reduce){.adminTickTrack{animation:none}}
@media(max-width:680px){.wrap{padding:16px 12px 96px}.card{padding:17px 15px}.stat{padding:13px}.stat b{font-size:21px}h1{font-size:22px}}
/* gc-v43 Admin reorientation: compact side menu everywhere, drawer on phone */
.adminNav{width:188px;flex-basis:188px;padding:8px;gap:2px}
.adminNav button{min-height:38px;padding:8px 11px;font-size:13.5px;border-radius:10px}
#menuBtn{display:none;width:42px;height:42px;padding:0;font-size:19px;border-radius:12px;flex:0 0 auto}
#navScrim{display:none}
@media(max-width:899px){
 .wrap{padding-bottom:28px}
 #menuBtn{display:grid;place-items:center}
 .adminNav{position:fixed;left:0;top:0;bottom:0;z-index:80;width:232px;flex-direction:column;overflow-y:auto;border-radius:0 18px 18px 0;border-left:0;padding:14px 10px;transform:translateX(-105%);transition:transform .22s ease;box-shadow:24px 0 60px rgba(0,0,0,.45)}
 .adminNav.open{transform:none}
 .adminNav button{flex:0 0 auto;width:100%;flex-direction:row;gap:10px;padding:10px 12px;font-size:14px;min-height:42px}
 .adminNav button span{font-size:13.5px;font-weight:800}
 #navScrim{display:block;position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .22s}
 #navScrim.on{opacity:1;pointer-events:auto}
 header .sub{display:none}
 h1{font-size:20px}
}
</style></head><body><div class="bg"></div><div class="wrap">
<header>
<button type="button" id="menuBtn" class="secondary" aria-label="Open menu">☰</button>
<div class="logoMark"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M5 12v9h14v-9"/><path d="M12 8s-4.5.2-4.5-2.2C7.5 3.6 10 3 11 4c.8.8 1 4 1 4zm0 0s4.5.2 4.5-2.2C16.5 3.6 14 3 13 4c-.8.8-1 4-1 4z"/></svg></div>
<div><h1><span class="wordmark">Gift<span>Cash</span></span> Admin<span class="adminBadge">ADMIN</span></h1>
<div class="sub">Promoter model — create promoter links, set their cut %, offers show on their page, every lead lands in Telegram.</div></div>
<button type="button" class="themeBtn secondary" id="themeBtn" aria-label="Light / dark mode" title="Light / dark mode">☀️</button>
</header>
<section class="adminTicker" id="liveTicker" aria-label="Live leads"><span class="liveDot"></span><div class="adminTickView"><div class="adminTickTrack" id="adminTickTrack"><span>Live completions will appear here</span></div></div></section>
<div id="navScrim"></div>
<div class="adminShell"><nav class="adminNav" id="adminNav" aria-label="Admin sections">
<button type="button" data-nav="dashboard" class="on">🏠<span>Dashboard</span></button>
<button type="button" data-nav="promoters">👥<span>Promoters</span></button>
<button type="button" data-nav="visitors">👀<span>Visitors</span></button>
<button type="button" data-nav="leads">🎯<span>Leads</span></button>
<button type="button" data-nav="payments">💸<span>Payments</span></button>
<button type="button" data-nav="cut">✂️<span>Cut / Ratio</span></button>
<button type="button" data-nav="telegram">✈️<span>Telegram Bot</span></button>
<button type="button" data-nav="shield">🛡️<span>Shield</span></button>
<button type="button" data-nav="offers">🎁<span>Offers</span></button>
<button type="button" data-nav="postback">🔗<span>Postback</span></button>
</nav><div class="adminMain">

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
  <label>Password</label><div class="pwWrap"><input id="loginPw" type="password" autocomplete="current-password"><button type="button" class="eyeBtn" id="loginEye" aria-label="Show password" title="Show password">👁️</button></div>
  <button id="loginBtn">Log in</button>
  <div class="msg" id="loginMsg"></div>
</div>

<div class="hidden" id="dash">
  <div class="stats" id="sec-overview">
    <div class="stat"><small>Promoters</small><b class="g" id="statPromoters">0</b></div>
    <div class="stat"><small>Total leads</small><b class="b" id="statLeads">0</b></div>
    <div class="stat"><small>Total payout</small><b class="p" id="statPayout">$0.00</b></div>
    <div class="stat"><small>Pending cashouts</small><b class="g" id="statCashouts">0</b></div>
  </div>

  <div class="card postbackCard" id="sec-postback">
    <div class="cardHead"><div class="ic" style="background:rgba(74,222,128,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></div><h2>Postback URL — paste this in your network</h2></div>
    <div class="linkbox" id="postbackLink">…</div>
    <div class="row">
      <button id="copyBtn">Copy link</button>
      <button id="regenBtn" class="secondary">Generate new secret</button>
      <button id="testPbBtn" class="secondary">⚡ Test postback</button>
    </div>
    <div class="msg" id="copyMsg"></div>
    <div class="sub" id="secretStatus" style="margin-top:8px"></div>
    <div id="secretGuard" class="hidden" style="margin-top:10px;border:1px solid rgba(248,113,113,.55);border-radius:12px;padding:12px">
      <b id="secretGuardTitle">⚠️ Secret change</b>
      <div class="sub" id="secretGuardText" style="margin:6px 0"></div>
      <label id="secretGuardLabel">Type CHANGE to confirm</label>
      <input id="secretGuardInput" autocomplete="off" placeholder="CHANGE">
      <div class="row" style="margin-top:8px">
        <button id="secretGuardConfirm" disabled>Confirm</button>
        <button id="secretGuardCancel" class="secondary">Cancel</button>
      </div>
    </div>
    <h3 style="margin:16px 0 8px">Recent postback attempts</h3>
    <div id="postbackAttempts"><span class="sub">No postback attempts yet. Every hit — credited, duplicate, capped, test, wrong secret — will show here.</span></div>
    <ol class="steps">
      <li>Go to your network dashboard → Postback settings</li>
      <li>Paste the full link above and Save</li>
      <li>Promoter name arrives as <code>s1</code> and shows in the Telegram notification</li>
    </ol>
  </div>

  <div class="sectionHead" id="sec-offers"><div class="sectionNum">1</div><div><h2>API &amp; Offers</h2><div class="sub">Offer source and what visitors see on the landing page.</div></div></div>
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
    <div class="sub">Legacy goal label. Visitor rules below control the real progress bar.</div>
    <label>Visitor minimum withdraw (coins) <span class="badge" id="minCoinsBadge">500</span></label>
    <input id="visitorMinCoins" type="number" min="0" max="1000000" step="1" placeholder="500" autocomplete="off">
    <div class="sub">1000 coins = $1. Visitor cash out opens at this many coins. Shown clearly on the visitor page.</div>
    <label>Max offers per visitor <span class="badge" id="maxOffersBadge">2</span></label>
    <input id="visitorMaxOffers" type="number" min="1" max="10" step="1" placeholder="2" autocomplete="off">
    <div class="sub">One visitor / one IP can get credit for at most this many offers. Extra completions are stored uncredited.</div>
    <label>LTC margin % <span class="badge" id="ltcMarginBadge">3%</span></label>
    <input id="ltcMargin" type="number" min="0" max="20" step="any" placeholder="3" autocomplete="off">
    <div class="sub">Added to the LTC Rate shown to visitors, so the sending cost is covered. Visitors only see the label “Rate”.</div>
    <label class="check"><input type="checkbox" id="shieldTzBlock" checked> Shield: timezone mismatch = block</label>
    <div class="sub">ON (default): IP country and device timezone must match or the offer will not open. Real travelers may be blocked — turn off if that hurts.</div>
    <label>Shield warn score <span class="badge" id="shieldWarnBadge">25</span></label>
    <input id="shieldWarnScore" type="number" min="1" max="100" step="1" placeholder="25" autocomplete="off">
    <label>Shield block score <span class="badge" id="shieldBlockBadge">50</span></label>
    <input id="shieldBlockScore" type="number" min="1" max="200" step="1" placeholder="50" autocomplete="off">
    <div class="sub">Risk score 0–100: VPN/proxy +50, datacenter +40, timezone mismatch +30, emulator/headless = block, same device many identities +50, residential ISP −20.</div>
    <div class="row">
      <button id="saveBtn">Save all settings</button>
      <button id="testBtn" class="secondary">Send test message</button>
    </div>
    <div class="msg" id="saveMsg"></div>
  </div>

  <div class="card" id="exploreCard">
    <div class="cardHead"><div class="ic" style="background:rgba(56,189,248,.16)"><span style="font-size:19px">🌍</span></div><h2>Explore offers by country</h2></div>
    <div class="sub">View-only catalog — see which country pays more. Offers cannot be opened here. 🚀 Boost an offer and it shows first on the visitor page.</div>
    <label>Country</label>
    <div class="row"><input id="adminExploreSearch" type="search" placeholder="🇺🇸 United States (US) — tap to search…" autocomplete="off" style="flex:1">
    <select id="adminExploreDevice"><option value="android">Android</option><option value="ios">iPhone</option><option value="desktop">Desktop</option></select>
    <button id="adminExploreBtn" type="button">View offers</button></div>
    <div id="adminExploreList" class="hidden" style="max-height:240px;overflow:auto;margin-top:8px"></div>
    <div class="row" style="margin-top:8px"><input id="adminExploreQ" type="search" placeholder="Search offers…" style="flex:1">
    <select id="adminExploreType"><option value="">All types</option></select>
    <select id="adminExploreSort"><option value="payout_desc">Payout high → low</option><option value="payout_asc">Payout low → high</option><option value="name">Name A–Z</option></select></div>
    <div class="sub" id="adminExploreNote" style="margin-top:8px"></div>
    <div id="adminBoostedBox" style="margin-top:10px"></div>
    <div id="adminExploreResults" style="margin-top:10px;display:grid;gap:8px"></div>
    <button id="adminExploreMore" type="button" class="secondary hidden" style="width:100%;margin-top:10px">Load more offers</button>
  </div>

  <div class="sectionHead" id="sec-promoters"><div class="sectionNum">2</div><div><h2>Cut Ratio &amp; Promoter Links</h2><div class="sub">Create promoter links, set each cut %, leads arrive in Telegram.</div></div></div>
  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(34,197,94,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg></div><h2>Promoters &amp; their links</h2></div>
    <div class="sub">Everyone uses the <b>global Promoter %</b> from Cut / Ratio (default <b>30%</b> — Admin keeps 70%). Only fill the override if this one promoter should get a different %. Example: global 30 → a $10.00 offer shows $3.00 on My Link.</div>
    <label>Promoter username / code</label>
    <input id="newUsername" placeholder="rahim" autocomplete="off">
    <label>Promoter gets % — override only (blank = global)</label>
    <input id="newUserCut" type="number" min="1" max="100" step="any" placeholder="blank = global 30%" autocomplete="off">
    <div class="row"><button id="addUserBtn">Add / update promoter</button></div>
    <div class="msg" id="userMsg"></div>
    <div id="users" class="tableWrap"><span class="sub">No promoters yet.</span></div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(56,189,248,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/></svg></div><h2 id="sec-telegram">Cut ratio &amp; Telegram</h2></div>
    <div class="sub">Get a bot token from BotFather, make the bot an admin of your channel/group, or enter your own chat ID. Secrets are never shown again after saving.</div>
    <label>Bot token <span class="badge" id="tokenBadge">not set</span></label>
    <input id="botToken" type="password" placeholder="123456:ABC... (leave empty to keep the saved token)" autocomplete="off">
    <label>Chat ID (your bot chat / group) <span class="badge" id="chatBadge">not set</span></label>
    <input id="chatId" placeholder="123456789 or -1001234567890" autocomplete="off">
    <label class="check"><input type="checkbox" id="sendChat" checked> Send leads to chat</label>
    <label>Private admin channel ID (full details) <span class="badge" id="channelBadge">not set</span></label>
    <input id="channelId" placeholder="-1001234567890 or @channelname" autocomplete="off">
    <label class="check"><input type="checkbox" id="sendChannel" checked> Send full details to private admin channel</label>
    <label>Public channel ID (public leads only) <span class="badge" id="publicChannelBadge">not set</span></label>
    <input id="publicChannelId" placeholder="-1001234567890 or @channelname" autocomplete="off">
    <label class="check"><input type="checkbox" id="sendPublicChannel" checked> Send public leads to public channel</label>
    <div class="sub">Add the bot as admin of both channels first, then enter each channel ID or @username. Your <b>existing channel ID is now the private admin channel</b> — it gets full detail (split, IP, device, lead ID), new-promoter joins and cashouts, same as your bot. Keep only admins/moderators in it. The <b>public channel</b> is for users: public lead format only (username, offer, country, reward, time — no %, no split, no IP), and admin-direct leads never appear there.</div>
    <label style="font-size:17px;font-weight:800">✂️ Promoter gets % <span class="badge" id="cutBadge">30%</span></label>
    <div style="display:flex;align-items:center;gap:12px;margin:6px 0">
      <input id="cutPercent" type="number" min="1" max="100" step="any" value="30" autocomplete="off" style="font-size:34px;font-weight:900;text-align:center;width:150px;padding:12px;border-radius:16px">
      <div style="font-size:34px;font-weight:900">%</div>
      <div class="sub" id="cutExample" style="font-size:15px;line-height:1.5">Promoter gets <b>30%</b> · Admin keeps <b>70%</b><br>$10.00 offer → My Link shows <b>$3.00</b></div>
    </div>
    <input id="cutRange" type="range" min="1" max="100" step="1" value="30" style="width:100%;height:34px">
    <div class="sub">One setting for <b>everyone</b> — no need to set each promoter separately. Default 30% (Admin keeps 70%). A different % for one person: set it in the Promoters list (override).</div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(74,222,128,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg></div><h2 id="sec-withdrawals">Withdraw requests — Cash Out (LTC / Binance Pay)</h2></div>
    <div class="sub">Promoters can withdraw any amount up to their balance (MAX = full balance, no minimum). Visitors withdraw their full balance once they reach the minimum coins. Check the request, send LTC to their address or pay their Binance Pay UID, then tap <b>Mark paid</b>. <b>Reject</b> returns the amount to their balance.</div>
    <div class="msg" id="wdMsg"></div>
    <div id="withdrawals" class="tableWrap"><span class="sub">No withdraw requests yet.</span></div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(56,189,248,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-6 4 3 5-8"/></svg></div><h2 id="sec-leads">Leads — full detail</h2></div>
    <div class="sub">Every lead: promoter, which link, offer, country, time, coins. Tap a row for the full detail + click → lead timeline.</div>
    <div class="leadFilters">
      <select id="fPromoter"><option value="">All promoters</option></select>
      <select id="fLink"><option value="">All links</option></select>
      <select id="fCountry"><option value="">All countries</option></select>
      <select id="fStatus"><option value="">Credited + capped</option><option value="credited">Credited only</option><option value="capped">Capped / uncredited</option></select>
      <input id="fDate" type="date" aria-label="Date">
    </div>
    <div class="sub" id="leadCount"></div>
    <div id="leads"><span class="sub">No leads yet.</span></div>
  </div>

  <div class="card">
    <div class="cardHead"><div class="ic" style="background:rgba(212,175,55,.16)"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#d4af37" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg></div><h2 id="sec-shield">Shield log</h2></div>
    <div class="sub">Latest Shield checks: risk score, verdict, reasons. Blocked visitors never reach the offer.</div>
    <div id="shieldLog"><span class="sub">No Shield checks yet.</span></div>
    <div class="row"><button id="logoutBtn" class="secondary">Logout</button></div>
  </div>
</div>
</div></div>
<script>
const $=id=>document.getElementById(id);
async function api(path,opts={}){const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),8000);try{const r=await fetch(path,{headers:{'content-type':'application/json'},signal:ctl.signal,...opts});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('HTTP '+r.status));return d}catch(e){throw new Error(e&&e.name==='AbortError'?'Connection timed out — check your internet and tap Try again.':(e.message||'Connection failed — tap Try again.'))}finally{clearTimeout(timer)}}
function show(id){['loadingCard','setupCard','loginCard','dash'].forEach(x=>$(x).classList.toggle('hidden',x!==id))}
function updateCutExample(){const v=Math.min(100,Math.max(1,Number($('cutPercent').value)||30));
  const ex=$('cutExample');if(ex)ex.innerHTML='Promoter gets <b>'+v+'%</b> · Admin keeps <b>'+(100-v)+'%</b><br>$1.00 offer → My Link shows <b>$'+(v/100).toFixed(2)+'</b>';
  const b=$('cutBadge');if(b)b.textContent='Promoter '+v+'% · Admin '+(100-v)+'%';}
document.addEventListener('input',e=>{
  if(e.target.id==='cutPercent'){const r=$('cutRange');if(r)r.value=e.target.value;updateCutExample();}
  if(e.target.id==='cutRange'){$('cutPercent').value=e.target.value;updateCutExample();}
});
async function load(){
  // One round trip: /api/state carries setup/authed, no session pre-check.
  let s;
  try{s=await api('/api/state')}catch(e){
    $('loadingTitle').textContent='Could not load admin';
    $('loadingMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>';
    $('retryBtn').classList.remove('hidden');show('loadingCard');return;
  }
  if(s.setup_done===false){show('setupCard');return}
  if(!s.authed){show('loginCard');return}
  show('dash');
  $('statPromoters').textContent=(s.users||[]).length;
  $('statLeads').textContent=s.total_leads||0;
  $('statPayout').textContent='$'+Number(s.total_payout||0).toFixed(2);
  $('statCashouts').textContent=s.pending_withdrawals||0;
  renderPresence(s.presence||[]);
  renderClickStats(s.click_stats||{});
  $('tokenBadge').textContent=s.bot_token_set?('Bot token saved ✓ '+s.bot_token_masked):'not set';
  $('tokenBadge').className='badge '+(s.bot_token_set?'set':'unset');
  $('chatBadge').textContent=s.chat_id?('Chat ID saved ✓ '+s.chat_id):'not set';
  $('chatBadge').className='badge '+(s.chat_id?'set':'unset');
  $('chatId').value=s.chat_id||'';
  $('channelBadge').textContent=s.channel_id?('Private channel ID saved ✓ '+s.channel_id):'not set';
  $('channelBadge').className='badge '+(s.channel_id?'set':'unset');
  $('channelId').value=s.channel_id||'';
  $('publicChannelBadge').textContent=s.public_channel_id?('Public channel ID saved ✓ '+s.public_channel_id):'not set';
  $('publicChannelBadge').className='badge '+(s.public_channel_id?'set':'unset');
  $('publicChannelId').value=s.public_channel_id||'';
  $('sendChat').checked=s.send_to_chat!==false;
  $('sendChannel').checked=s.send_to_channel!==false;
  $('sendPublicChannel').checked=s.send_to_public_channel!==false;
  $('cutPercent').value=s.cut_percent||30;
  if($('cutRange'))$('cutRange').value=s.cut_percent||30;
  $('cutBadge').textContent='Promoter '+(s.cut_percent||30)+'% · Admin '+(100-(s.cut_percent||30))+'%';
  $('cutBadge').className='badge set';
  updateCutExample();
  $('postbackLink').textContent=s.postback_url;
  renderSecretStatus(s);
  if(s.postback_attempts&&s.postback_attempts.length){
    const pbIcon={credited:'✅ Credited',unknown:'🎉 Lead (Admin/other)',duplicate:'♻️ Duplicate',capped:'🚫 Capped',suspicious:'⚠️ Suspicious',test_ignored:'🧪 Test ignored',forbidden_secret:'🔒 Wrong secret (403)',missing_lead_id:'❌ Missing lead_id (400)',rate_limited:'⏳ Rate limited (429)'};
    $('postbackAttempts').innerHTML=s.postback_attempts.map(r=>'<div class="leadRow"><div class="leadTop"><b>'+esc(pbIcon[r.result]||r.result)+'</b><span class="pill '+(r.result==='credited'||r.result==='unknown'?'ok':r.http_status>=400?'bad':'warn')+'">'+esc(r.http_status)+'</span></div><div class="leadMeta">'+esc(new Date(r.created_at).toLocaleString())+(r.offer_name?' · '+esc(r.offer_name):'')+(r.payout?' · $'+esc(r.payout):'')+(r.s1?' · s1 '+esc(r.s1):' · no s1')+(r.lead_id?' · lead '+esc(r.lead_id):'')+(r.ip?' · IP '+esc(r.ip):'')+(r.detail?'<br>'+esc(r.detail):'')+'</div></div>').join('');
  }
  $('offerLink').value=s.offer_link||'';
  $('offerBadge').textContent=s.offer_link?'Offer link saved ✓':'not set';
  $('offerBadge').className='badge '+(s.offer_link?'set':'unset');
  $('adblueUserId').value=s.adblue_user_id||'';
  $('adblueIdBadge').textContent=s.adblue_user_id?('User ID saved ✓ '+s.adblue_user_id):'not set';
  $('adblueIdBadge').className='badge '+(s.adblue_user_id?'set':'unset');
  $('adblueKeyBadge').textContent=s.adblue_key_set?('Offers key saved ✓ '+s.adblue_key_masked):'not set';
  $('adblueKeyBadge').className='badge '+(s.adblue_key_set?'set':'unset');
  $('progressGoal').value=s.progress_goal||1;
  $('visitorMinCoins').value=s.visitor_min_coins??500;
  $('minCoinsBadge').textContent='Saved ✓ '+(s.visitor_min_coins??500)+' coins';
  $('visitorMaxOffers').value=s.visitor_max_offers??2;
  $('maxOffersBadge').textContent='Saved ✓ max '+(s.visitor_max_offers??2);
  $('ltcMargin').value=s.ltc_margin_percent??3;
  $('ltcMarginBadge').textContent='Saved ✓ '+(s.ltc_margin_percent??3)+'%';
  $('shieldTzBlock').checked=s.shield_tz_block!==false;
  $('shieldWarnScore').value=s.shield_warn_score??25;
  $('shieldWarnBadge').textContent='Saved ✓ warn '+(s.shield_warn_score??25);
  $('shieldBlockScore').value=s.shield_block_score??50;
  $('shieldBlockBadge').textContent='Saved ✓ block '+(s.shield_block_score??50);
  $('goalBadge').textContent='Goal saved ✓ '+(s.progress_goal||1);
  $('goalBadge').className='badge set';
  if(s.users&&s.users.length){
    $('users').innerHTML='<table><tr><th>Promoter</th><th>Promoter gets %</th><th>Leads</th><th>Earned (My Link / Promote)</th><th>Balance</th><th>Promoter link</th><th></th></tr>'+
      s.users.map(u=>{const link=u.promo_link||'https://giftcash.fun/?s1='+encodeURIComponent(u.username);const earned=u.earned!==undefined?u.earned:(u.total_payout*u.cut_percent/100);return '<tr><td>'+esc(u.username)+(u.has_account?'<br><span class="badge set">account ✓</span>':'<br><span class="sub">no account yet</span>')+(u.joined_at?'<br><span class="sub">🕒 Joined '+esc(new Date(u.joined_at).toLocaleString())+'</span>':'')+'</td><td><div style="display:flex;gap:6px;align-items:center"><input type="number" min="1" max="100" step="any" value="'+esc(u.cut_percent)+'" data-cut-input="'+esc(u.username)+'" style="width:76px;padding:8px;text-align:center;font-weight:800"><span>%</span></div><span class="badge '+(u.is_override?'warnb':'unset')+'">'+(u.is_override?'override':'global')+'</span><br><button class="secondary" style="margin:6px 4px 0 0;padding:6px 10px" data-save-cut="'+esc(u.username)+'">Save</button>'+(u.is_override?'<button class="secondary" style="margin:6px 0 0;padding:6px 10px" data-reset-cut="'+esc(u.username)+'">Reset</button>':'')+'</td><td>'+esc(u.leads||0)+'</td><td>$'+Number(earned||0).toFixed(2)+'<br><span class="sub">⭐ My Link $'+Number(u.own_earned||0).toFixed(2)+' ('+esc(u.own_leads||0)+')<br>🔗 Promote $'+Number(u.promote_earned||0).toFixed(2)+' ('+esc(u.promote_leads||0)+')</span></td><td><b class="ok">$'+Number(u.balance||0).toFixed(2)+'</b>'+(u.pending?'<br><span class="sub">⏳ $'+Number(u.pending).toFixed(2)+' pending</span>':'')+'</td><td><code style="word-break:break-all">'+esc(link)+'</code><br><button class="secondary" style="margin:6px 0 0;padding:6px 10px" data-copy-user="'+esc(u.username)+'" data-copy-link="'+esc(link)+'">Copy link</button></td><td><button class="secondary" style="margin:0;padding:6px 10px" data-del-user="'+esc(u.username)+'">Delete</button></td></tr>'}).join('')+'</table>';
  } else $('users').innerHTML='<span class="sub">No promoters yet — add your first promoter above.</span>';
  if(s.withdrawals&&s.withdrawals.length){
    $('withdrawals').innerHTML='<table><tr><th>Promoter</th><th>Amount</th><th>Destination</th><th>Status</th><th>Action</th></tr>'+
      s.withdrawals.map(w=>{const bin=w.method==='binance';const dest=bin?(w.binance_uid||''):w.ltc_address;return '<tr><td>'+esc(w.username)+'<br><span class="badge '+(bin?'':'blueb')+'"'+(bin?' style="background:#f0b90b;color:#1a1200"':'')+'>'+(bin?'🟡 Binance Pay':'🔵 LTC')+'</span><br><span class="sub">'+esc(new Date(w.created_at).toLocaleString())+'</span></td><td><b>$'+Number(w.amount||0).toFixed(2)+'</b>'+(w.coins?'<br><span class="sub">'+esc(w.coins)+' coins</span>':'')+(bin?'<br><b>Send $'+Number(w.amount||0).toFixed(2)+' via Binance Pay</b>':(w.ltc_amount?'<br><b>Send '+Number(w.ltc_amount).toFixed(8)+' LTC</b><br><span class="sub">Rate $'+Number(w.ltc_rate||0).toFixed(2)+' / LTC</span>':''))+'</td><td>'+(bin?'<span class="sub">Binance Pay UID</span><br>':'')+'<code style="word-break:break-all">'+esc(dest)+'</code><br><button class="secondary" style="margin:6px 0 0;padding:6px 10px" data-copy-ltc="'+esc(dest)+'">'+(bin?'Copy UID':'Copy address')+'</button></td><td><span class="badge '+(w.status==='pending'?'warnb':w.status==='paid'?'set':'badb')+'">'+esc(w.status)+'</span></td><td>'+(w.status==='pending'?'<button style="margin:0;padding:7px 12px" data-wd-paid="'+esc(w.id)+'">Mark paid</button><br><button class="secondary" style="margin:6px 0 0;padding:7px 12px" data-wd-reject="'+esc(w.id)+'">Reject</button>':'<span class="sub">'+(w.decided_at?esc(new Date(w.decided_at).toLocaleString()):'')+'</span>')+'</td></tr>';}).join('')+'</table>';
  } else $('withdrawals').innerHTML='<span class="sub">No withdraw requests yet.</span>';
  window.__leads=s.leads||[];
  const uniq=(arr)=>[...new Set(arr.filter(Boolean))].sort();
  const fillSel=(id,vals,label)=>{const el=$(id);const cur=el.value;el.innerHTML='<option value="">'+label+'</option>'+vals.map(v=>'<option value="'+esc(v)+'">'+esc(v)+'</option>').join('');el.value=cur;};
  fillSel('fPromoter',uniq(window.__leads.map(l=>l.promoter)),'All promoters');
  fillSel('fLink',uniq(window.__leads.map(l=>l.source)),'All links');
  fillSel('fCountry',uniq(window.__leads.map(l=>l.country_code)),'All countries');
  renderLeads();
  if(s.shield_log&&s.shield_log.length){
    $('shieldLog').innerHTML=s.shield_log.map(r=>'<div class="leadRow"><div class="leadTop"><b>'+esc(r.verdict==='block'?'⛔ Blocked':r.verdict==='warn'?'⚠️ Warned':'✅ Passed')+' · score '+(r.score===null?'-':esc(r.score))+'/100</b><span class="pill '+(r.verdict==='block'?'bad':r.verdict==='warn'?'warn':'ok')+'">'+esc(r.verdict)+'</span></div><div class="leadMeta">'+esc(new Date(r.created_at).toLocaleString())+' · IP ref '+esc(r.ip_ref||'-')+(r.reasons?'<br>'+esc(r.reasons):'')+'</div></div>').join('');
  }
}
function renderLeads(){
  const fp=$('fPromoter').value,fl=$('fLink').value,fc=$('fCountry').value,fs=$('fStatus').value,fd=$('fDate').value;
  const rows=(window.__leads||[]).filter(l=>(!fp||l.promoter===fp)&&(!fl||l.source===fl)&&(!fc||l.country_code===fc)&&
    (!fs||(fs==='credited'?l.credited:!l.credited))&&(!fd||new Date(l.created_at).toISOString().slice(0,10)===fd));
  $('leadCount').textContent=rows.length+' lead'+(rows.length===1?'':'s')+' shown';
  if(!rows.length){$('leads').innerHTML='<span class="sub">No leads match.</span>';return}
  $('leads').innerHTML=rows.map(l=>{
    const when=new Date(l.created_at).toLocaleString();
    const clickLine=l.click_at?('🖱️ Click '+esc(new Date(l.click_at).toLocaleString())+' → 🎉 Lead '+esc(when)+(l.minutes_click_to_lead!==null?' ('+esc(l.minutes_click_to_lead)+' min)':'')):'🖱️ Click time not recorded → 🎉 Lead '+esc(when);
    return '<div class="leadRow" data-lead-row><div class="leadTop"><b>'+esc(l.offer_name||l.offer_id||'Offer')+'</b><span class="pill '+(l.credited?'ok':'bad')+'">'+(l.credited?'credited':'capped')+'</span></div>'+
    '<div class="leadMeta">👤 '+esc(l.promoter)+' · 🔗 '+esc(l.source)+' · 🌍 '+esc(l.country_code||'-')+'<br>💰 $'+esc(l.payout||'0')+' · pool $'+Number(l.global_pool||0).toFixed(2)+(Number(l.bonus_amount)>0?' · 🎁 bonus +$'+Number(l.bonus_amount).toFixed(2)+' (+'+esc(l.bonus_percent)+'%)':'')+' · visitor '+esc(l.visitor_coins||0)+' coins · promoter total $'+Number(l.promoter_share||0).toFixed(2)+' · Admin $'+Number(l.admin_share||0).toFixed(2)+'<br>🌐 IP: '+esc(l.ip||'not sent by network')+'<br>🕒 '+esc(when)+'</div>'+
    '<div class="leadDetail">'+clickLine+'<br>🧾 Lead ID: '+esc(l.lead_id)+(l.offer_id?'<br>🎯 Offer ID: '+esc(l.offer_id):'')+(l.click_id?'<br>🖱️ Click ID: '+esc(l.click_id):'')+
    '<br>👤 Promoter: '+esc(l.promoter)+'<br>🔗 Source: '+esc(l.source)+(l.margin_percent!==null&&l.margin_percent!==undefined?' · margin '+esc(l.margin_percent)+'%':'')+
    '<br>💰 Gross $'+esc(l.payout||'0')+' → promoter $'+Number(l.promoter_share||0).toFixed(2)+' · visitor $'+Number(l.visitor_share||0).toFixed(2)+' ('+esc(l.visitor_coins||0)+' coins)'+
    '<br>🌍 Country: '+esc(l.country_code||'-')+' · 🌐 IP: '+esc(l.ip||'not sent by network')+
    '<br>📨 Telegram: '+esc(l.telegram_status||'-')+(l.status?'<br>🏷️ Network status: '+esc(l.status):'')+'</div></div>';
  }).join('');
}
['fPromoter','fLink','fCountry','fStatus','fDate'].forEach(id=>{$(id).addEventListener('change',renderLeads);});
$('leads').addEventListener('click',e=>{const r=e.target.closest('[data-lead-row]');if(r)r.classList.toggle('open');});
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
$('setupBtn').onclick=async()=>{try{
  if($('setupPw').value!==$('setupPw2').value)throw new Error('Passwords do not match');
  await api('/api/setup',{method:'POST',body:JSON.stringify({password:$('setupPw').value})});load();
}catch(e){$('setupMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('loginBtn').onclick=async()=>{try{
  await api('/api/login',{method:'POST',body:JSON.stringify({password:$('loginPw').value})});load();
}catch(e){$('loginMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('saveBtn').onclick=async()=>{try{
  await api('/api/settings',{method:'POST',body:JSON.stringify({bot_token:$('botToken').value.trim(),chat_id:$('chatId').value.trim(),channel_id:$('channelId').value.trim(),public_channel_id:$('publicChannelId').value.trim(),send_to_chat:$('sendChat').checked,send_to_channel:$('sendChannel').checked,send_to_public_channel:$('sendPublicChannel').checked,cut_percent:Number($('cutPercent').value||30),offer_link:$('offerLink').value.trim(),adblue_user_id:$('adblueUserId').value.trim(),adblue_api_key:$('adblueApiKey').value.trim(),progress_goal:Number($('progressGoal').value||1),visitor_min_coins:Number($('visitorMinCoins').value||500),visitor_max_offers:Number($('visitorMaxOffers').value||2),ltc_margin_percent:Number($('ltcMargin').value||0),shield_tz_block:$('shieldTzBlock').checked,shield_warn_score:Number($('shieldWarnScore').value||25),shield_block_score:Number($('shieldBlockScore').value||50)})});
  $('botToken').value='';$('adblueApiKey').value='';$('saveMsg').innerHTML='<span class="ok">Saved ✓</span>';load();
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('testBtn').onclick=async()=>{try{
  const d=await api('/api/test',{method:'POST',body:'{}'});$('saveMsg').innerHTML='<span class="ok">Test sent ✓ '+esc(JSON.stringify(d.results||{}))+'</span>';
}catch(e){$('saveMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('addUserBtn').onclick=async()=>{try{
  await api('/api/users',{method:'POST',body:JSON.stringify({username:$('newUsername').value.trim(),cut_percent:$('newUserCut').value.trim()===''?null:Number($('newUserCut').value)})});
  $('newUsername').value='';$('newUserCut').value='';$('userMsg').innerHTML='<span class="ok">Promoter saved ✓ link is ready below</span>';load();
}catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
async function copySafe(t){try{await navigator.clipboard.writeText(t);return true}catch(e){const ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();let ok=false;try{ok=document.execCommand('copy')}catch(_){}ta.remove();return ok}}
window.copyUserLink=async(username,link)=>{const l=link||('https://giftcash.fun/?s1='+encodeURIComponent(username));const ok=await copySafe(l);$('userMsg').innerHTML=ok?'<span class="ok">Link copied ✓ '+esc(l)+'</span>':'<span class="err">Copy failed — copy manually: '+esc(l)+'</span>'};
window.delUser=async(username)=>{if(!confirm('Delete user '+username+'?'))return;
  try{await api('/api/users/delete',{method:'POST',body:JSON.stringify({username})});load();}
  catch(e){$('userMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}};
$('users').addEventListener('click',async e=>{const c=e.target.closest('[data-copy-user]');if(c){copyUserLink(c.dataset.copyUser,c.dataset.copyLink);return}const d=e.target.closest('[data-del-user]');if(d){delUser(d.dataset.delUser);return}
  const sv=e.target.closest('[data-save-cut]');const rs=e.target.closest('[data-reset-cut]');
  if(sv||rs){const username=(sv||rs).dataset.saveCut||(sv||rs).dataset.resetCut;const inp=document.querySelector('[data-cut-input="'+CSS.escape(username)+'"]');
    try{await api('/api/users',{method:'POST',body:JSON.stringify({username,cut_percent:rs?null:Number(inp&&inp.value)})});
      $('userMsg').innerHTML='<span class="ok">'+esc(username)+(rs?' back to global % ✓':' override saved ✓')+'</span>';load();}
    catch(err){$('userMsg').innerHTML='<span class="err">'+esc(err.message)+'</span>'}}});
async function decideWd(id,action){
  if(!confirm(action==='paid'?'Mark this withdraw as PAID? Send the LTC first.':'Reject this withdraw? The amount returns to their balance.'))return;
  try{await api('/api/withdrawals/decide',{method:'POST',body:JSON.stringify({id,action})});
    $('wdMsg').innerHTML='<span class="ok">Done ✓ '+esc(action)+'</span>';load();}
  catch(e){$('wdMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}
}
$('withdrawals').addEventListener('click',async e=>{
  const cp=e.target.closest('[data-copy-ltc]');if(cp){const ok=await copySafe(cp.dataset.copyLtc);$('wdMsg').innerHTML=ok?'<span class="ok">LTC address copied ✓</span>':'<span class="err">Copy failed</span>';return}
  const pd=e.target.closest('[data-wd-paid]');if(pd){decideWd(pd.dataset.wdPaid,'paid');return}
  const rj=e.target.closest('[data-wd-reject]');if(rj)decideWd(rj.dataset.wdReject,'rejected');
});
$('testPbBtn').onclick=async()=>{try{const d=await api('/api/test-postback',{method:'POST',body:'{}'});
  $('copyMsg').innerHTML='<span class="ok">Test postback OK ✓ Telegram: '+esc(d.telegram||'')+' — attempt log-e test_ok dekhabe</span>';load()}
  catch(e){$('copyMsg').innerHTML='<span class="err">Test failed: '+esc(e.message)+'</span>'}};
$('copyBtn').onclick=async()=>{const ok=await copySafe($('postbackLink').textContent);
  $('copyMsg').innerHTML=ok?'<span class="ok">Copied ✓</span>':'<span class="err">Copy failed — select the link and copy manually</span>'};
let secretGuardAction=null;
function renderSecretStatus(s){
  const el=$('secretStatus');if(!el)return;
  const changed=s.secret_changed_at?new Date(Number(s.secret_changed_at)).toLocaleString():'unknown (before gc-v43)';
  let h='🔐 Current secret: <b>'+esc(s.secret_masked||'not set')+'</b> · last changed: '+esc(changed);
  if(s.secret_prev_active){
    h+='<br>🟡 <b>Old secret এখনো চলছে</b> ('+esc(s.secret_prev_masked||'')+') — AdBlue panel-এ নতুন URL বসানো হয়ে গেলে revoke করে দাও। '
      +'<button type="button" class="secondary" id="revokePrevBtn" style="margin-left:6px">Revoke old secret</button>';
  }
  el.innerHTML=h;
  const rb=$('revokePrevBtn');if(rb)rb.onclick=()=>openSecretGuard('revoke');
}
function openSecretGuard(action){
  secretGuardAction=action;
  const word=action==='regen'?'CHANGE':'REVOKE';
  $('secretGuardTitle').textContent=action==='regen'?'⚠️ Generate new secret?':'⚠️ Revoke old secret?';
  $('secretGuardText').innerHTML=action==='regen'
    ?'ভুল করে click হলে secret বদলে যেত — তাই এই guard। নতুন secret বানালে <b>AdBlue panel-এ postback URL আবার বসাতে হবে</b>, নাহলে lead credit হবে না। পুরনো secret ততক্ষণ চলবে যতক্ষণ তুমি revoke না করো।'
    :'Old secret বন্ধ হয়ে যাবে। AdBlue panel-এ নতুন URL বসানো না থাকলে lead credit হবে না। নিশ্চিত হলেই revoke করো।';
  $('secretGuardLabel').textContent='Type '+word+' to confirm';
  $('secretGuardInput').value='';$('secretGuardInput').placeholder=word;
  $('secretGuardConfirm').disabled=true;
  $('secretGuard').classList.remove('hidden');
  $('secretGuardInput').focus();
}
$('secretGuardInput').addEventListener('input',()=>{
  const word=secretGuardAction==='regen'?'CHANGE':'REVOKE';
  $('secretGuardConfirm').disabled=$('secretGuardInput').value.trim()!==word;
});
$('secretGuardCancel').onclick=()=>{$('secretGuard').classList.add('hidden');secretGuardAction=null};
$('secretGuardConfirm').onclick=async()=>{
  const action=secretGuardAction;if(!action)return;
  $('secretGuardConfirm').disabled=true;
  try{
    await api(action==='regen'?'/api/regen':'/api/regen/revoke-prev',
      {method:'POST',body:JSON.stringify({confirm:action==='regen'?'CHANGE':'REVOKE'})});
    $('secretGuard').classList.add('hidden');secretGuardAction=null;
    $('copyMsg').innerHTML='<span class="ok">'+(action==='regen'
      ?'New secret তৈরি ✓ এখন Copy link করে AdBlue panel-এ বসাও। Old secret এখনো চলছে।'
      :'Old secret revoke হয়েছে ✓')+'</span>';
    load();
  }catch(e){$('copyMsg').innerHTML='<span class="err">'+esc(e.message)+'</span>'}
};
$('regenBtn').onclick=()=>openSecretGuard('regen');

(function(){var input=$('adminExploreSearch');if(!input)return;
var COUNTRIES=[["US","United States"],["GB","United Kingdom"],["CA","Canada"],["AU","Australia"],["DE","Germany"],["FR","France"],["BD","Bangladesh"],["IN","India"],["PK","Pakistan"],["ID","Indonesia"],["PH","Philippines"],["BR","Brazil"],["MX","Mexico"],["NG","Nigeria"],["KE","Kenya"],["ZA","South Africa"],["EG","Egypt"],["TR","Türkiye"],["AE","UAE"],["SA","Saudi Arabia"],["ES","Spain"],["IT","Italy"],["NL","Netherlands"],["PL","Poland"],["SE","Sweden"],["NO","Norway"],["DK","Denmark"],["FI","Finland"],["IE","Ireland"],["NZ","New Zealand"],["SG","Singapore"],["MY","Malaysia"],["TH","Thailand"],["VN","Vietnam"],["JP","Japan"],["KR","South Korea"],["NP","Nepal"],["LK","Sri Lanka"],["MM","Myanmar"],["KH","Cambodia"],["GH","Ghana"],["TZ","Tanzania"],["UG","Uganda"],["MA","Morocco"],["DZ","Algeria"],["IQ","Iraq"],["UZ","Uzbekistan"],["KZ","Kazakhstan"],["RO","Romania"],["PT","Portugal"],["GR","Greece"],["CZ","Czechia"],["HU","Hungary"],["CH","Switzerland"],["AT","Austria"],["BE","Belgium"],["AR","Argentina"],["CL","Chile"],["CO","Colombia"],["PE","Peru"]];
function flag(cc){return String.fromCodePoint.apply(null,cc.split('').map(function(c){return 127397+c.charCodeAt(0);}));}
var list=$('adminExploreList'),out=$('adminExploreResults'),note=$('adminExploreNote'),sel='US';
function render(q){q=(q||'').toLowerCase();list.innerHTML=COUNTRIES.filter(function(c){return !q||c[1].toLowerCase().indexOf(q)>-1||c[0].toLowerCase()===q;})
 .map(function(c){return '<button type="button" class="secondary" data-cc="'+c[0]+'" style="display:flex;width:100%;gap:9px;margin:4px 0">'+flag(c[0])+' <b>'+esc(c[1])+'</b> <small>'+c[0]+'</small></button>';}).join('');
 list.classList.remove('hidden');}
input.addEventListener('focus',function(){render('');});
input.addEventListener('input',function(){render(input.value);});
list.addEventListener('click',function(e){var b=e.target.closest('button[data-cc]');if(!b)return;sel=b.dataset.cc;
 var c=COUNTRIES.filter(function(x){return x[0]===sel;})[0];input.value=flag(sel)+' '+c[1]+' ('+sel+')';list.classList.add('hidden');load();});
var page=1,pages=1,boosted=[];
function renderBoosted(){var box=$('adminBoostedBox');if(!box)return;
 box.innerHTML=boosted.length?'<div class="sub" style="margin-bottom:6px"><b>🚀 Boosted — visitor page-এ সবার আগে, এই order-এ:</b></div>'+boosted.map(function(b,i){
  return '<div style="display:flex;gap:8px;align-items:center;border:1px solid rgba(74,222,128,.45);border-radius:12px;padding:8px 10px;margin:4px 0"><b>'+(i+1)+'.</b><span style="flex:1">'+esc(b.name||b.key)+'</span>'
  +'<button type="button" class="secondary" data-boost-move="-1" data-key="'+esc(b.key)+'">↑</button>'
  +'<button type="button" class="secondary" data-boost-move="1" data-key="'+esc(b.key)+'">↓</button>'
  +'<button type="button" class="secondary" data-boost-off="1" data-key="'+esc(b.key)+'">Unboost</button></div>';}).join('')
 :'<div class="sub">No boosted offers yet — Boost button দিলে offer visitor page-এ সবার আগে দেখাবে।</div>';}
function boostApi(body){return api('/api/offers/boost',{method:'POST',body:JSON.stringify(body)}).then(function(d){boosted=d.boosted||[];renderBoosted();load();});}
document.addEventListener('click',function(e){var b=e.target.closest('[data-boost],[data-boost-off],[data-boost-move]');if(!b)return;
 if(b.dataset.boost)boostApi({action:'boost',key:b.dataset.boost,name:b.dataset.name||''});
 else if(b.dataset.boostOff)boostApi({action:'unboost',key:b.dataset.key});
 else boostApi({action:'move',key:b.dataset.key,dir:Number(b.dataset.boostMove)});});
function load(append){if(!append)page=1;if(!append){out.innerHTML='<div class="sub">Loading offers…</div>';note.textContent='';}
 api('/api/offers/preview?country='+encodeURIComponent(sel)+'&device='+encodeURIComponent($('adminExploreDevice').value)
  +'&q='+encodeURIComponent($('adminExploreQ').value)+'&type='+encodeURIComponent($('adminExploreType').value)
  +'&sort='+encodeURIComponent($('adminExploreSort').value)+'&page='+page+'&per_page=20')
 .then(function(d){pages=d.pages||1;if(d.boosted){boosted=d.boosted;renderBoosted();}
  var typeSel=$('adminExploreType'),cur=typeSel.value;
  typeSel.innerHTML='<option value="">All types</option>'+(d.types||[]).map(function(t){return '<option'+(t===cur?' selected':'')+'>'+esc(t)+'</option>';}).join('');
  note.textContent='👁️ View only — offers cannot be opened here. Showing '+(d.offers?d.offers.length:0)+' of '+(d.total||0)+' offers. '+(d.note||'');
  $('adminExploreMore').classList.toggle('hidden',!(page<pages));
  if(!d.offers||!d.offers.length){if(!append)out.innerHTML='<div class="sub">No offers match for '+esc(d.country.name)+'.</div>';return;}
  var html=d.offers.map(function(o){return '<div style="display:flex;gap:10px;align-items:flex-start;border:1px solid rgba(148,184,255,.25);border-radius:12px;padding:10px">'
   +(o.image?'<img src="'+esc(o.image)+'" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:10px;object-fit:cover">':'')
   +'<div style="flex:1"><b>'+esc(o.name)+'</b><div class="sub">'+esc(o.category)+' · '+esc(o.device)+'<br>'+esc(o.requirement||'')+'</div></div>'
   +'<div style="text-align:right"><b class="ok">$'+Number(o.pool).toFixed(2)+'</b><div class="sub">promoter gets '+Number(d.cut_percent||30)+'%<br>gross $'+Number(o.payout).toFixed(2)+'</div>'
   +(o.boosted?'<button type="button" class="secondary" data-boost-off="1" data-key="'+esc(o.key)+'">🚀 Boosted ✓ Unboost</button>'
              :'<button type="button" data-boost="'+esc(o.key)+'" data-name="'+esc(o.name)+'">🚀 Boost</button>')
   +'</div></div>';}).join('');
  if(append)out.insertAdjacentHTML('beforeend',html);else out.innerHTML=html;
 }).catch(function(e){out.innerHTML='<div class="sub">'+esc(e.message||'Failed')+'</div>';});}
$('adminExploreMore').onclick=function(){if(page<pages){page++;load(true);}};
['adminExploreQ','adminExploreType','adminExploreSort'].forEach(function(id){$(id).addEventListener('change',function(){load();});});
$('adminExploreBtn').onclick=function(){load();};})();

$('logoutBtn').onclick=async()=>{await api('/api/logout',{method:'POST',body:'{}'});load()};
$('retryBtn').onclick=()=>load();
$('loginEye').onclick=()=>{const i=$('loginPw');const show=i.type==='password';i.type=show?'text':'password';$('loginEye').textContent=show?'🙈':'👁️';$('loginEye').setAttribute('aria-label',show?'Hide password':'Show password');i.focus()};
$('loginPw').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click()});
$('setupPw2').addEventListener('keydown',e=>{if(e.key==='Enter')$('setupBtn').click()});
try{if(localStorage.getItem('gc_admin_theme')==='light')document.documentElement.classList.add('light');}catch(e){}
function flagOf(cc){cc=String(cc||'').toUpperCase();if(!/^[A-Z]{2}$/.test(cc))return '🌍';return String.fromCodePoint(...[...cc].map(c=>127397+c.charCodeAt(0)));}
function ago(ts){const m=Math.max(0,Math.round((Date.now()-ts)/60000));return m<1?'just now':m+' min ago';}
function presenceRows(list){return list.length?list.map(r=>'<div class="onlineRow"><div><b>'+(Date.now()-r.last_seen<5*60*1000?'🟢 ':'⚪ ')+esc(r.kind==='promoter'?r.username:'Visitor'+(r.username?' via '+r.username:''))+'</b><small>'+esc(r.page||'')+' · '+ago(r.last_seen)+'</small></div><div style="text-align:right">'+flagOf(r.country)+' '+esc(r.country||'')+'<small>'+esc(r.device==='Device'?'Unknown device':(r.device||'Unknown device'))+'</small></div></div>').join(''):'<span class="sub">No one seen in the last 30 minutes yet.</span>';}
function renderClickStats(cs){
  const t=$('clickToday'),w=$('clickWeek');if(t)t.textContent=cs.today||0;if(w)w.textContent=cs.last7||0;
  const bp=$('clickByPromoter'),bo=$('clickByOffer');if(!bp||!bo)return;
  bp.innerHTML=(cs.by_promoter&&cs.by_promoter.length)?cs.by_promoter.map(r=>'<div class="onlineRow"><div><b>'+esc(r.promoter)+'</b><small>'+esc(r.link)+'</small></div><div style="text-align:right"><b>'+r.today+'</b> today<small>'+r.last7+' in 7 days</small></div></div>').join(''):'<span class="sub">No offer clicks recorded yet.</span>';
  bo.innerHTML=(cs.by_offer&&cs.by_offer.length)?cs.by_offer.map(r=>'<div class="onlineRow"><div><b>'+esc(r.offer)+'</b></div><div style="text-align:right"><b>'+r.today+'</b> today<small>'+r.last7+' in 7 days</small></div></div>').join(''):'<span class="sub">No offer clicks recorded yet.</span>';
}
function renderPresence(list){
  const online=list.filter(r=>Date.now()-r.last_seen<5*60*1000);
  const oc=$('onlineCount');if(oc)oc.textContent=online.length;
  const ol=$('onlineList');if(ol)ol.innerHTML=presenceRows(list.slice(0,20));
  const vl=$('visitorsList');if(vl)vl.innerHTML=presenceRows(list);
  const vc=$('visitorsCount');if(vc)vc.textContent=list.length+' seen in last 30 min · '+online.length+' online now';
}
(function buildAdminPages(){
  const dash=$('dash');if(!dash||dash.dataset.paged)return;dash.dataset.paged='1';
  const titles={dashboard:['🏠 Dashboard','Online now, totals and latest activity.'],promoters:['👥 Promoters','Promoter accounts, cut % and links.'],visitors:['👀 Visitors','Who came, from where, on which device.'],leads:['🎯 Leads','Every completed offer, full detail.'],payments:['💸 Payments / Withdrawals','Cash Out requests — mark paid or reject.'],cut:['✂️ Cut / Ratio','Admin cut and visitor rules.'],telegram:['✈️ Telegram Bot','Bot token, chat and channel control.'],shield:['🛡️ Shield','Risk settings and Shield log.'],offers:['🎁 Offers','AdBlue API, offer display and country explore.'],postback:['🔗 Postback','Paste this URL in your network.']};
  const pages={};
  Object.keys(titles).forEach(k=>{const d=document.createElement('section');d.className='adminPage';d.id='page-'+k;d.innerHTML='<h2 class="pageTitle">'+titles[k][0]+'</h2><p class="pageSub">'+titles[k][1]+'</p>';pages[k]=d;dash.appendChild(d);});
  const kids=[...dash.children].filter(el=>!el.classList.contains('adminPage'));
  let cur='dashboard';
  kids.forEach(el=>{
    if(el.id==='sec-overview')cur='dashboard';
    else if(el.id==='sec-postback')cur='postback';
    else if(el.id==='sec-offers'||el.id==='exploreCard')cur='offers';
    else if(el.id==='sec-promoters')cur='promoters';
    else if(el.querySelector&&el.querySelector('#users'))cur='promoters';
    else if(el.querySelector&&el.querySelector('#botToken'))cur='telegram';
    else if(el.querySelector&&el.querySelector('#withdrawals'))cur='payments';
    else if(el.querySelector&&el.querySelector('#leads'))cur='leads';
    else if(el.querySelector&&el.querySelector('#shieldLog'))cur='shield';
    pages[cur].appendChild(el);
  });
  // Dashboard online card
  const oc=document.createElement('div');oc.className='card';
  oc.innerHTML='<div class="cardHead"><h2>🟢 Online now — <span id="onlineCount">0</span></h2></div><div class="sub">Active in the last 5 minutes. List shows last 30 minutes with country and device.</div><div id="onlineList"><span class="sub">Loading…</span></div>';
  pages.dashboard.appendChild(oc);
  const cc=document.createElement('div');cc.className='card';
  cc.innerHTML='<div class="cardHead"><h2>👆 Offer clicks</h2></div><div class="sub">Real clicks — counted when a visitor passes Bullet Shield and the offer opens. Today = Bangladesh day.</div>'
    +'<div style="display:flex;gap:12px;margin:10px 0"><div style="flex:1;text-align:center"><div style="font-size:34px;font-weight:900" id="clickToday">0</div><div class="sub">Today</div></div><div style="flex:1;text-align:center"><div style="font-size:34px;font-weight:900" id="clickWeek">0</div><div class="sub">Last 7 days</div></div></div>'
    +'<h3>By promoter / link</h3><div id="clickByPromoter"><span class="sub">Loading…</span></div>'
    +'<h3 style="margin-top:14px">By offer</h3><div id="clickByOffer"><span class="sub">Loading…</span></div>';
  pages.dashboard.appendChild(cc);
  // Visitors page
  const vc=document.createElement('div');vc.className='card';
  vc.innerHTML='<div class="cardHead"><h2>👀 Visitors &amp; promoters seen</h2></div><div class="sub" id="visitorsCount"></div><div id="visitorsList"><span class="sub">Loading…</span></div>';
  pages.visitors.appendChild(vc);
  // Cut page: move cut field out of telegram card
  const cutCard=document.createElement('div');cutCard.className='card';
  cutCard.innerHTML='<div class="cardHead"><h2 style="font-size:22px">✂️ Promoter gets % — everyone</h2></div>';
  const cutInput=$('cutPercent');
  if(cutInput){const wrap=cutInput.parentElement;const lbl=wrap.previousElementSibling;const range=$('cutRange');const note=range?range.nextElementSibling:null;
    if(lbl)cutCard.appendChild(lbl);cutCard.appendChild(wrap);if(range)cutCard.appendChild(range);if(note&&note.classList.contains('sub'))cutCard.appendChild(note);}
  cutCard.insertAdjacentHTML('beforeend','<div class="sub" style="margin-top:10px">Example: Promoter gets 30% → $10.00 offer shows $3.00 on My Link and promoter receives $3.00, Admin keeps $7.00. Promote links: visitor gets that pool minus promoter margin. One person different? Override in Promoters list.</div><div class="row"><button type="button" class="saveAllBtn">Save settings</button></div>');
  pages.cut.appendChild(cutCard);
  // Shield settings move out of offers card
  const shCard=document.createElement('div');shCard.className='card';
  shCard.innerHTML='<div class="cardHead"><h2>🛡️ Bullet Shield settings</h2></div>';
  ['shieldTzBlock','shieldWarnScore','shieldBlockScore'].forEach(id=>{const el=$(id);if(!el)return;
    const lbl=el.closest('label')||el.previousElementSibling;const note=el.nextElementSibling;
    if(lbl&&lbl!==el)shCard.appendChild(lbl);if(el.parentNode!==shCard)shCard.appendChild(el);
    if(note&&note.classList&&note.classList.contains('sub'))shCard.appendChild(note);});
  shCard.insertAdjacentHTML('beforeend','<div class="row"><button type="button" class="saveAllBtn">Save settings</button></div>');
  pages.shield.insertBefore(shCard,pages.shield.children[2]||null);
  // Telegram save/test row
  const tg=pages.telegram.querySelector('.card');
  if(tg)tg.insertAdjacentHTML('beforeend','<div class="row"><button type="button" class="saveAllBtn">Save settings</button><button type="button" class="secondary testAllBtn">Send test message</button></div>');
  document.querySelectorAll('.saveAllBtn').forEach(b=>b.addEventListener('click',()=>$('saveBtn').click()));
  document.querySelectorAll('.testAllBtn').forEach(b=>b.addEventListener('click',()=>$('testBtn').click()));
  function showPage(k){Object.keys(pages).forEach(x=>pages[x].classList.toggle('on',x===k));
    document.querySelectorAll('#adminNav button').forEach(b=>b.classList.toggle('on',b.dataset.nav===k));
    try{localStorage.setItem('gc_admin_page',k);}catch(e){}window.scrollTo({top:0});}
  const navEl=$('adminNav'),scrim=$('navScrim');
  function closeNav(){navEl.classList.remove('open');scrim.classList.remove('on');}
  $('menuBtn').onclick=()=>{navEl.classList.add('open');scrim.classList.add('on');};
  scrim.onclick=closeNav;
  document.querySelectorAll('#adminNav button').forEach(b=>b.addEventListener('click',()=>{showPage(b.dataset.nav);closeNav();}));
  let start='dashboard';try{start=localStorage.getItem('gc_admin_page')||'dashboard';}catch(e){}
  showPage(pages[start]?start:'dashboard');
})();
function syncThemeBtn(){$('themeBtn').textContent=document.documentElement.classList.contains('light')?'🌙':'☀️';}
syncThemeBtn();
$('themeBtn').onclick=()=>{const light=document.documentElement.classList.toggle('light');try{localStorage.setItem('gc_admin_theme',light?'light':'dark');}catch(e){}syncThemeBtn();};
load();
</script>
<script>
(function(){
  var track=document.getElementById('adminTickTrack');
  function render(leads){
    if(!track)return;
    track.textContent='';
    var list=leads&&leads.length?leads:null;
    for(var round=0;round<2;round++){
      if(!list){var e=document.createElement('span');e.textContent='Live completions will appear here';track.appendChild(e);}
      else list.forEach(function(t){
        var s=document.createElement('span');
        s.className='adminTickCard';
        s.textContent=(t.kind==='withdrawal'?'💸 ':'🎁 ')+(t.user||'A member')+(t.country?' '+flag(t.country):'')+(t.kind==='withdrawal'?' withdrew ':' completed ✓ '+(t.offer||'an offer')+' · ')+'● '+((Number(t.coins)||Math.round((Number(t.amount)||0)*1000)).toLocaleString('en-US'))+' · '+(t.kind==='withdrawal'?'$':'+$')+t.amount;
        track.appendChild(s);
      });
    }
    track.style.animationDuration=Math.max(18,(list?list.length:1)*7)+'s';
  }
  function poll(){fetch('/api/live',{headers:{accept:'application/json'}}).then(function(r){return r.json();}).then(function(d){render(d&&d.leads);}).catch(function(){});}
  poll();setInterval(poll,5000);
})();
</script></body></html>`;

export default {
  async fetch(request, env, ctx) {
   try { return await handleFetch(request, env, ctx); } catch(e){ console.error("giftcash error", e && e.stack || e); return new Response("<!doctype html><meta name=viewport content=\"width=device-width,initial-scale=1\"><body style=\"font-family:system-ui;background:#0b1734;color:#fff;text-align:center;padding:60px 20px\"><h2>🎁 GiftCash</h2><p>Something went wrong for a moment. Please refresh.</p><p><a href=\"/\" style=\"color:#4ade80;font-weight:800\">Refresh</a></p>",{status:503,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","retry-after":"5"}}); }
  },
};
async function handleFetch(request, env, ctx) {
    const url = new URL(request.url);
    // Force HTTPS + canonical apex host. Over plain HTTP the browser shows
    // "Not Secure" and silently drops our Secure session cookie, so signup
    // created the account but auto-login (and login) never stuck.
    if (url.hostname === "giftcash.fun" || url.hostname === "www.giftcash.fun") {
      let scheme = url.protocol.replace(":", "");
      try { scheme = JSON.parse(request.headers.get("cf-visitor") || "{}").scheme || scheme; } catch {}
      if (scheme !== "https" || url.hostname !== "giftcash.fun") {
        url.protocol = "https:";
        url.hostname = "giftcash.fun";
        return new Response(null, { status: 308, headers: {
          location: url.toString(),
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "cache-control": "no-store",
        } });
      }
    }
    // Static shell/assets/health never touch D1 — instant even on cold isolate.
    if (request.method === "POST" && url.pathname.startsWith("/api/")) {
      const origin = request.headers.get("origin") || "";
      if (origin) { try { if (new URL(origin).host !== url.host) return json({ error: "Cross-site request blocked" }, 403); } catch { return json({ error: "Cross-site request blocked" }, 403); } }
    }
    if (url.pathname === "/health") return json({ ok: true, name: "giftcash", backend: "postback-worker", version: "gc-v52" });
    if (url.pathname === "/favicon.ico")
      return new Response(null, { status: 204, headers: { "cache-control": "public, max-age=86400, immutable" } });
    if (url.pathname === "/assets/gc-v47.css" || url.pathname === "/assets/gc-v47.js") {
      const isCss = url.pathname.endsWith(".css");
      return new Response(isCss ? LANDING_CSS : LANDING_JS, { headers: {
        "content-type": isCss ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      } });
    }
    if (url.pathname === "/admin" || url.pathname === "/login") {
      // Admin shell: never cache — a stale shell must not trap the phone.
      return new Response(PAGE, { headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "origin",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src https: data:; base-uri 'none'; form-action 'self'",
      } });
    }
    const db = env.DB;
    if (!db) return new Response("DB binding missing", { status: 500 });
    // Schema init: version check is ONE query on a cold isolate (was ~21
    // sequential CREATE/ALTER round trips before the first byte).
    if (!globalThis.__gcInit) {
      globalThis.__gcInit = (async () => {
        const row = await db.prepare(`SELECT v FROM settings WHERE k=?`).bind("__schema_version").first().catch(() => null);
        if (row && row.v === "11") return;
        await initDb(db);
        await ensureAccountColumns(db);
        // One-time backfill: freeze current split onto old leads so future
        // cut/link changes never rewrite past earnings.
        try {
          const old = await db.prepare(`SELECT lead_id, payout, s1, s2 FROM leads WHERE promoter_share IS NULL LIMIT 5000`).all();
          for (const l of old.results || []) {
            const sp = await splitForLead(db, l.payout, l.s1, l.s2);
            await db.prepare(`UPDATE leads SET promoter_share=?, visitor_share=?, pool_amount=?, kind_snapshot=?, bonus_amount=?, bonus_percent=?, global_percent=?, global_pool_amount=? WHERE lead_id=?`)
              .bind(sp.promoterShare, sp.visitorShare, sp.pool, sp.kind, sp.bonusAmount, sp.bonusPercent, sp.globalPercent, sp.globalPool, l.lead_id).run().catch(() => {});
          }
        } catch {}
        // One-time backfill of offer clicks from used Shield passes.
        try {
          const existing = await db.prepare(`SELECT COUNT(*) AS c FROM offer_clicks`).first().catch(() => null);
          if (!existing || !Number(existing.c)) {
            await db.prepare(`INSERT INTO offer_clicks(promoter,link_label,offer_name,country,device,created_at)
              SELECT CASE WHEN pl.username_lower IS NOT NULL THEN pl.username_lower
                          WHEN c.s1 LIKE 'gc_%' OR c.s1='' OR c.s1 IS NULL THEN 'Admin/direct' ELSE c.s1 END,
                     CASE WHEN pl.kind='own' THEN 'My Link'
                          WHEN pl.token IS NOT NULL THEN COALESCE(NULLIF(pl.name,''),'Promote link') ELSE 'Direct' END,
                     c.offer_name, '', '', sp.used_at
              FROM shield_passes sp JOIN clicks c ON c.token=sp.click_token
              LEFT JOIN promo_links pl ON c.s1='gc_'||pl.token
              WHERE sp.used_at IS NOT NULL`).run().catch(() => {});
          }
        } catch {}
        await db.prepare(`INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`)
          .bind("__schema_version", "11").run().catch(() => {});
      })().catch((e) => { globalThis.__gcInit = null; throw e; });
    }
    await globalThis.__gcInit;
    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    if (url.pathname === "/postback" || url.pathname === "/postback/") return handlePostback(request, env, ctx, url);


    // ---- GiftCash Shield server gate: VPN verdict, one-time pass, open ----
    if (url.pathname === "/api/shield/vpn" && request.method === "GET") {
      if (!(await rateLimit(db, `shieldvpn:${ip}`, 30))) return json({ status: "warn", detail: "Too many checks — wait a minute and try again." }, 429);
      const v = await vpnVerdict(request, db);
      return json({ status: v.status, kind: v.kind, detail: v.detail });
    }
    if (url.pathname.startsWith("/api/shield/pass/") && request.method === "POST") {
      const token = cap(url.pathname.slice("/api/shield/pass/".length), 64);
      if (!(await rateLimit(db, `shieldpass:${ip}`, 20)) || !(await rateLimit(db, `shieldpass-tok:${token}`, 30)))
        return json({ ok: false, detail: "Too many Shield attempts — wait a minute and try again." }, 429);
      let row = null;
      if (/^[A-Za-z0-9_-]{8,64}$/.test(token))
        row = await db.prepare(`SELECT link, offer_name, s1, created_at, visitor_key FROM clicks WHERE token=?`).bind(token).first().catch(() => null);
      if (!row || Date.now() - Number(row.created_at || 0) >= 30 * 24 * 3600 * 1000)
        return json({ ok: false, detail: "This protected link has expired. Go back to GiftCash and open the offer again." }, 410);
      const passRules = await visitorRules(db);
      if (await visitorOfferLocked(db, row.visitor_key, passRules))
        return json({ ok: false, detail: "✅ Offer limit reached for this visitor. Cash out your balance when ready." }, 403);
      if ((await creditedCountForIp(db, ip)) >= IP_COMPLETED_LIMIT) {
        try { await db.prepare(`INSERT INTO shield_attempts(ip_hash,fp_hash,created_at,visitor_key,score,verdict,reasons) VALUES(?,?,?,?,?,?,?)`)
          .bind(await sha256hex("gc-ip:" + ip), "", Date.now(), row.visitor_key || null, 100, "block", "IP address offer completed — change IP").run(); } catch {}
        return json({ ok: false, detail: IP_COMPLETED_MSG, tier: "block" }, 403);
      }
      const signals = await request.json().catch(() => ({}));
      const fpHash = signals && signals.fingerprint ? await sha256hex("gc-fp:" + cap(signals.fingerprint, 64)) : "";
      const ipHash = await sha256hex("gc-ip:" + ip);
      // Velocity: same fingerprint or IP hammering Shield in 10 minutes = block.
      try {
        const since = Date.now() - 10 * 60 * 1000;
        const byIp = await db.prepare(`SELECT COUNT(*) AS c FROM shield_attempts WHERE ip_hash=? AND created_at>?`).bind(ipHash, since).first();
        const byFp = fpHash ? await db.prepare(`SELECT COUNT(*) AS c FROM shield_attempts WHERE fp_hash=? AND created_at>?`).bind(fpHash, since).first() : null;
        if (Math.random() < 0.05) await db.prepare(`DELETE FROM shield_attempts WHERE created_at < ?`).bind(Date.now() - 24 * 3600 * 1000).run().catch(() => {});
        if ((byIp && Number(byIp.c) >= 40) || (byFp && Number(byFp.c) >= 25))
          return json({ ok: false, detail: "Too many Shield attempts from this device/network. Wait 10 minutes and try again." }, 429);
      } catch {}
      const vpn = await vpnVerdict(request, db);
      // Multi-identity: same device fingerprint seen under other visitor keys.
      let multiAccounts = 0;
      if (fpHash && row.visitor_key) {
        try {
          const m = await db.prepare(`SELECT COUNT(DISTINCT visitor_key) AS c FROM shield_attempts
            WHERE fp_hash=? AND visitor_key IS NOT NULL AND visitor_key<>? AND created_at>?`)
            .bind(fpHash, row.visitor_key, Date.now() - 30 * 24 * 3600 * 1000).first();
          multiAccounts = m ? Number(m.c) || 0 : 0;
        } catch {}
      }
      const shieldCfg = await shieldSettings(db);
      const risk = shieldRisk(request, signals, vpn, { ...shieldCfg, multiAccounts });
      try {
        await db.prepare(`INSERT INTO shield_attempts(ip_hash,fp_hash,created_at,visitor_key,score,verdict,reasons) VALUES(?,?,?,?,?,?,?)`)
          .bind(ipHash, fpHash, Date.now(), row.visitor_key || null, risk.score, risk.tier, cap(risk.reasons.join(", "), 300)).run();
      } catch {}
      if (risk.hard) return json({ ok: false, detail: risk.hard, risk_score: risk.score, tier: risk.tier, breakdown: risk.breakdown }, 403);
      const pass = await issueShieldPass(db, token, request, fpHash);
      return json({ ok: true, warning: risk.warning, warning_detail: risk.warning_detail, risk_score: risk.score, tier: risk.tier, breakdown: risk.breakdown,
        open_url: `/api/shield/open/${encodeURIComponent(token)}?pass=${encodeURIComponent(pass)}` });
    }
    if (url.pathname.startsWith("/api/shield/open/") && request.method === "GET") {
      const token = cap(url.pathname.slice("/api/shield/open/".length), 64);
      const htmlHeadersOpen = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "origin" };
      if (!(await rateLimit(db, `shieldopen:${ip}`, 30)))
        return new Response(shieldBlockedPage("Too many attempts — wait a minute and try again from the GiftCash page."), { status: 429, headers: htmlHeadersOpen });
      let row = null;
      if (/^[A-Za-z0-9_-]{8,64}$/.test(token))
        row = await db.prepare(`SELECT link, offer_name, s1, created_at, visitor_key FROM clicks WHERE token=?`).bind(token).first().catch(() => null);
      if (!row || Date.now() - Number(row.created_at || 0) >= 30 * 24 * 3600 * 1000)
        return new Response(shieldExpiredPage(), { status: 410, headers: htmlHeadersOpen });
      const openRules = await visitorRules(db);
      if ((await creditedCountForIp(db, ip)) >= IP_COMPLETED_LIMIT)
        return new Response(shieldBlockedPage(IP_COMPLETED_MSG), { status: 403, headers: htmlHeadersOpen });
      if (await visitorOfferLocked(db, row.visitor_key, openRules))
        return new Response(shieldBlockedPage("✅ Offer limit reached for this visitor. Cash out your balance when ready."), { status: 403, headers: htmlHeadersOpen });
      const pass = cap(url.searchParams.get("pass") || "", 128);
      if (!pass)
        return new Response(shieldBlockedPage("No Shield pass. Open the offer from GiftCash so the protection checks can run first."), { status: 403, headers: htmlHeadersOpen });
      const passHash = await sha256hex(pass);
      const prow = await db.prepare(`SELECT click_token, ip_hash, ua_hash, exp, used_at FROM shield_passes WHERE token_hash=?`)
        .bind(passHash).first().catch(() => null);
      const ipHash = await sha256hex("gc-ip:" + ip);
      const uaHash = await sha256hex(cap(request.headers.get("user-agent") || "", 400));
      if (!prow || prow.click_token !== token || prow.used_at || Number(prow.exp) < Date.now() ||
          prow.ua_hash !== uaHash)
        return new Response(shieldBlockedPage("This Shield pass is expired, already used, or from another device. Open the offer again from GiftCash."), { status: 403, headers: htmlHeadersOpen });
      // IP risk re-checked at opening BEFORE consuming the pass, so a blocked
      // attempt does not burn it — fix the connection and retry the same pass
      // within its 6h window. Mobile IPs rotate, so an IP change alone is not
      // a block when the new IP is clean (pass is one-time + UA/click bound).
      const vpn = await vpnVerdict(request, db);
      if (vpn.status === "fail" || vpn.kind === "datacenter")
        return new Response(shieldBlockedPage(vpn.detail), { status: 403, headers: htmlHeadersOpen });
      const consumed = await db.prepare(`UPDATE shield_passes SET used_at=? WHERE token_hash=? AND used_at IS NULL`)
        .bind(Date.now(), passHash).run().catch(() => null);
      if (!consumed || !consumed.meta || consumed.meta.changes !== 1)
        return new Response(shieldBlockedPage("This Shield pass was already used. Open the offer again from GiftCash."), { status: 403, headers: htmlHeadersOpen });
      await recordOfferClick(db, row.s1, row.offer_name, request);
      return new Response(null, { status: 302, headers: { location: row.link, "cache-control": "no-store", "referrer-policy": "origin" } });
    }

    if (url.pathname === "/api/offers/preview" && request.method === "GET") {
      if (!(await rateLimit(db, `preview:${ip}`, 60))) return json({ error: "rate limited" }, 429);
      const account = await promoterFromCookie(request, db);
      const admin = account ? false : await isAuthed(request, db);
      if (!account && !admin) return json({ error: "Login to your promoter account to preview offers by country." }, 401);
      // Shield gate: preview is offer access too. IP risk (VPN/proxy/
      // datacenter) blocks; headless/emulator is warning-only (2026-12-23).
      // Admin (owner) exempt.
      if (!admin) {
        const vpn = await vpnVerdict(request, db);
        if (vpn.status === "fail" || vpn.kind === "datacenter")
          return json({ error: "🛡️ Shield: " + vpn.detail }, 403);
      }
      const cc = cap(url.searchParams.get("country") || "", 2).toUpperCase();
      if (!countryInfo(cc)) return json({ error: "Pick a valid country." }, 400);
      const dev = cap(url.searchParams.get("device") || "android", 10).toLowerCase();
      const feed = await fetchPreviewOffers(db, cc, dev);
      const cut = await publicPoolPercentFor(db, account);
      const info = countryInfo(cc);
      const q = cap(url.searchParams.get("q") || "", 80).toLowerCase();
      const type = cap(url.searchParams.get("type") || "", 40);
      const sort = cap(url.searchParams.get("sort") || "payout_desc", 20);
      const page = Math.max(1, Math.min(100, Number(url.searchParams.get("page")) || 1));
      const perPage = Math.max(5, Math.min(50, Number(url.searchParams.get("per_page")) || 20));
      const types = [...new Set(feed.offers.map(o => o.category).filter(Boolean))].sort();
      let filtered = feed.offers.filter(o =>
        (!q || (o.name + " " + o.requirement + " " + o.category).toLowerCase().includes(q)) &&
        (!type || o.category.toLowerCase() === type.toLowerCase()));
      if (sort === "payout_asc") filtered.sort((a, b) => a.payout - b.payout);
      else if (sort === "name") filtered.sort((a, b) => a.name.localeCompare(b.name));
      else filtered.sort((a, b) => b.payout - a.payout);
      const boostedList = await getBoosted(db);
      if (admin) filtered = applyBoost(filtered, boostedList);
      const total = filtered.length, pages = Math.max(1, Math.ceil(total / perPage));
      filtered = filtered.slice((page - 1) * perPage, page * perPage);
      return json({ country: info, device: PREVIEW_UA[dev] ? dev : "android", configured: feed.configured,
        verified: feed.verified, view_only: true,
        note: feed.verified ? "Catalog filtered by each offer's own country list. Live visitor eligibility can still differ."
          : "AdBlue feed has no official country parameter, so this catalog could not be country-verified. Treat payouts as a guide — live visitor eligibility can differ.",
        cut_percent: cut, total, page, pages, per_page: perPage, types,
        boosted: admin ? boostedList : [],
        offers: filtered.map(o => ({ ...o, pool: money(o.payout * cut / 100) })) });
    }
    if (url.pathname === "/api/live" && request.method === "GET") {
      if (!(await rateLimit(db, `live:${ip}`, 120))) return json({ error: "rate limited" }, 429);
      return json({ leads: await liveLeads(db) });
    }

    if (url.pathname === "/api/visitor/restore" && request.method === "POST") {
      // Browser kept its visitor id in localStorage but the cookie was
      // lost/rotated: rebind the cookie so progress/balance/offers all
      // reflect this browser's completed offers again.
      if (!(await rateLimit(db, `vrestore:${ip}`, 30))) return json({ error: "rate limited" }, 429);
      const body = await request.json().catch(() => ({}));
      const vid = cap(body.visitor_id || "", 12);
      if (!/^[a-f0-9]{12}$/.test(vid)) return json({ error: "bad visitor id" }, 400);
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json",
        "set-cookie": `gc_visitor=${vid}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}` } });
    }
    if (url.pathname === "/api/progress" && request.method === "GET") {
      if (!(await rateLimit(db, `progress:${ip}`, 120))) return json({ error: "rate limited" }, 429);
      const pTok = cap(url.searchParams.get("p") || "", 32);
      const vcm = (request.headers.get("cookie") || "").match(/(?:^|;\s*)gc_visitor=([a-f0-9]{12})/);
      const qVid = cap(url.searchParams.get("visitor_id") || "", 12);
      const visitorId = /^[a-f0-9]{12}$/.test(qVid) ? qVid : (vcm ? vcm[1] : "");
      if (pTok) {
        const prog = await userProgress(db, "", { token: pTok, visitorId, identityKey: visitorId ? `p:${pTok}:${visitorId}` : "" });
        return json({ completed: prog.completed, goal: prog.goal, locked: prog.locked, last_lead: prog.lastLead, balance: prog.balance, earned: prog.earned, pending: prog.pending, coins: prog.coins, earned_coins: prog.earnedCoins, min_coins: prog.minCoins, max_offers: prog.maxOffers, can_cashout: prog.canCashout });
      }
      const s1 = cap(url.searchParams.get("s1") || "", 64);
      const account = await promoterFromCookie(request, db);
      if (account && (!s1 || account.username_lower === s1.toLowerCase())) {
        const prog = await userProgress(db, account.username);
        return json({ completed: prog.completed, goal: 1, own: true, total_leads: prog.totalLeads,
          today_leads: prog.todayLeads, unique_visitors: prog.uniqueVisitors,
          visitor_earned: prog.visitorEarned, last_lead: null,
          balance: prog.balance, earned: prog.earned, pending: prog.pending });
      }
      const identityKey = visitorId ? (s1 ? `s:${s1.toLowerCase()}:${visitorId}` : `d:${visitorId}`) : "";
      const prog = await userProgress(db, "", { identityKey });
      return json({ completed: prog.completed, goal: prog.goal, locked: prog.locked, last_lead: prog.lastLead,
        balance: prog.balance, earned: prog.earned, pending: prog.pending, coins: prog.coins,
        earned_coins: prog.earnedCoins, min_coins: prog.minCoins, max_offers: prog.maxOffers, can_cashout: prog.canCashout });
    }

    if (url.pathname === "/api/ltc-rate" && request.method === "GET") {
      if (!(await rateLimit(db, `ltcrate:${ip}`, 60))) return json({ error: "rate limited" }, 429);
      const amount = Math.max(0, Math.min(100000, Number(url.searchParams.get("amount")) || 0));
      const info = await ltcRateInfo(db, amount);
      const rules = await visitorRules(db);
      return json({ rate: info.rate, ltc_amount: info.ltc_amount, min_coins: rules.minCoins });
    }

    if (url.pathname === "/api/account/signup" && request.method === "POST") {
      if (!(await rateLimit(db, `signup:${ip}`, 20))) return json({ error: "Too many attempts — try again later" }, 429);
      const body = await request.json().catch(() => ({}));
      const username = cap(body.username || "", 64).trim();
      const password = String(body.password || "");
      if (/^gc_[a-f0-9]{16}$/i.test(username))
        return json({ error: "This username is reserved" }, 400);
      if (!/^[A-Za-z0-9_.-]{2,64}$/.test(username))
        return json({ error: "Username: 2-64 characters, letters, numbers, _ . - only" }, 400);
      if (password.length < 8) return json({ error: "Password must be at least 8 characters" }, 400);
      if (body.confirm_password !== undefined && String(body.confirm_password) !== password)
        return json({ error: "Passwords do not match — type the same password twice" }, 400);
      if (body.terms !== true) return json({ error: "Please tick the Terms & Conditions first" }, 400);
      const lower = username.toLowerCase();
      const existing = await db.prepare(`SELECT username, pw_hash FROM users WHERE username_lower=?`)
        .bind(lower).first().catch(() => null);
      if (existing && existing.pw_hash)
        return json({ error: "This username is taken — login instead" }, 409);
      if (!existing) {
        const prior = await db.prepare(`SELECT COUNT(*) AS c FROM leads WHERE lower(s1)=?`)
          .bind(lower).first().catch(() => null);
        if (prior && Number(prior.c) > 0)
          return json({ error: "This username is reserved — contact admin to claim it" }, 409);
      }
      if (existing) {
        const claimed = await db.prepare(
          `SELECT (SELECT COUNT(*) FROM promo_links WHERE username_lower=?) +
                  (SELECT COUNT(*) FROM leads WHERE lower(s1)=?) AS c`).bind(lower, lower).first().catch(() => null);
        if (claimed && Number(claimed.c) > 0)
          return json({ error: "This username is reserved — contact admin to claim it" }, 409);
      }
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const hash = await pbkdf2(password, salt);
      if (existing) {
        // admin-created promoter claims their account
        const upd = await db.prepare(`UPDATE users SET pw_salt=?, pw_hash=? WHERE username_lower=? AND pw_hash IS NULL`)
          .bind(salt, hash, lower).run();
        if (!upd.meta || upd.meta.changes === 0)
          return json({ error: "This username is taken — login instead" }, 409);
      } else {
        const generalCut = await globalPoolPercent(db);
        await db.prepare(
          `INSERT INTO users(username_lower,username,cut_percent,created_at,pw_salt,pw_hash) VALUES(?,?,?,?,?,?)`
        ).bind(lower, username, generalCut, Date.now(), salt, hash).run();
      }
      const cookie = await makePromoterSession(db, lower);
      const acctName = existing ? existing.username : username;
      // New promoter join -> BOT ONLY, never private or public
      // channel (Pobitra, 2026-12-28 gc-v52). Fresh signup + claim.
      const joinNotify = async () => {
        const country = (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "";
        const ci = countryInfo(country);
        await notifyBotOnly(db,
          `🆕 <b>New promoter joined!</b>\n\n` +
          `👤 <b>Username:</b> ${escHtml(acctName)}\n` +
          (existing ? `🏷️ <b>Type:</b> claimed admin-created account\n` : `🏷️ <b>Type:</b> new signup\n`) +
          (ci ? `🌍 <b>Country:</b> ${ci.flag} ${escHtml(ci.name)} (${ci.code})\n` : "") +
          (ip && ip !== "unknown" ? `🌐 <b>IP:</b> <code>${escHtml(ip)}</code>\n` : "") +
          `📱 <b>Device:</b> ${escHtml(deviceOfRequest(request))}\n` +
          `🕒 <b>Joined:</b> ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC\n\n` +
          `See Promoters in the GiftCash admin panel.`);
      };
      if (ctx && ctx.waitUntil) ctx.waitUntil(joinNotify()); else await joinNotify();
      const pl = await ensurePromoLink(db, { username: acctName, username_lower: lower, margin_percent: 50 });
      return json({ ok: true, username: acctName, link: pl.link, margin_percent: pl.margin_percent }, 200, { "set-cookie": cookie });
    }
    if (url.pathname === "/api/account/login" && request.method === "POST") {
      if (!(await rateLimit(db, `plogin:${ip}`, 20))) return json({ error: "Too many attempts — try again later" }, 429);
      const body = await request.json().catch(() => ({}));
      const username = cap(body.username || "", 64).trim();
      const password = String(body.password || "");
      const user = await db.prepare(`SELECT username, pw_salt, pw_hash, margin_percent FROM users WHERE username_lower=?`)
        .bind(username.toLowerCase()).first().catch(() => null);
      if (!user || !user.pw_hash)
        return json({ error: "No account with this username — create account first" }, 401);
      const calc = await pbkdf2(password, user.pw_salt);
      if (!timingSafeEqual(calc, user.pw_hash)) return json({ error: "Wrong password" }, 401);
      const cookie = await makePromoterSession(db, username.toLowerCase());
      const pl = await ensurePromoLink(db, { username: user.username, username_lower: username.toLowerCase(), margin_percent: user.margin_percent });
      return json({ ok: true, username: user.username, link: pl.link, margin_percent: pl.margin_percent }, 200, { "set-cookie": cookie });
    }
    if (url.pathname === "/api/account/logout" && request.method === "POST") {
      const cookie = request.headers.get("cookie") || "";
      const m = cookie.match(/(?:^|;\s*)gc_promoter=([^;]+)/);
      if (m) await db.prepare(`DELETE FROM promoter_sessions WHERE token_hash=?`)
        .bind(await sha256hex(m[1])).run().catch(() => {});
      return json({ ok: true }, 200, { "set-cookie": "gc_promoter=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
    }
    if (url.pathname === "/api/account/me" && request.method === "GET") {
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ account: null });
      const pl = await latestPromoLink(db, account.username_lower);
      return json({ account: { username: account.username, margin_percent: account.margin_percent,
                               link: pl ? pl.link : null } });
    }
    if (url.pathname === "/api/account/link" && request.method === "POST") {
      if (!(await rateLimit(db, `plink:${ip}`, 30))) return json({ error: "Too many requests — try again later" }, 429);
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ error: "Login to your promoter account first" }, 401);
      const body = await request.json().catch(() => ({}));
      const margin = Number(body.margin_percent);
      if (!Number.isFinite(margin) || margin < 0 || margin > PROMOTE_MARGIN_MAX)
        return json({ error: "Your cut must be 0-90% — the visitor must earn at least 10%. For 100% use My Link." }, 400);
      const existing = await allPromoLinks(db, account.username_lower);
      if (existing.length >= 5) return json({ error: "Max 5 promote links — delete one first, then generate a new link" }, 400);
      const pl = await makePromoLink(db, account.username_lower, margin, cap(body.name || "", 40));
      return json({ ok: true, link: pl.link, margin_percent: pl.margin_percent, name: pl.name });
    }

    if (url.pathname === "/api/account/link/delete" && request.method === "POST") {
      if (!(await rateLimit(db, `plinkdel:${ip}`, 30))) return json({ error: "Too many requests — try again later" }, 429);
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ error: "Login to your promoter account first" }, 401);
      const body = await request.json().catch(() => ({}));
      if (String(body.confirm || "") !== "DELETE") return json({ error: "Type DELETE to confirm" }, 400);
      const token = cap(body.token || "", 32).trim();
      if (!/^[a-f0-9]{16}$/.test(token)) return json({ error: "Link not found" }, 404);
      const row = await db.prepare(`SELECT token FROM promo_links WHERE token=? AND username_lower=? AND COALESCE(kind,'promote')='promote'`)
        .bind(token, account.username_lower).first().catch(() => null);
      if (!row) return json({ error: "Link not found" }, 404);
      await db.prepare(`DELETE FROM promo_links WHERE token=? AND username_lower=? AND COALESCE(kind,'promote')='promote'`)
        .bind(token, account.username_lower).run();
      return json({ ok: true });
    }
    if (url.pathname === "/api/account/ltc-address" && request.method === "POST") {
      if (!(await rateLimit(db, `ltcaddr:${ip}`, 30))) return json({ error: "Too many requests — try again later" }, 429);
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ error: "Login to your promoter account first" }, 401);
      const body = await request.json().catch(() => ({}));
      const addr = cap(body.ltc_address || "", 100).trim();
      if (addr && !validLtcAddress(addr)) return json({ error: "Enter a valid LTC (Litecoin) address" }, 400);
      await db.prepare(`UPDATE users SET ltc_address=? WHERE username_lower=?`).bind(addr || null, account.username_lower).run();
      return json({ ok: true, ltc_address: addr });
    }
    if (url.pathname === "/api/account/binance-uid" && request.method === "POST") {
      if (!(await rateLimit(db, `binuid:${ip}`, 30))) return json({ error: "Too many requests — try again later" }, 429);
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ error: "Login to your promoter account first" }, 401);
      const body = await request.json().catch(() => ({}));
      const uid = cap(body.binance_uid || "", 32).trim();
      if (uid && !validBinanceUid(uid)) return json({ error: "Enter a valid Binance Pay UID (numbers only)" }, 400);
      await db.prepare(`UPDATE users SET binance_uid=? WHERE username_lower=?`).bind(uid || null, account.username_lower).run();
      return json({ ok: true, binance_uid: uid });
    }
    if (url.pathname === "/api/account/change-password" && request.method === "POST") {
      if (!(await rateLimit(db, `chpw:${ip}`, 20))) return json({ error: "Too many attempts — try again later" }, 429);
      const account = await promoterFromCookie(request, db);
      if (!account) return json({ error: "Login to your promoter account first" }, 401);
      const body = await request.json().catch(() => ({}));
      const cur = String(body.current_password || ""), np = String(body.new_password || "");
      if (np.length < 8) return json({ error: "New password must be at least 8 characters" }, 400);
      const user = await db.prepare(`SELECT pw_salt, pw_hash FROM users WHERE username_lower=?`)
        .bind(account.username_lower).first().catch(() => null);
      if (!user || !user.pw_hash) return json({ error: "Account not found" }, 401);
      if (!timingSafeEqual(await pbkdf2(cur, user.pw_salt), user.pw_hash))
        return json({ error: "Current password is wrong" }, 401);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      await db.prepare(`UPDATE users SET pw_salt=?, pw_hash=? WHERE username_lower=?`)
        .bind(salt, await pbkdf2(np, salt), account.username_lower).run();
      // Other sessions die; this browser gets a fresh session.
      await db.prepare(`DELETE FROM promoter_sessions WHERE username_lower=?`).bind(account.username_lower).run().catch(() => {});
      const cookie = await makePromoterSession(db, account.username_lower);
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }
    if (url.pathname === "/api/withdraw" && request.method === "POST") {
      if (!(await rateLimit(db, `withdraw:${ip}`, 20))) return json({ error: "Too many requests — try again later" }, 429);
      const body = await request.json().catch(() => ({}));
      // No amount, no threshold: withdraw always sends the FULL balance.
      const method = body.method === "binance" ? "binance" : "ltc";
      const ltc = method === "ltc" ? cap(body.ltc_address || "", 100).trim() : "";
      const binanceUid = method === "binance" ? cap(body.binance_uid || "", 32).trim() : "";
      if (method === "ltc" && !validLtcAddress(ltc))
        return json({ error: "Enter a valid LTC (Litecoin) address" }, 400);
      if (method === "binance" && !validBinanceUid(binanceUid))
        return json({ error: "Enter a valid Binance Pay UID (numbers only)" }, 400);
      const destText = method === "binance" ? `🟡 <b>Binance Pay UID:</b> <code>${escHtml(binanceUid)}</code>` : `🏦 <b>LTC:</b> <code>${escHtml(ltc)}</code>`;
      const pTok = cap(body.p || "", 32).trim();
      if (pTok) {
        // Visitor cashout on an encrypted promoted link — no account needed,
        // balance is tied to this browser's visitor cookie.
        const promo = await promoFromToken(db, pTok);
        if (!promo) return json({ error: "This promoted link is not valid" }, 400);
        if (promo.kind === "own") return json({ error: "The promoter pays you manually on this link." }, 400);
        const vcm = (request.headers.get("cookie") || "").match(/(?:^|;\s*)gc_visitor=([a-f0-9]{12})/);
        const bodyVid = /^[a-f0-9]{12}$/.test(String(body.visitor_id || "")) ? String(body.visitor_id) : "";
        const vid12 = vcm ? vcm[1] : bodyVid;
        if (!vid12) return json({ error: "Open the promoted link in this browser first, then cash out" }, 400);
        const vb = await visitorBalance(db, pTok, vid12);
        const amount = vb.balance;
        const rules = await visitorRules(db);
        if (vb.pending > 0) return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409);
        if (coinsOf(amount) < rules.minCoins)
          return json({ error: `Minimum withdraw is ${rules.minCoins} coins — you have ${coinsOf(amount)} coins.` }, 400);
        const snap = method === "binance" ? { rate: null, ltc_amount: null } : await ltcRateInfo(db, amount);
        const vid = "w" + randToken(12);
        const s2key = `gc1_${pTok}_${vid12}`;
        try {
          await db.prepare(
            `INSERT INTO withdrawals(id,username_lower,username,amount,ltc_address,status,created_at,ltc_rate,ltc_amount,coins,method,binance_uid) VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?)`
          ).bind(vid, "v:" + s2key, `Visitor (via ${promo.username})`, amount, ltc, Date.now(), snap.rate || null, snap.ltc_amount || null, coinsOf(amount), method, binanceUid || null).run();
        } catch { return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409); }
        const vafter = await visitorBalance(db, pTok, vid12);
        const vnotify = async () => {
          const text = `💸 <b>Visitor withdraw request</b>\n\n🤝 <b>Via promoter:</b> ${escHtml(promo.username)}\n💰 <b>Amount:</b> $${amount.toFixed(2)} (${coinsOf(amount)} coins)` + (snap.ltc_amount ? `\n🪙 <b>Send:</b> ${snap.ltc_amount.toFixed(8)} LTC\n📈 <b>Rate:</b> $${snap.rate.toFixed(2)} / LTC` : "") + `\n${destText}\n\nCheck it in the GiftCash admin panel.`;
          await notifyPrivate(db, text);
        };
        if (ctx && ctx.waitUntil) ctx.waitUntil(vnotify()); else await vnotify();
        return json({ ok: true, id: vid, balance: vafter.balance, pending: vafter.pending, coins: coinsOf(vafter.balance), rate: snap.rate, ltc_amount: snap.ltc_amount, method });
      }
      const s1 = cap(body.s1 || "", 64).trim();
      const account = await promoterFromCookie(request, db);
      if (!account || (s1 && account.username_lower !== s1.toLowerCase())) {
        // Normal visitor (s1 link or direct): full own balance, cookie identity.
        const vcm = (request.headers.get("cookie") || "").match(/(?:^|;\s*)gc_visitor=([a-f0-9]{12})/);
        const bodyVid = /^[a-f0-9]{12}$/.test(String(body.visitor_id || "")) ? String(body.visitor_id) : "";
        const vid12 = vcm ? vcm[1] : bodyVid;
        if (!vid12) return json({ error: "Open GiftCash in this browser first, then cash out" }, 400);
        const identityKey = s1 ? `s:${s1.toLowerCase()}:${vid12}` : `d:${vid12}`;
        const vb = await identityBalance(db, identityKey);
        const rules = await visitorRules(db);
        if (vb.pending > 0) return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409);
        if (coinsOf(vb.balance) < rules.minCoins)
          return json({ error: `Minimum withdraw is ${rules.minCoins} coins — you have ${coinsOf(vb.balance)} coins.` }, 400);
        const snap = method === "binance" ? { rate: null, ltc_amount: null } : await ltcRateInfo(db, vb.balance);
        const vid = "w" + randToken(12);
        try {
          await db.prepare(
            `INSERT INTO withdrawals(id,username_lower,username,amount,ltc_address,status,created_at,ltc_rate,ltc_amount,coins,method,binance_uid) VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?)`
          ).bind(vid, "v:" + identityKey, s1 ? `Visitor (via ${s1})` : "Visitor", vb.balance, ltc, Date.now(), snap.rate || null, snap.ltc_amount || null, coinsOf(vb.balance), method, binanceUid || null).run();
        } catch { return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409); }
        const vafter = await identityBalance(db, identityKey);
        const inotify = async () => {
          const text = `💸 <b>Visitor withdraw request</b>\n\n🤝 <b>Via:</b> ${escHtml(s1 || "direct")}\n💰 <b>Amount:</b> $${vb.balance.toFixed(2)} (${coinsOf(vb.balance)} coins)` + (snap.ltc_amount ? `\n🪙 <b>Send:</b> ${snap.ltc_amount.toFixed(8)} LTC\n📈 <b>Rate:</b> $${snap.rate.toFixed(2)} / LTC` : "") + `\n${destText}\n\nCheck it in the GiftCash admin panel.`;
          await notifyPrivate(db, text);
        };
        if (ctx && ctx.waitUntil) ctx.waitUntil(inotify()); else await inotify();
        return json({ ok: true, id: vid, balance: vafter.balance, pending: vafter.pending, coins: coinsOf(vafter.balance), rate: snap.rate, ltc_amount: snap.ltc_amount, method });
      }
      const ownS1 = account.username;
      const bal = await promoterBalance(db, ownS1);
      if (!bal.registered)
        return json({ error: "This promoter name is not registered — ask admin for your promoter link" }, 400);
      let amount = bal.balance;
      if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
        amount = money(body.amount);
        // MAX button sends balance rounded to cents; that must mean the
        // exact full balance (sub-cent bonus earnings included), never
        // a cent more or less than the real balance.
        if (bal.balance > 0 && amount === money(bal.balance)) amount = bal.balance;
        if (!(amount > 0)) return json({ error: "Enter an amount above $0" }, 400);
        if (amount > bal.balance) return json({ error: `Amount is above your balance ($${bal.balance.toFixed(2)})` }, 400);
      }
      if (bal.pending > 0) return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409);
      if (amount <= 0)
        return json({ error: "No balance to withdraw yet — complete an offer first" }, 400);
      const snap = method === "binance" ? { rate: null, ltc_amount: null } : await ltcRateInfo(db, amount);
      const id = "w" + randToken(12);
      try {
        await db.prepare(
          `INSERT INTO withdrawals(id,username_lower,username,amount,ltc_address,status,created_at,ltc_rate,ltc_amount,coins,method,binance_uid) VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?)`
        ).bind(id, ownS1.toLowerCase(), bal.username, amount, ltc, Date.now(), snap.rate || null, snap.ltc_amount || null, coinsOf(amount), method, binanceUid || null).run();
      } catch { return json({ error: "A withdraw request is already pending — admin will check and pay." }, 409); }
      const after = await promoterBalance(db, ownS1);
      const notify = async () => {
        const text = `💸 <b>Withdraw request</b>\n\n👤 <b>Promoter:</b> ${escHtml(bal.username)}\n💰 <b>Amount:</b> $${amount.toFixed(2)}` + (snap.ltc_amount ? `\n🪙 <b>Send:</b> ${snap.ltc_amount.toFixed(8)} LTC\n📈 <b>Rate:</b> $${snap.rate.toFixed(2)} / LTC` : "") + `\n${destText}\n\nCheck it in the GiftCash admin panel.`;
        await notifyPrivate(db, text);
      };
      if (ctx && ctx.waitUntil) ctx.waitUntil(notify()); else await notify();
      return json({ ok: true, id, balance: after.balance, pending: after.pending, coins: coinsOf(after.balance), rate: snap.rate, ltc_amount: snap.ltc_amount, method });
    }

    if (url.pathname === "/api/admin-session" && request.method === "GET") {
      const pwHash = await getSetting(db, "pw_hash");
      if (!pwHash) return json({ setup_done: false, authed: false });
      return json({ setup_done: true, authed: await isAuthed(request, db) });
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
      const pwHash = await getSetting(db, "pw_hash");
      if (!pwHash) return json({ setup_done: false, authed: false });
      if (!(await isAuthed(request, db))) return json({ setup_done: true, authed: false });
      const secret = await getSetting(db, "postback_secret");
      // No source={source}: AdBlue has no {source} token, it arrived
      // literally as "{source}" in Telegram. ip={ip} stays — that is
      // the completing IP shown in the lead message.
      const tpl = "offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&ip={ip}&status={status}&unix={unix}&s1={s1}&s2={s2}&lead_id={lead_id}&click_id={click_id}&country_code={country_code}";
      const { results } = await db.prepare(
        `SELECT lead_id,offer_id,offer_name,payout,country_code,s1,s2,click_id,status,ip,visitor_key,credited,telegram_status,created_at,promoter_share,visitor_share,pool_amount,kind_snapshot
         FROM leads WHERE lead_id NOT LIKE '{%' AND COALESCE(offer_name,'') NOT LIKE '{%' ORDER BY created_at DESC LIMIT 100`
      ).all();
      // Full lead detail for admin: promoter, named link, split, click timeline.
      const leadDetails = await Promise.all((results || []).map(async (l) => {
        const sp = await splitForRow(db, l);
        const linkName = sp.promo ? (sp.promo.name || "") : "";
        let clickAt = null, clickOffer = "";
        if (l.visitor_key) {
          const ck = await db.prepare(
            `SELECT offer_name, created_at FROM clicks WHERE visitor_key=? AND created_at<=? ORDER BY created_at DESC LIMIT 1`
          ).bind(l.visitor_key, Number(l.created_at) || Date.now()).first().catch(() => null);
          if (ck) { clickAt = Number(ck.created_at) || null; clickOffer = cap(ck.offer_name || "", 120); }
        }
        return {
          lead_id: l.lead_id, offer_id: l.offer_id || "", offer_name: l.offer_name || "",
          payout: l.payout || "0", country_code: l.country_code || "",
          promoter: sp.kind === "admin" ? "Admin" : sp.user ? sp.user.username : (l.s1 || "Admin"), s1: l.s1 || "",
          link_name: linkName, source: sp.kind === "admin" ? "Admin / other source (full, no cut)" : sp.promo ? (linkName ? "Link: " + linkName : "Promoted link") : (l.s1 ? "Direct s1 link" : "Admin/direct"),
          margin_percent: sp.promo ? sp.margin : null,
          promoter_share: sp.promoterShare, visitor_share: sp.visitorShare,
          global_percent: sp.globalPercent ?? null, global_pool: sp.globalPool ?? sp.pool,
          bonus_percent: sp.bonusPercent || 0, bonus_amount: sp.bonusAmount || 0,
          promoter_total: sp.promoterShare, admin_share: sp.adminShare,
          public_amount: sp.publicAmount ?? sp.visitorShare,
          visitor_coins: coinsOf(sp.visitorShare),
          ip: cleanIp(l.ip), ip_masked: maskIp(l.ip), click_id: l.click_id || "", status: l.status || "",
          credited: Number(l.credited ?? 1) !== 0,
          telegram_status: l.telegram_status || "", created_at: Number(l.created_at) || 0,
          click_at: clickAt, click_offer: clickOffer,
          minutes_click_to_lead: clickAt ? Math.max(0, Math.round(((Number(l.created_at) || 0) - clickAt) / 60000)) : null,
        };
      }));
      const shieldLogRes = await db.prepare(
        `SELECT ip_hash, visitor_key, score, verdict, reasons, created_at FROM shield_attempts ORDER BY created_at DESC LIMIT 30`
      ).all().catch(() => ({ results: [] }));
      const shieldLog = (shieldLogRes.results || []).map(r => ({
        ip_ref: cap(r.ip_hash || "", 8), visitor: r.visitor_key ? "visitor" : "-",
        score: r.score === null || r.score === undefined ? null : Number(r.score),
        verdict: r.verdict || "-", reasons: r.reasons || "", created_at: Number(r.created_at) || 0,
      }));
      const pbAttemptsRes = await db.prepare(
        `SELECT result,http_status,lead_id,offer_name,payout,s1,ip,detail,created_at FROM postback_attempts ORDER BY created_at DESC, id DESC LIMIT 30`
      ).all().catch(() => ({ results: [] }));
      const postbackAttempts = (pbAttemptsRes.results || []).map(r => ({
        result: r.result || "", http_status: Number(r.http_status) || 0, lead_id: r.lead_id || "",
        offer_name: r.offer_name || "", payout: r.payout || "", s1: r.s1 || "", ip: r.ip || "",
        detail: r.detail || "", created_at: Number(r.created_at) || 0,
      }));
      const shieldCfgState = await shieldSettings(db);
      const presRes = await db.prepare(`SELECT kind,username,country,device,page,last_seen FROM presence WHERE last_seen>? ORDER BY last_seen DESC LIMIT 100`).bind(Date.now()-30*60*1000).all().catch(()=>({results:[]}));
      const presence = presRes.results||[];
      const usersRes = await db.prepare(
        `SELECT username, cut_percent, cut_override, pw_hash, created_at FROM users ORDER BY username_lower ASC`
      ).all().catch(() => ({ results: [] }));
      const statsRes = await db.prepare(
        `SELECT lower(s1) AS u, COUNT(*) AS c, COALESCE(SUM(CAST(payout AS REAL)),0) AS total FROM leads WHERE s1<>'' AND lead_id NOT LIKE '{%' AND COALESCE(credited,1)=1 GROUP BY lower(s1)`
      ).all().catch(() => ({ results: [] }));
      const totalsRow = await db.prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(CAST(payout AS REAL)),0) AS total FROM leads WHERE lead_id NOT LIKE '{%' AND COALESCE(credited,1)=1`
      ).first().catch(() => null);
      const stats = {};
      for (const r of statsRes.results || []) stats[r.u] = { leads: Number(r.c) || 0, total_payout: Number(r.total) || 0 };
      const wdRes = await db.prepare(
        `SELECT id,username,amount,ltc_address,status,created_at,decided_at,ltc_rate,ltc_amount,coins,method,binance_uid FROM withdrawals ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 50`
      ).all().catch(() => ({ results: [] }));
      const withdrawals = wdRes.results || [];
      const globalCut = await globalPoolPercent(db);
      const users = await Promise.all((usersRes.results || []).map(async (u) => {
        const [b, pl] = await Promise.all([promoterStats(db, u.username), latestPromoLink(db, String(u.username).toLowerCase())]);
        return {
          username: u.username, joined_at: Number(u.created_at) || 0, cut_percent: (u.cut_override !== null && u.cut_override !== undefined) ? effectivePoolPercent(u.cut_override) : globalCut, cut_override: u.cut_override ?? null, is_override: u.cut_override !== null && u.cut_override !== undefined, has_account: !!u.pw_hash,
          promo_link: pl ? pl.link : null, margin_percent: pl ? pl.margin_percent : null,
          leads: stats[String(u.username).toLowerCase()]?.leads || 0,
          total_payout: stats[String(u.username).toLowerCase()]?.total_payout || 0,
          earned: b.earned, balance: b.balance, pending: b.pending, own_earned: b.ownEarned, promote_earned: b.promoteEarned, own_leads: b.ownLeads, promote_leads: b.promoteLeads,
        };
      }));
      return json({
        setup_done: true, authed: true,
        bot_token_set: !!(await getSetting(db, "bot_token")),
        bot_token_masked: maskToken(await getSetting(db, "bot_token")),
        chat_id: (await getSetting(db, "chat_id")) || "",
        channel_id: (await getSetting(db, "channel_id")) || "",
        public_channel_id: (await getSetting(db, "public_channel_id")) || "",
        send_to_chat: (await getSetting(db, "send_to_chat")) !== "0",
        send_to_channel: (await getSetting(db, "send_to_channel")) !== "0",
        send_to_public_channel: (await getSetting(db, "send_to_public_channel")) !== "0",
        cut_percent: await globalPoolPercent(db), admin_keep_percent: 100 - (await globalPoolPercent(db)),
        offer_link: (await getSetting(db, "offer_link")) || "",
        adblue_user_id: (await getSetting(db, "adblue_user_id")) || "",
        adblue_key_set: !!(await getSetting(db, "adblue_api_key")),
        adblue_key_masked: maskToken(await getSetting(db, "adblue_api_key")),
        progress_goal: parseGoal(await getSetting(db, "progress_goal")),
        visitor_min_coins: (await visitorRules(db)).minCoins,
        visitor_max_offers: (await visitorRules(db)).maxOffers,
        ltc_margin_percent: (await visitorRules(db)).ltcMargin,
        total_leads: totalsRow ? Number(totalsRow.c) || 0 : 0,
        total_payout: totalsRow ? Number(totalsRow.total) || 0 : 0,
        postback_url: `https://giftcash.fun/postback?secret=${secret}&${tpl}`,
        secret_masked: maskToken(secret),
        secret_prev_masked: maskToken(await getSetting(db, "postback_secret_prev")),
        secret_prev_active: !!(await getSetting(db, "postback_secret_prev")),
        secret_changed_at: Number(await getSetting(db, "postback_secret_changed_at")) || 0,
        users,
        withdrawals,
        pending_withdrawals: withdrawals.filter((w) => w.status === "pending").length,
        leads: leadDetails,
        shield_log: shieldLog,
        postback_attempts: postbackAttempts,
        shield_tz_block: shieldCfgState.tzBlock,
        shield_warn_score: shieldCfgState.warnScore,
        shield_block_score: shieldCfgState.blockScore,
        presence,
        click_stats: await clickStats(db),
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
      await setSetting(db, "postback_secret_changed_at", String(Date.now()));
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

      if (url.pathname === "/api/offers/boost" && request.method === "POST") {
        const key = cap(body.key || "", 120).trim();
        if (!key) return json({ error: "Offer key required" }, 400);
        let list = await getBoosted(db);
        if (body.action === "boost") {
          if (!list.some(b => b.key === key)) list.push({ key, name: cap(body.name || "", 200) });
          if (list.length > 20) return json({ error: "Max 20 boosted offers" }, 400);
        } else if (body.action === "unboost") list = list.filter(b => b.key !== key);
        else if (body.action === "move") {
          const i = list.findIndex(b => b.key === key), j = i + (Number(body.dir) < 0 ? -1 : 1);
          if (i >= 0 && j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
        } else return json({ error: "Unknown action" }, 400);
        await setSetting(db, "boosted_offers", JSON.stringify(list));
        return json({ ok: true, boosted: list });
      }
      if (url.pathname === "/api/settings" && request.method === "POST") {
        const token = cap(body.bot_token || "", 200).trim();
        const chatId = cap(body.chat_id || "", 64).trim();
        const channelId = cap(body.channel_id || "", 64).trim();
        const publicChannelId = cap(body.public_channel_id || "", 64).trim();
        if (token) {
          if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return json({ error: "Bot token format is not valid" }, 400);
          await setSetting(db, "bot_token", token);
        }
        if (chatId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId)) return json({ error: "Chat ID format is not valid" }, 400);
        if (channelId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(channelId)) return json({ error: "Private admin channel ID format is not valid" }, 400);
        if (publicChannelId && !/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(publicChannelId)) return json({ error: "Public channel ID format is not valid" }, 400);
        let cutPercent = null;
        if (body.cut_percent !== undefined && body.cut_percent !== null && body.cut_percent !== "") {
          cutPercent = Number(body.cut_percent);
          if (!Number.isFinite(cutPercent) || cutPercent < 1 || cutPercent > 100)
            return json({ error: "Promoter % must be between 1 and 100" }, 400);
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
        let visitorMinCoins = null, visitorMaxOffers = null, ltcMargin = null;
        if (body.visitor_min_coins !== undefined && body.visitor_min_coins !== null && body.visitor_min_coins !== "") {
          visitorMinCoins = Number(body.visitor_min_coins);
          if (!Number.isInteger(visitorMinCoins) || visitorMinCoins < 0 || visitorMinCoins > 1000000)
            return json({ error: "Minimum withdraw coins must be a whole number 0–1000000" }, 400);
        }
        if (body.visitor_max_offers !== undefined && body.visitor_max_offers !== null && body.visitor_max_offers !== "") {
          visitorMaxOffers = Number(body.visitor_max_offers);
          if (!Number.isInteger(visitorMaxOffers) || visitorMaxOffers < 1 || visitorMaxOffers > 10)
            return json({ error: "Max offers per visitor must be a whole number 1–10" }, 400);
        }
        if (body.ltc_margin_percent !== undefined && body.ltc_margin_percent !== null && body.ltc_margin_percent !== "") {
          ltcMargin = Number(body.ltc_margin_percent);
          if (!Number.isFinite(ltcMargin) || ltcMargin < 0 || ltcMargin > 20)
            return json({ error: "LTC margin % must be between 0 and 20" }, 400);
        }
        let shieldTzBlock = null, shieldWarn = null, shieldBlock = null;
        if (body.shield_tz_block !== undefined) shieldTzBlock = body.shield_tz_block === true || body.shield_tz_block === "1" ? "1" : "0";
        if (body.shield_warn_score !== undefined && body.shield_warn_score !== null && body.shield_warn_score !== "") {
          shieldWarn = Number(body.shield_warn_score);
          if (!Number.isInteger(shieldWarn) || shieldWarn < 1 || shieldWarn > 100)
            return json({ error: "Shield warn score must be a whole number 1–100" }, 400);
        }
        if (body.shield_block_score !== undefined && body.shield_block_score !== null && body.shield_block_score !== "") {
          shieldBlock = Number(body.shield_block_score);
          if (!Number.isInteger(shieldBlock) || shieldBlock < 1 || shieldBlock > 200)
            return json({ error: "Shield block score must be a whole number 1–200" }, 400);
        }
        let progressGoal = null;
        if (body.progress_goal !== undefined && body.progress_goal !== null && body.progress_goal !== "") {
          progressGoal = Number(body.progress_goal);
          if (!Number.isInteger(progressGoal) || progressGoal < 1 || progressGoal > 100)
            return json({ error: "Progress goal must be a whole number between 1 and 100" }, 400);
        }
        await setSetting(db, "chat_id", chatId);
        await setSetting(db, "channel_id", channelId);
        await setSetting(db, "public_channel_id", publicChannelId);
        await setSetting(db, "send_to_chat", body.send_to_chat === false ? "0" : "1");
        await setSetting(db, "send_to_channel", body.send_to_channel === false ? "0" : "1");
        await setSetting(db, "send_to_public_channel", body.send_to_public_channel === false ? "0" : "1");
        if (cutPercent !== null) await setSetting(db, "cut_percent", String(cutPercent));
        if (offerLink !== null) await setSetting(db, "offer_link", offerLink);
        if (adblueUserId !== null) await setSetting(db, "adblue_user_id", adblueUserId);
        if (adblueApiKey) await setSetting(db, "adblue_api_key", adblueApiKey);
        if (progressGoal !== null) await setSetting(db, "progress_goal", String(progressGoal));
        if (visitorMinCoins !== null) await setSetting(db, "visitor_min_coins", String(visitorMinCoins));
        if (visitorMaxOffers !== null) await setSetting(db, "visitor_max_offers", String(visitorMaxOffers));
        if (ltcMargin !== null) await setSetting(db, "ltc_margin_percent", String(ltcMargin));
        if (shieldTzBlock !== null) await setSetting(db, "shield_tz_block", shieldTzBlock);
        if (shieldWarn !== null) await setSetting(db, "shield_warn_score", String(shieldWarn));
        if (shieldBlock !== null) await setSetting(db, "shield_block_score", String(shieldBlock));
        return json({ ok: true });
      }
      if (url.pathname === "/api/users" && request.method === "POST") {
        const username = cap(body.username || "", 64).trim();
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(username))
          return json({ error: "Username can use letters, numbers, _ . - only" }, 400);
        // cut_percent null/blank = no override, global Admin margin applies.
        // A number = per-user override (promoter gets that % of gross).
        let cut = null;
        if (body.cut_percent !== undefined && body.cut_percent !== null && body.cut_percent !== "") {
          cut = Number(body.cut_percent);
          if (!Number.isFinite(cut) || cut < 1 || cut > 100)
            return json({ error: "Promoter % must be between 1 and 100, or blank for global" }, 400);
        }
        const mirror = cut === null ? await globalPoolPercent(db) : cut;
        await db.prepare(
          `INSERT INTO users(username_lower,username,cut_percent,created_at,cut_override) VALUES(?,?,?,?,?)
           ON CONFLICT(username_lower) DO UPDATE SET username=excluded.username, cut_percent=excluded.cut_percent, cut_override=excluded.cut_override`
        ).bind(username.toLowerCase(), username, mirror, Date.now(), cut).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/users/delete" && request.method === "POST") {
        const username = cap(body.username || "", 64).trim();
        await db.prepare(`DELETE FROM promoter_sessions WHERE username_lower=?`).bind(username.toLowerCase()).run().catch(() => {});
        await db.prepare(`DELETE FROM promo_links WHERE username_lower=?`).bind(username.toLowerCase()).run().catch(() => {});
        await db.prepare(`DELETE FROM users WHERE username_lower=?`).bind(username.toLowerCase()).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/test" && request.method === "POST") {
        // Test goes to Pobitra's bot chat ONLY (gc-v49): neither channel
        // gets tests — the private one would leak cut % to moderators
        // for no reason, the public one gets public leads only.
        const botToken = await getSetting(db, "bot_token");
        const chatId = await getSetting(db, "chat_id");
        const privateId = await getSetting(db, "channel_id");
        const publicId = await getSetting(db, "public_channel_id");
        if (!botToken || !chatId || (await getSetting(db, "send_to_chat")) === "0")
          return json({ error: "Save the bot token and your chat ID first (tests go to your bot only, never the channels)" }, 400);
        const cutPercent = await globalPoolPercent(db);
        const privateOn = (await getSetting(db, "send_to_channel")) !== "0" && !!privateId;
        const publicOn = (await getSetting(db, "send_to_public_channel")) !== "0" && !!publicId;
        const testText = "✅ <b>GiftCash test</b>\nAll good — full lead detail arrives here in your bot." +
          (cutPercent ? `\n✂️ <b>Admin keeps ${100 - cutPercent}% · Promoter gets ${cutPercent}%</b> — a $1.00 lead shows $${displayPayout("1.00", cutPercent)}.` : "") +
          `\n🔒 <b>Private admin channel:</b> ${privateOn ? "on — full detail, joins and cashouts" : "off / no channel ID saved"}` +
          `\n📣 <b>Public channel:</b> ${publicOn ? "on — public lead format only (username, offer, country, reward, time)" : "off / no channel ID saved"}`;
        const results = {};
        try { await sendTelegram(botToken, chatId, testText); results.chat = "sent"; }
        catch (e) { results.chat = "failed: " + cap(e.message, 120); }
        results.private_channel = "skipped (tests go to bot only)";
        results.public_channel = "skipped (tests go to bot only)";
        results.channel = results.public_channel;
        const anyOk = results.chat === "sent";
        return json({ ok: anyOk, results, error: anyOk ? undefined : "Telegram error: " + results.chat }, anyOk ? 200 : 502);
      }
      if (url.pathname === "/api/withdrawals/decide" && request.method === "POST") {
        const id = cap(body.id || "", 64);
        const action = body.action === "paid" ? "paid" : body.action === "rejected" ? "rejected" : "";
        if (!id || !action) return json({ error: "Invalid request" }, 400);
        const row = await db.prepare(`SELECT id, status FROM withdrawals WHERE id=?`).bind(id).first().catch(() => null);
        if (!row) return json({ error: "Withdraw request not found" }, 404);
        if (row.status !== "pending") return json({ error: "Already " + row.status }, 409);
        const dec = await db.prepare(`UPDATE withdrawals SET status=?, decided_at=? WHERE id=? AND status='pending'`)
          .bind(action, Date.now(), id).run();
        if (dec && dec.meta && dec.meta.changes === 0)
          return json({ error: "Already decided" }, 409);
        return json({ ok: true, status: action });
      }
      if (url.pathname === "/api/regen" && request.method === "POST") {
        // Accidental-click guard: server also requires typed confirm, so a
        // stray click (or stray request) can never rotate the secret.
        if (String(body.confirm || "") !== "CHANGE")
          return json({ error: "Type CHANGE to confirm secret rotation" }, 400);
        // Keep the old secret as previous: postback accepts BOTH, so
        // rotating never breaks leads until the panel URL is updated.
        const cur = await getSetting(db, "postback_secret");
        if (cur) await setSetting(db, "postback_secret_prev", cur);
        await setSetting(db, "postback_secret", randToken(24));
        await setSetting(db, "postback_secret_changed_at", String(Date.now()));
        return json({ ok: true });
      }
      if (url.pathname === "/api/regen/revoke-prev" && request.method === "POST") {
        if (String(body.confirm || "") !== "REVOKE")
          return json({ error: "Type REVOKE to confirm" }, 400);
        await setSetting(db, "postback_secret_prev", "");
        return json({ ok: true });
      }
      if (url.pathname === "/api/test-postback" && request.method === "POST") {
        // Internal proof: endpoint + secret + Telegram path, marked test.
        // No lead row, no balance, no ticker.
        await logPostbackAttempt(db, "test_ok", 200,
          { lead_id: "admin-test", offer_name: "Admin test postback", payout: "0", s1: "" },
          ip, "Admin test — no credit");
        const botToken = await getSetting(db, "bot_token");
        const chatId = await getSetting(db, "chat_id");
        let tg = "not_configured";
        if (botToken && chatId) {
          try { await sendTelegram(botToken, chatId, "✅ <b>GiftCash test postback</b>\nEndpoint + secret + Telegram OK. This is a test — no lead, no credit."); tg = "sent"; }
          catch (e) { tg = "failed: " + cap(e.message, 80); }
        }
        return json({ ok: true, telegram: tg });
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
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "origin",
      "content-security-policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; img-src https: data:; base-uri 'none'; form-action 'self'",
    };
    let shortPromoToken = "";
    const shortMatch = url.pathname.match(/^\/p\/([A-Za-z0-9]{6,8})$/);
    if (shortMatch) {
      const row = await db.prepare(`SELECT token FROM promo_links WHERE short_code=?`)
        .bind(shortMatch[1]).first().catch(() => null);
      if (row) shortPromoToken = row.token;
    }
    if (url.pathname === "/" || url.pathname === "/index.html" || shortPromoToken) {
      const pTok = shortPromoToken || cap(url.searchParams.get("p") || "", 32);
      const [account, promo] = await Promise.all([
        promoterFromCookie(request, db),
        pTok ? promoFromToken(db, pTok) : Promise.resolve(null),
      ]);
      const visitorMode = !!promo;
      let s1 = cap(url.searchParams.get("s1") || "", 64);
      let s2 = cap(url.searchParams.get("s2") || "", 64);
      let visitorId = "", setVisitorCookie = "";
      const vcm = (request.headers.get("cookie") || "").match(/(?:^|;\s*)gc_visitor=([a-f0-9]{12})/);
      visitorId = vcm ? vcm[1] : hexToken(6);
      if (!vcm) setVisitorCookie = `gc_visitor=${visitorId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`;
      if (visitorMode) {
        s1 = promo.username; // internal only — never rendered in visitor mode
      } else if (!s1 && account) {
        s1 = account.username; // promoter's own page via login, no username in URL
      }
      const ownPage = !visitorMode && !!account && !!s1 && account.username_lower === s1.toLowerCase();
      // Direct visitor (no promoter link, no account): gate — offers not shown.
      const gate = !visitorMode && !account && !s1;
      const identityKey = visitorMode ? `p:${promo.token}:${visitorId}`
        : ownPage ? null : (s1 ? `s:${s1.toLowerCase()}:${visitorId}` : `d:${visitorId}`);
      const visitorCountry = (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "";
      const presP = recordPresence(db, ownPage ? "promoter:"+account.username_lower : "visitor:"+visitorId,
        ownPage ? "promoter" : "visitor", ownPage ? account.username : (visitorMode ? promo.username : ""),
        visitorCountry, deviceOfRequest(request),
        ownPage ? "Promoter dashboard" : visitorMode ? (promo.kind==="own" ? "My Link offers" : "Promote link offers") : gate ? "Gate" : "Offers");
      if (ctx && ctx.waitUntil) ctx.waitUntil(presP); else await presP;
      if (gate) {
        // Direct visitor: no offers/balance queries, but the live ticker
        // shows on the gate too (real leads + paid withdrawals).
        const ticker = await liveLeads(db);
        const headers = setVisitorCookie ? { ...htmlHeaders, "set-cookie": setVisitorCookie } : htmlHeaders;
        return new Response(landingPage("", "", { gate: true, visitorId, country: visitorCountry, ticker }), { headers });
      }
      let cutUser = visitorMode ? promo : ownPage ? account : null;
      if (!cutUser && s1) {
        cutUser = await db.prepare(`SELECT username, cut_percent, cut_override FROM users WHERE username_lower=?`)
          .bind(s1.toLowerCase()).first().catch(() => null);
      }
      // Pool % = per-user override, else global Admin margin (default
      // promoter 30 / Admin 70). My Link shows 100% of that pool.
      // Offer prices are PUBLIC: global pool only, bonus never shown.
      let cutPercent = await publicPoolPercentFor(db, cutUser);
      const poolPercent = cutPercent;
      if (visitorMode && promo.kind !== "own") {
        cutPercent = poolPercent * (100 - promo.margin_percent) / 100;
      }
      const feedS1 = visitorMode ? `gc_${promo.token}` : s1;
      const feedS2 = visitorMode ? visitorId : ownPage ? "promoter_self" : visitorId;
      // AdBlue fetch, progress/balance, ticker, history and links all run in
      // parallel — render waits for the slowest one, not the sum of all.
      const feedPromise = (async () => {
        if (ownPage) return { configured: true, offers: [] }; // promoter page: never load offers
        if (await rateLimit(db, `feed:${ip}`, 60)) {
          return fetchAdblueOffers(db, {
            s1: feedS1, s2: feedS2,
            ip: request.headers.get("cf-connecting-ip") || "",
            ua: cap(request.headers.get("user-agent") || "", 300),
          }, ctx);
        }
        const [uid, key] = await Promise.all([getSetting(db, "adblue_user_id"), getSetting(db, "adblue_api_key")]);
        return { configured: !!(uid && key), offers: [] };
      })();
      const [feed, progress, ticker, history, ownLink, promoLinks, myOwnLink] = await Promise.all([
        feedPromise,
        ownPage ? userProgress(db, account.username)
          : userProgress(db, "", { token: visitorMode ? promo.token : "", visitorId, identityKey }),
        liveLeads(db),
        ownPage ? promoterHistory(db, account.username) : Promise.resolve([]),
        ownPage ? ensurePromoLink(db, account) : Promise.resolve(null),
        ownPage ? allPromoLinks(db, account.username_lower) : Promise.resolve([]),
        ownPage ? ensureOwnLink(db, account) : Promise.resolve(null),
      ]);
      feed.offers = applyBoost(feed.offers, await getBoosted(db));
      const ipCompleted = visitorMode && (await creditedCountForIp(db, ip)) >= IP_COMPLETED_LIMIT;
      const offersLocked = !ownPage && (!!progress.locked || ipCompleted);
      if (offersLocked) {
        for (const o of feed.offers) o.goLink = "";
      } else if (feed.offers.length) {
        const goLinks = await makeProtectedLinks(db, feed.offers, feedS1, identityKey);
        feed.offers.forEach((o, i) => { o.goLink = goLinks[i] || ""; });
      }
      let offerUrl = ownPage || feed.offers.length || offersLocked ? "" : buildOfferUrl(await getSetting(db, "offer_link"), feedS1, feedS2);
      if (offerUrl) offerUrl = await makeProtectedLink(db, offerUrl, "Offers", feedS1, identityKey);
      const headers = setVisitorCookie ? { ...htmlHeaders, "set-cookie": setVisitorCookie } : htmlHeaders;
      return new Response(landingPage(s1, s2, { offers: feed.offers, configured: feed.configured, offerUrl, cutPercent, progress, ticker, country: visitorCountry, account, visitorMode, promoToken: visitorMode ? promo.token : "", marginPercent: account ? parsePromoteMargin(account.margin_percent) : 50, promoLink: ownLink ? ownLink.link : "", ownPage, gate, visitorId, history, promoLinks, myLink: myOwnLink ? myOwnLink.link : "", adminCut: poolPercent, promoKind: visitorMode ? promo.kind : "promote", ipCompleted }), { headers });
    }
    if (url.pathname.startsWith("/p/")) {
      const token = cap(url.pathname.slice(3), 64);
      if (!(await rateLimit(db, `shield:${ip}`, 60))) return new Response("rate limited", { status: 429 });
      let row = null;
      if (/^[A-Za-z0-9_-]{8,64}$/.test(token))
        row = await db.prepare(`SELECT link, offer_name, created_at, visitor_key FROM clicks WHERE token=?`).bind(token).first().catch(() => null);
      const fresh = row && Date.now() - Number(row.created_at || 0) < 30 * 24 * 3600 * 1000;
      if (!fresh) return new Response(shieldExpiredPage(), { status: 410, headers: htmlHeaders });
      const visitorCountry = (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "";
      return new Response(shieldPage({ token, name: row.offer_name || "Offer", country: visitorCountry }), { headers: htmlHeaders });
    }
    return new Response("not found", { status: 404, headers: { "x-content-type-options": "nosniff" } });
}
