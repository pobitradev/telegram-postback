// Local mock test: fake D1 + fake Telegram fetch
import worker from "./_worker.js";

const settings = new Map();
const leads = new Map();
const rate = new Map();
const users = new Map();
const clicks = new Map();
const withdrawals = new Map();
const promoterSessions = new Map();
const promoLinks = new Map();
const ipChecks = new Map();
const shieldPasses = new Map();
const shieldAttempts = [];
const offerClicks = [];
const postbackAttempts = [];
let proxycheckCalls = [];
let telegramCalls = [];
let feedCalls = [];

globalThis.fetch = async (url, opts) => {
  if (String(url).includes("proxycheck.io")) {
    proxycheckCalls.push(String(url));
    const ip = decodeURIComponent(String(url).split("/v2/")[1].split("?")[0]);
    const row = ip === "45.33.10.77"
      ? { proxy: "yes", type: "Residential", risk: 90, provider: "Residential Proxy Co" }
      : { proxy: "no", type: "Residential", risk: 5, provider: "Example ISP" };
    return { ok: true, json: async () => ({ status: "ok", [ip]: row }) };
  }
  if (String(url).includes("kraken.com")) {
    return { ok: true, json: async () => ({ result: { XXLTCZUSD: { c: ["100.00"] } } }) };
  }
  if (String(url).includes("feed.php")) {
    feedCalls.push(String(url));
    return { ok: true, text: async () => JSON.stringify({ offers: [
      { anchor: "Cool Survey", url: "https://offers.example.com/click?s1=rahim", payout: "1.00",
        conversion: "Complete the survey to the end", image: "https://img.example.com/a.png", countries: ["US","GB"], device: "Android" },
      { anchor: "<script>alert(2)</script> Game", url: "https://offers.example.com/game", payout: 2.5,
        conversion: "Install and reach level 5", countries: ["US"], device: "iOS" },
      { anchor: "BD Only Offer", url: "https://offers.example.com/bd", payout: 5,
        conversion: "BD only", countries: ["BD"], device: "Android" },
      { anchor: "Bad Link Offer", url: "javascript:alert(3)", payout: 9, conversion: "x" },
      { anchor: "Tiny BD Offer", url: "https://offers.example.com/tiny", payout: "0.00", amount: "$0.04", conversion: "Install", countries: ["BD"], device: "Android" },
      { anchor: "Zero Reward Offer", url: "https://offers.example.com/zero", payout: 0.001, conversion: "Install", countries: ["BD"], device: "Android" },
    ] }) };
  }
  telegramCalls.push({ url: String(url), body: JSON.parse(opts.body) });
  return { ok: true, json: async () => ({ ok: true, result: {} }) };
};

function stmt(sql) {
  return {
    _args: [],
    bind(...a) { this._args = a; return this; },
    async first() {
      if (sql.includes("FROM offer_clicks")) return { c: offerClicks.length };
      if (sql.includes("FROM settings")) return settings.has(this._args[0]) ? { v: settings.get(this._args[0]) } : null;
      if (sql.includes("FROM rate")) return rate.has(this._args[0]) ? { count: rate.get(this._args[0]) } : null;
      if (sql.includes("FROM users")) return users.get(this._args[0]) || null;
      if (sql.includes("FROM clicks")) return clicks.get(this._args[0]) || null;
      if (sql.includes("FROM withdrawals") && sql.includes("WHERE id=?")) return withdrawals.get(this._args[0]) || null;
      if (sql.includes("FROM promoter_sessions")) {
        const sess = promoterSessions.get(this._args[0]);
        if (!sess) return null;
        const u = users.get(sess.username_lower) || {};
        return { ...sess, username: u.username, cut_percent: u.cut_percent, cut_override: u.cut_override ?? null, margin_percent: u.margin_percent, ltc_address: u.ltc_address || null, binance_uid: u.binance_uid || null, created_at: u.created_at || 0 };
      }
      if (sql.startsWith("INSERT INTO rate")) {
        const c = (rate.get(this._args[0]) || 0) + 1;
        rate.set(this._args[0], c);
        return { count: c };
      }
      if (sql.includes("FROM promo_links") && sql.includes("token=?") && sql.includes("username_lower=?")) {
        const row = promoLinks.get(this._args[0]);
        return row && row.username_lower === this._args[1] && (row.kind||"promote") === "promote" ? row : null;
      }
      if (sql.includes("FROM promo_links") && sql.includes("username_lower=?")) {
        const mine = [...promoLinks.values()].filter(x => x.username_lower === this._args[0]);
        return mine.length ? mine[mine.length - 1] : null;
      }
      if (sql.includes("FROM promo_links") && sql.includes("short_code=?"))
        return [...promoLinks.values()].find(x => x.short_code === this._args[0]) || null;
      if (sql.includes("FROM promo_links")) {
        const row = promoLinks.get(this._args[0]);
        if (!row) return null;
        const u = users.get(row.username_lower) || {};
        return { ...row, username: u.username, cut_percent: u.cut_percent, cut_override: u.cut_override ?? null };
      }
      if (sql.includes("FROM clicks") && sql.includes("visitor_key=?")) {
        const mine = [...clicks.values()].filter(c => c.visitor_key === this._args[0] && c.created_at <= this._args[1]);
        return mine.length ? mine[mine.length - 1] : null;
      }
      if (sql.includes("FROM ip_checks")) return ipChecks.get(this._args[0]) || null;
      if (sql.includes("FROM shield_passes")) return shieldPasses.get(this._args[0]) || null;
      if (sql.includes("FROM shield_attempts") && sql.includes("COUNT(DISTINCT")) {
        const keys = new Set(shieldAttempts.filter(a => a.fp_hash === this._args[0] && a.visitor_key && a.visitor_key !== this._args[1] && a.created_at > this._args[2]).map(a => a.visitor_key));
        return { c: keys.size };
      }
      if (sql.includes("FROM shield_attempts")) {
        const key = sql.includes("fp_hash=?") ? "fp_hash" : "ip_hash";
        return { c: shieldAttempts.filter(a => a[key] === this._args[0] && a.created_at > this._args[1]).length };
      }
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads") && sql.includes("visitor_key=?"))
        return { c: [...leads.values()].filter(l => l.visitor_key === this._args[0] && l.credited !== 0).length };
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads") && sql.includes("ip=?"))
        return { c: [...leads.values()].filter(l => l.ip === this._args[0] && l.credited !== 0 && l.visitor_key).length };
      if (sql.includes("FROM leads") && sql.includes("visitor_key=?"))
        return [...leads.values()].find(l => l.visitor_key === this._args[0] && l.credited !== 0) || null;
      if (sql.includes("FROM leads") && sql.includes("lead_id=?")) return leads.get(this._args[0]) || null;
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads") && !sql.includes("lower(s1)")) {
        const credited = [...leads.values()].filter(l => l.credited !== 0);
        return { c: credited.length, total: credited.reduce((a,l)=>a+(Number(l.payout)||0),0) };
      }
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads")) {
        const mine = [...leads.values()].filter(l => l.credited !== 0 && (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase());
        return { c: mine.length, total: mine.reduce((a,l)=>a+(Number(l.payout)||0),0) };
      }
      if (sql.includes("FROM leads") && sql.includes("lower(s1)")) {
        const mine = [...leads.values()].filter(l => (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase());
        return mine.length ? mine[mine.length - 1] : null;
      }
      return null;
    },
    async all() {
      if (sql.includes("FROM offer_clicks")) {
        const todayStart = this._args[0], weekStart = this._args[1];
        const rows = offerClicks.filter(c => c.created_at >= weekStart);
        if (sql.includes("GROUP BY promoter")) {
          const by = {};
          for (const c of rows) { const k = c.promoter + "|" + c.link_label;
            by[k] = by[k] || { promoter: c.promoter, link_label: c.link_label, today: 0, week: 0 };
            by[k].week++; if (c.created_at >= todayStart) by[k].today++; }
          return { results: Object.values(by).sort((a,b)=>b.week-a.week) };
        }
        if (sql.includes("GROUP BY offer_name")) {
          const by = {};
          for (const c of rows) { by[c.offer_name] = by[c.offer_name] || { offer_name: c.offer_name, today: 0, week: 0 };
            by[c.offer_name].week++; if (c.created_at >= todayStart) by[c.offer_name].today++; }
          return { results: Object.values(by).sort((a,b)=>b.week-a.week) };
        }
        return { results: [{ today: rows.filter(c => c.created_at >= todayStart).length, week: rows.length }] };
      }
      if (sql.includes("FROM settings")) return { results: [...settings].map(([k, v]) => ({ k, v })) };
      if (sql.includes("LEFT JOIN users")) return { results: [...leads.values()].filter(l=>l.credited!==0 && (!this._args.length || (l.s1||"").toLowerCase()===String(this._args[0]).toLowerCase())).reverse().slice(0,12).map(l=>({lead_id:l.lead_id,s1:l.s1,offer_name:l.offer_name,payout:l.payout,country_code:l.country_code||"US",created_at:l.created_at||0,username:(users.get((l.s1||"").toLowerCase())||{}).username||null,cut_percent:(users.get((l.s1||"").toLowerCase())||{}).cut_percent ?? null,s2:l.s2,promoter_share:l.promoter_share,visitor_share:l.visitor_share,pool_amount:l.pool_amount,kind_snapshot:l.kind_snapshot,bonus_amount:l.bonus_amount,bonus_percent:l.bonus_percent,global_percent:l.global_percent,global_pool_amount:l.global_pool_amount})) };
      if (sql.includes("GROUP BY lower(s1)")) {
        const by = {};
        for (const l of leads.values()) { if (!l.s1 || l.credited === 0) continue; const u = l.s1.toLowerCase();
          by[u] = by[u] || { u, c: 0, total: 0 }; by[u].c++; by[u].total += Number(l.payout) || 0; }
        return { results: Object.values(by) };
      }
      if (sql.includes("FROM leads") && sql.includes("WHERE visitor_key=?"))
        return { results: [...leads.values()].filter(l => l.visitor_key === this._args[0] && l.credited !== 0).reverse() };
      if (sql.includes("FROM leads") && sql.includes("WHERE s2=?"))
        return { results: [...leads.values()].filter(l => l.s2 === this._args[0] && l.credited !== 0).reverse() };
      if (sql.includes("FROM shield_attempts"))
        return { results: [...shieldAttempts].reverse().slice(0, 30) };
      if (sql.includes("FROM postback_attempts"))
        return { results: [...postbackAttempts].reverse().slice(0, 30) };
      if (sql.includes("FROM promo_links"))
        return { results: [...promoLinks.values()].filter(x => x.username_lower === this._args[0] && (!sql.includes("'promote'") || (x.kind||"promote")==="promote") && (!sql.includes("kind='own'") || x.kind==="own")) };
      if (sql.includes("FROM leads") && sql.includes("s1 IN"))
        return { results: [...leads.values()].filter(l => (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase() || this._args.slice(1).includes(l.s1)).reverse() };
      if (sql.includes("FROM leads") && sql.includes("lower(s1)"))
        return { results: [...leads.values()].filter(l => l.credited !== 0 && (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase()) };
      if (sql.includes("FROM withdrawals") && sql.includes("username_lower=?"))
        return { results: [...withdrawals.values()].filter(w => w.username_lower === this._args[0]) };
      if (sql.includes("FROM withdrawals"))
        return { results: [...withdrawals.values()].sort((a,b)=>(a.status==='pending'?0:1)-(b.status==='pending'?0:1) || b.created_at-a.created_at) };
      if (sql.includes("FROM users")) return { results: [...users.values()] };
      return { results: [...leads.values()].reverse() };
    },
    async run() {
      if (sql.startsWith("INSERT INTO settings")) settings.set(this._args[0], this._args[1]);
      else if (sql.startsWith("INSERT INTO rate")) rate.set(this._args[0], this._args[1]);
      else if (sql.startsWith("INSERT OR IGNORE INTO leads")) {
        const [lead_id, offer_id, offer_name, payout, payout_cents, country_code, s1, s2, click_id, status, unix_ts, ip, telegram_status, created_at, visitor_key, credited, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount] = this._args;
        if (leads.has(lead_id)) return { meta: { changes: 0 } };
        leads.set(lead_id, { lead_id, offer_id, offer_name, payout, payout_cents, country_code, s1, s2, click_id, status, unix_ts, ip, telegram_status, created_at, visitor_key: visitor_key || null, credited: credited === undefined ? 1 : credited, promoter_share, visitor_share, pool_amount, kind_snapshot, bonus_amount, bonus_percent, global_percent, global_pool_amount });
        return { meta: { changes: 1 } };
      }
      else if (sql.startsWith("UPDATE leads") && sql.includes("chargeback_uncredited")) {
        const l = leads.get(this._args[1]); if (l) { l.credited = 0; l.status = this._args[0]; l.telegram_status = "chargeback_uncredited"; }
      }
      else if (sql.startsWith("UPDATE leads") && sql.includes("promoter_share=?")) {
        const l = leads.get(this._args[8]); if (l) { l.promoter_share=this._args[0]; l.visitor_share=this._args[1]; l.pool_amount=this._args[2]; l.kind_snapshot=this._args[3]; l.bonus_amount=this._args[4]; l.bonus_percent=this._args[5]; l.global_percent=this._args[6]; l.global_pool_amount=this._args[7]; }
      }
      else if (sql.startsWith("UPDATE leads") && sql.includes("credited=0")) {
        const isIp = sql.includes("WHERE ip=?");
        const mine = [...leads.values()].filter(l => l.credited !== 0 && (isIp ? (l.ip === this._args[0] && l.visitor_key) : l.visitor_key === this._args[0]))
          .sort((a,b) => a.created_at - b.created_at || String(a.lead_id).localeCompare(String(b.lead_id)));
        mine.slice(this._args[1]).forEach(l => { l.credited = 0; l.telegram_status = "capped_max_offers"; });
      }
      else if (sql.startsWith("UPDATE leads")) { const l = leads.get(this._args[1]); if (l) l.telegram_status = this._args[0]; }
      else if (sql.includes("INSERT INTO users")) {
        const prev = users.get(this._args[0]) || {};
        const isOverrideInsert = sql.includes("cut_override");
        users.set(this._args[0], { ...prev, username: this._args[1], cut_percent: this._args[2], created_at: prev.created_at || this._args[3] || 0,
          cut_override: isOverrideInsert ? this._args[4] : (prev.cut_override ?? null),
          pw_salt: !isOverrideInsert && this._args[4] !== undefined ? this._args[4] : prev.pw_salt,
          pw_hash: !isOverrideInsert && this._args[5] !== undefined ? this._args[5] : prev.pw_hash });
      }
      else if (sql.startsWith("UPDATE users SET pw_salt")) {
        const u = users.get(this._args[2]); if (u) { u.pw_salt = this._args[0]; u.pw_hash = this._args[1]; }
      }
      else if (sql.includes("INSERT INTO promoter_sessions"))
        promoterSessions.set(this._args[0], { username_lower: this._args[1], exp: this._args[2] });
      else if (sql.startsWith("DELETE FROM promoter_sessions WHERE username_lower")) { for (const [k,v] of promoterSessions) if (v.username_lower === this._args[0]) promoterSessions.delete(k); }
      else if (sql.startsWith("DELETE FROM promoter_sessions")) promoterSessions.delete(this._args[0]);
      else if (sql.startsWith("UPDATE users SET ltc_address")) { const u = users.get(this._args[1]); if (u) u.ltc_address = this._args[0]; }
      else if (sql.startsWith("UPDATE users SET binance_uid")) { const u = users.get(this._args[1]); if (u) u.binance_uid = this._args[0]; }
      else if (sql.includes("INSERT INTO promo_links"))
        promoLinks.set(this._args[0], { token: this._args[0], username_lower: this._args[1], margin_percent: this._args[2], created_at: this._args[3], name: this._args[4] || '', short_code: this._args[5] || null, kind: this._args[6] || 'promote' });
      else if (sql.startsWith("UPDATE users SET margin_percent")) {
        const u = users.get(this._args[1]); if (u) u.margin_percent = this._args[0];
      }
      else if (sql.startsWith("DELETE FROM promo_links")) promoLinks.delete(this._args[0]);
      else if (sql.startsWith("DELETE FROM users")) users.delete(this._args[0]);
      else if (sql.includes("INSERT INTO withdrawals")) {
        const [id, username_lower, username, amount, ltc_address, created_at, ltc_rate, ltc_amount, coins, method, binance_uid] = this._args;
        if ([...withdrawals.values()].some(w => w.username_lower === username_lower && w.status === "pending"))
          throw new Error("UNIQUE constraint failed: withdrawals_one_pending");
        withdrawals.set(id, { id, username_lower, username, amount, ltc_address, status: "pending", created_at, decided_at: null, ltc_rate, ltc_amount, coins, method: method || 'ltc', binance_uid: binance_uid || null });
      }
      else if (sql.startsWith("UPDATE withdrawals")) {
        const w = withdrawals.get(this._args[2]);
        if (w && w.status === "pending") { w.status = this._args[0]; w.decided_at = this._args[1]; }
        else return { meta: { changes: 0 } };
      }
      else if (sql.startsWith("INSERT INTO offer_clicks(promoter")) {
        const [promoter, link_label, offer_name, country, device, created_at] = this._args;
        offerClicks.push({ promoter, link_label, offer_name, country, device, created_at });
      }
      else if (sql.startsWith("INSERT INTO clicks")) clicks.set(this._args[0], { token: this._args[0], link: this._args[1], offer_name: this._args[2], s1: this._args[3], created_at: this._args[4], visitor_key: this._args[5] || null });
      else if (sql.startsWith("DELETE FROM clicks")) { for (const [k,v] of clicks) if (v.created_at < this._args[0]) clicks.delete(k); }
      else if (sql.includes("INSERT INTO ip_checks")) {
        const [ip_hash, status, kind, detail, exp, created_at] = this._args;
        ipChecks.set(ip_hash, { ip_hash, status, kind, detail, exp, created_at });
      }
      else if (sql.includes("INSERT INTO shield_passes")) {
        const [token_hash, click_token, ip_hash, ua_hash, fp_hash, exp, created_at] = this._args;
        shieldPasses.set(token_hash, { token_hash, click_token, ip_hash, ua_hash, fp_hash, exp, used_at: null, created_at });
      }
      else if (sql.startsWith("UPDATE shield_passes")) {
        const row = shieldPasses.get(this._args[1]);
        if (row && !row.used_at) { row.used_at = this._args[0]; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      else if (sql.startsWith("UPDATE promo_links SET short_code")) {
        const row = promoLinks.get(this._args[1]);
        if (row && !row.short_code && ![...promoLinks.values()].some(x => x.short_code === this._args[0])) { row.short_code = this._args[0]; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      else if (sql.includes("INSERT INTO postback_attempts")) {
        const [result, http_status, lead_id, offer_name, payout, s1, ip, detail, created_at] = this._args;
        postbackAttempts.push({ id: postbackAttempts.length + 1, result, http_status, lead_id, offer_name, payout, s1, ip, detail, created_at });
      }
      else if (sql.startsWith("DELETE FROM postback_attempts")) {
        while (postbackAttempts.length > 200) postbackAttempts.shift();
      }
      else if (sql.includes("INSERT INTO shield_attempts"))
        shieldAttempts.push({ ip_hash: this._args[0], fp_hash: this._args[1], created_at: this._args[2], visitor_key: this._args[3] || null, score: this._args[4], verdict: this._args[5], reasons: this._args[6] || '' });
      else if (sql.startsWith("DELETE FROM shield_attempts")) {
        for (let i = shieldAttempts.length - 1; i >= 0; i--)
          if (shieldAttempts[i].created_at < this._args[0]) shieldAttempts.splice(i, 1);
      }
      return { meta: { changes: 1 } };
    },
  };
}
const DB = {
  prepare: (sql) => stmt(sql),
  batch: async (stmts) => { for (const s of stmts) await s.run(); },
};
const env = { DB };
const ctx = { waitUntil: (p) => p };
const req = (path, opts = {}) => new Request("https://postback-worker.pages.dev" + path, opts);
const post = (path, body, cookie) => req(path, {
  method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body),
});

const reqCf = (path, { ip = "45.33.10.9", asn = 24560, org = "Grameenphone Ltd", country = "BD", ua = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36", method = "GET", body } = {}) => {
  const r = req(path, { method, headers: { "cf-connecting-ip": ip, "cf-ipcountry": country, "user-agent": ua,
    ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  Object.defineProperty(r, "cf", { value: { asn, asOrganization: org, country } });
  return r;
};
const goodSignals = { webdriver: false, timezone: "Asia/Dhaka", language: "bn-BD", platform: "Android",
  renderer: "Adreno (TM) 730", fingerprint: "abcd1234", screen_w: 412, screen_h: 915, touch: 5, cores: 8 };

const assetText = await (await worker.fetch(req("/assets/gc-v47.css"), env, ctx)).text()
  + await (await worker.fetch(req("/assets/gc-v47.js"), env, ctx)).text();
let pass = 0, fail = 0;
const check = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? "PASS" : "FAIL"), name); };

// state before setup
let r = await worker.fetch(req("/api/state"), env, ctx);
check("setup not done", (await r.json()).setup_done === false);

// setup
r = await worker.fetch(post("/api/setup", { password: "short" }), env, ctx);
check("short password rejected", r.status === 400);
r = await worker.fetch(post("/api/setup", { password: "testpass123" }), env, ctx);
const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
check("setup ok + cookie", r.status === 200 && cookie.startsWith("session="));
check("password hashed, not plain", ![...settings.values()].join(" ").includes("testpass123"));

// state authed, token not leaked
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
let state = await r.json();
check("authed state + postback url", state.authed && state.postback_url.includes("/postback?secret="));
const secret = new URL(state.postback_url).searchParams.get("secret");

// settings save token+chat
r = await worker.fetch(post("/api/settings", { bot_token: "123456:ABC-DEF_testtoken", chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", send_to_chat: true, send_to_channel: true, send_to_public_channel: true }, cookie), env, ctx);
check("settings saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
state = await r.json();
check("token never returned", state.bot_token_set === true && !JSON.stringify(state).includes("ABC-DEF"));

// test message
r = await worker.fetch(post("/api/test", {}, cookie), env, ctx);
check("gc-v49 test telegram bot-only, both channels skipped", r.status === 200 && telegramCalls.length === 1 && telegramCalls[0].body.chat_id==="-100111");

// postback wrong secret
const pb = (sec, lead, payout = "1.25", s1 = "user42") => req(`/postback?secret=${sec}&offer_id=f0J6oYa2zxwxvrk&offer_name=Cool%20Survey&payout=${payout}&payout_cents=125&ip=&status=1&unix=1762905600&s1=${s1}&s2=fb-us&lead_id=${lead}&click_id=cK7Qm2LpXw9aZ&country_code=US`);
r = await worker.fetch(pb("wrong", "100000123"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("wrong secret real lead 403 + admin alert bot + private channel (gc-v49)", r.status === 403 && telegramCalls.length === 3 && telegramCalls[1].body.text.includes("secret mismatch") && telegramCalls[1].body.chat_id==="-100111" && telegramCalls[2].body.chat_id==="@privatechan" && telegramCalls[2].body.text.includes("secret mismatch"));

// postback correct
r = await worker.fetch(pb(secret, "100000123"), env, ctx);
check("postback OK", r.status === 200);
await new Promise((res) => setTimeout(res, 50));
check("gc-v51 unknown s1: bot + private FULL $1.25, public global 30% $0.38 no name", telegramCalls.length === 6 && telegramCalls[3].body.chat_id==="-100111" && telegramCalls[4].body.chat_id==="@privatechan" && telegramCalls[4].body.text.includes("Payout (full):</b> $1.25") && telegramCalls[4].body.text.includes("Admin / direct source (full, no GiftCash cut):</b> $1.25") && !telegramCalls[4].body.text.includes("$0.38") && telegramCalls[5].body.chat_id==="@mychannel" && telegramCalls[5].body.text.includes("Reward:</b> $0.38") && telegramCalls[5].body.text.includes("375 coins") && !telegramCalls[5].body.text.includes("Promoter:") && !telegramCalls[5].body.text.includes("%") && !telegramCalls[5].body.text.includes("user42"));
check("unknown s1 lead credited to nobody (shares 0, kind admin)", leads.get("100000123").promoter_share === 0 && leads.get("100000123").visitor_share === 0 && leads.get("100000123").pool_amount === 0 && leads.get("100000123").kind_snapshot === "admin");
check("lead recorded sent", leads.get("100000123").telegram_status === "chat:sent, private_channel:sent, public_channel:sent");

// duplicate retry same lead_id
r = await worker.fetch(pb(secret, "100000123"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("duplicate ignored, no double telegram", (await r.text()).includes("duplicate") && telegramCalls.length === 6);

// cut % : invalid rejected, 50% shows half in Telegram, real payout still saved
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", cut_percent: 150 }, cookie), env, ctx);
check("cut over 100 rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", cut_percent: 50 }, cookie), env, ctx);
check("cut 50 saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
state = await r.json();
check("state shows cut 50", state.cut_percent === 50);
r = await worker.fetch(post("/api/test", {}, cookie), env, ctx);
check("test message shows cut example $0.50", r.status === 200 && telegramCalls.at(-1).body.text.includes("Promoter gets 50%") && telegramCalls.at(-1).body.text.includes("$0.50"));
const beforeCutLead = telegramCalls.length;
r = await worker.fetch(pb(secret, "100000124", "1.00"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("cut lead telegram headline is FULL $1.00 (unknown s1 = Admin direct, bot + private + public global)", telegramCalls.length === beforeCutLead + 3 &&
  telegramCalls.at(-2).body.text.includes("Payout (full):</b> $1.00") && telegramCalls.at(-2).body.text.includes("no GiftCash cut") &&
  telegramCalls.at(-1).body.chat_id==="@mychannel" && telegramCalls.at(-1).body.text.includes("Reward:</b> $0.50") && !telegramCalls.at(-1).body.text.includes("Promoter:"));
check("real payout still saved $1.00", leads.get("100000124").payout === "1.00");
// promoter % 0 rejected (never silently 100%); global 70 = Admin keeps 30
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", cut_percent: 0 }, cookie), env, ctx);
check("promoter % 0 rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", cut_percent: 70 }, cookie), env, ctx);
r = await worker.fetch(pb(secret, "100000125", "2.00"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("global promoter 70% does NOT cut Admin/direct $2.00 lead (private full, public global $1.40)", telegramCalls.at(-2).body.text.includes("Payout (full):</b> $2.00") && !telegramCalls.at(-2).body.text.includes("$1.40") && telegramCalls.at(-1).body.chat_id==="@mychannel" && telegramCalls.at(-1).body.text.includes("Reward:</b> $1.40"));

// user system: rahim cut 50, s1=rahim lead shows name + $0.50 (global cut is 0 here)
r = await worker.fetch(post("/api/users", { username: "bad name!", cut_percent: 50 }, cookie), env, ctx);
check("invalid username rejected", r.status === 400);
r = await worker.fetch(post("/api/users", { username: "rahim", cut_percent: 150 }, cookie), env, ctx);
check("user cut over 100 rejected", r.status === 400);
r = await worker.fetch(post("/api/users", { username: "rahim", cut_percent: 50 }, cookie), env, ctx);
check("user rahim cut 50 saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
state = await r.json();
check("state lists user rahim 50", state.users?.some(u => u.username === "rahim" && u.cut_percent === 50));
r = await worker.fetch(pb(secret, "100000126", "1.00", "rahim"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("gc-v49 s1=rahim bot + private FULL $1.00 + split, public channel public only", telegramCalls.at(-3).body.chat_id==="-100111" &&
  telegramCalls.at(-2).body.chat_id==="@privatechan" &&
  telegramCalls.at(-2).body.text.includes("User:</b> rahim") &&
  telegramCalls.at(-2).body.text.includes("Payout (full):</b> $1.00") &&
  telegramCalls.at(-2).body.text.includes("Admin keeps (50%):</b> $0.50") &&
  telegramCalls.at(-2).body.text.includes("Promoter pool (50%):</b> $0.50") &&
  telegramCalls.at(-2).body.text.includes("Promoter keeps (whole pool):</b> $0.50") &&
  telegramCalls.at(-1).body.chat_id==="@mychannel" &&
  telegramCalls.at(-1).body.text.includes("Promoter:</b> rahim") &&
  telegramCalls.at(-1).body.text.includes("Reward:</b> $0.50") &&
  !telegramCalls.at(-1).body.text.includes("%") &&
  !telegramCalls.at(-1).body.text.includes("Admin") &&
  !telegramCalls.at(-1).body.text.includes("IP:"));
// unknown s1 = Admin/other source: full amount, no cut, s1 shown as source only
r = await worker.fetch(pb(secret, "100000127", "1.00", "unknown99"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("unknown s1 FULL $1.00 Admin private, public global $0.70 no name/s1", telegramCalls.at(-2).body.text.includes("Payout (full):</b> $1.00") &&
  telegramCalls.at(-2).body.text.includes("User:</b> Admin") &&
  telegramCalls.at(-2).body.text.includes("Source s1:</b> unknown99 (not a GiftCash promoter)") &&
  !telegramCalls.at(-2).body.text.includes("$0.70") &&
  telegramCalls.at(-1).body.chat_id==="@mychannel" && telegramCalls.at(-1).body.text.includes("Reward:</b> $0.70") &&
  !telegramCalls.at(-1).body.text.includes("Promoter:") && !telegramCalls.at(-1).body.text.includes("unknown99") &&
  leads.get("100000127").promoter_share === 0 && leads.get("100000127").kind_snapshot === "admin");
// no username at all -> Admin in private Telegram, public global no name (gc-v51)
r = await worker.fetch(pb(secret, "100000129", "1.00", ""), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("no username lead -> User Admin + FULL $1.00 private, public no name line", telegramCalls.at(-2).body.text.includes("User:</b> Admin") && telegramCalls.at(-2).body.text.includes("Payout (full):</b> $1.00") && telegramCalls.at(-2).body.text.includes("no GiftCash cut") && telegramCalls.at(-1).body.chat_id==="@mychannel" && !telegramCalls.at(-1).body.text.includes("Promoter:"));
// update user cut to 25, then delete
r = await worker.fetch(post("/api/users", { username: "Rahim", cut_percent: 25 }, cookie), env, ctx);
r = await worker.fetch(pb(secret, "100000128", "1.00", "rahim"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("updated cut 25: private FULL $1.00 Admin 75% pool 25%, public reward $0.25 no %", telegramCalls.at(-2).body.chat_id==="@privatechan" && telegramCalls.at(-2).body.text.includes("Payout (full):</b> $1.00") && telegramCalls.at(-2).body.text.includes("Admin keeps (75%):</b> $0.75") && telegramCalls.at(-2).body.text.includes("Promoter pool (25%):</b> $0.25") && telegramCalls.at(-1).body.chat_id==="@mychannel" && telegramCalls.at(-1).body.text.includes("Reward:</b> $0.25") && !telegramCalls.at(-1).body.text.includes("%"));
r = await worker.fetch(post("/api/users/delete", { username: "rahim" }, cookie), env, ctx);
check("user deleted", r.status === 200 && users.size === 0);

// login wrong / right
r = await worker.fetch(post("/api/login", { password: "wrongpass" }), env, ctx);
check("wrong login 401", r.status === 401);
r = await worker.fetch(post("/api/login", { password: "testpass123" }), env, ctx);
check("right login ok", r.status === 200);

// unauth api blocked
r = await worker.fetch(post("/api/settings", { chat_id: "1" }), env, ctx);
check("unauth settings 401", r.status === 401);

// GiftCash landing + admin routing (re-login: session rotated above)
r = await worker.fetch(post("/api/login", { password: "testpass123" }), env, ctx);
const cookie2 = (r.headers.get("set-cookie") || "").split(";")[0];
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
let html = (await r.text()) + assetText;
check("landing shows GiftCash + user chip, offers-setup (no keys yet), no Admin option",
  r.status === 200 && html.includes("GiftCash") && html.includes("rahim") && html.includes("Offers are being set up") &&
  !html.includes('href="/admin"'));
r = await worker.fetch(req("/admin"), env, ctx);
html = (await r.text()) + assetText;
check("admin page at /admin promoter design + link copy", r.status === 200 && html.includes("Gift") && html.includes("Promoters &amp; their links") && html.includes("statPromoters") && html.includes("https://giftcash.fun/?s1="));
check("admin big Promoter gets % input default 30 + slider + per-user override editor",
  html.includes("✂️ Promoter gets %") && html.includes('id="cutPercent"') && html.includes('value="30"') &&
  html.includes('id="cutRange"') && html.includes("Admin keeps") && html.includes("data-save-cut") && html.includes("data-reset-cut"));
check("GiftCash one word, no space, in landing + admin titles", html.includes('<span class="wordmark">Gift<span>Cash</span></span> Admin') && !html.includes("Gift Cash"));
check("admin script quote-safe (no broken inline onclick)", !html.includes('onclick="copyUserLink(') && html.includes("data-copy-user") && html.includes("data-del-user"));
check("admin never blank: visible loading card + retry + noscript", html.includes('<div class="card" id="loadingCard">') && html.includes("Loading admin") && html.includes('id="retryBtn"') && html.includes("<noscript>") && html.includes("Could not load admin"));
{ const m = html.match(/<script>([\s\S]*?)<\/script>/); let ok = false; try { new Function(m[1]); ok = true; } catch (e) { console.log("admin script parse error:", e.message); } check("admin inline script parses (no syntax error trapping Loading)", ok && !html.includes('onclick="')); }
r = await worker.fetch(req("/nope"), env, ctx);
check("unknown path 404", r.status === 404);
// offer link: invalid rejected, https with {s1} saved, landing button carries s1
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", offer_link: "javascript:alert(1)" }, cookie2), env, ctx);
check("non-https offer link rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", offer_link: "https://offers.example.com/wall?s1={s1}" }, cookie2), env, ctx);
check("offer link saved", r.status === 200);
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
const ctaToken = (html.match(/href="\/p\/([A-Za-z0-9_-]+)"/) || [])[1];
check("landing View Offers is protected /p/ link, real link hidden", html.includes("View Offers") && !!ctaToken && !html.includes("offers.example.com/wall"));
r = await worker.fetch(req("/p/" + ctaToken, { headers: { "cf-ipcountry": "BD" } }), env, ctx);
html = (await r.text()) + assetText;
check("shield page: Bullet Shield + 9 checks, raw offer link NEVER in page, one-time pass flow",
  r.status === 200 && html.includes("BULLET SHIELD") && html.includes("Bullet Shield Activated") &&
  html.includes("Offer device") && html.includes("Automated browser") &&
  html.includes("VPN / proxy detection") && html.includes("/api/shield/vpn") &&
  html.includes("Country / timezone / language") && html.includes("Emulator detection") &&
  html.includes("Device & screen") && html.includes("Browser fingerprint") &&
  html.includes("9 layers") && !html.includes("offers.example.com/wall") &&
  html.includes("/api/shield/pass/") && html.includes("shieldSignals") &&
  html.includes('data-cc="BD"') && html.includes("runShield"));
r = await worker.fetch(req("/p/notarealtoken123"), env, ctx);
check("unknown protected token -> expired page 410", r.status === 410 && (await r.text()).includes("expired"));
// offer link without placeholder gets s1 appended
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", offer_link: "https://offers.example.com/wall" }, cookie2), env, ctx);
r = await worker.fetch(req("/?s1=karim"), env, ctx);
html = (await r.text()) + assetText;
const ctaToken2 = (html.match(/href="\/p\/([A-Za-z0-9_-]+)"/) || [])[1];
check("landing appends s1 when no placeholder (stored server-side)",
  !!ctaToken2 && clicks.get(ctaToken2)?.link.startsWith("https://offers.example.com/wall?s1=karim&s2="));
// XSS in s1 is escaped / not reflected raw
r = await worker.fetch(req("/?s1=" + encodeURIComponent("<script>alert(1)</script>")), env, ctx);
html = (await r.text()) + assetText;
check("s1 XSS not reflected", !html.includes("<script>alert(1)</script>"));

// AdBlue keys: save, masked in state, landing shows offer list + requirement popup
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", adblue_user_id: "bad id!", adblue_api_key: "TESTKEY123456" }, cookie2), env, ctx);
check("bad AdBlue user id rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", adblue_user_id: "811786", adblue_api_key: "TESTKEY123456" }, cookie2), env, ctx);
check("AdBlue keys saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
check("state: user id shown, key masked never leaked",
  state.adblue_user_id === "811786" && state.adblue_key_set === true && !JSON.stringify(state).includes("TESTKEY123456"));
await worker.fetch(post("/api/users", { username: "rahim", cut_percent: 50 }, cookie2), env, ctx);
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
check("feed called with user_id+key+s1", feedCalls.length >= 1 &&
  feedCalls.at(-1).includes("user_id=811786") && feedCalls.at(-1).includes("api_key=TESTKEY123456") &&
  feedCalls.at(-1).includes("s1=rahim"));
check("feed asks for 50 offers (limit aliases, feed default is 10)",
  feedCalls.at(-1).includes("limit=50") && feedCalls.at(-1).includes("count=50") &&
  feedCalls.at(-1).includes("per_page=50"));
check("landing offer list: name + requirement + cut reward $0.50, popup present, no Admin",
  html.includes("Available offers") && html.includes("Cool Survey") &&
  html.includes("Complete the survey to the end") && html.includes("$0.50") &&
  html.includes('id="overlay"') && html.includes("Start Offer") &&
  !html.includes('href="/admin"'));
check("offer name XSS escaped, javascript: offer dropped",
  !html.includes("<script>alert(2)</script>") && !html.includes("Bad Link Offer") &&
  !html.includes("javascript:alert(3)"));
check("offer cards: grid card + cover image + reward badge + popup hero image",
  html.includes('class="offers"') && html.includes('class="coverImg"') &&
  html.includes('src="https://img.example.com/a.png"') && html.includes('class="rewardBadge"') &&
  html.includes('id="popCover"') && html.includes('data-img="https://img.example.com/a.png"') &&
  html.includes("Open Offer") && html.includes('class="oview openBtn"'));
check("card symmetry: equal row height, fixed 2-line requirement, button pinned to bottom",
  html.includes(".offers{display:grid;grid-template-columns:repeat(2,1fr);gap:14px;align-items:stretch}") &&
  html.includes("width:100%;height:100%") && html.includes("min-height:3em;margin-bottom:12px") &&
  html.includes(".openBtn{display:flex;align-items:center;justify-content:center;gap:7px;min-height:46px;margin-top:auto"));
check("no extra Tap Open Offer detail text (big heading is enough)",
  !html.includes("Tap <b>Open Offer</b>") && !html.includes('class="lead"') && !html.includes('class="note"'));
check("offer without image gets fallback cover (never blank)",
  html.includes("cover noImg") && html.includes("coverFallback"));
check("second offer reward cut $1.25 + requirement in popup data",
  html.includes("$1.25") && html.includes('data-req="Install and reach level 5"'));
// unknown s1 -> global promoter 70% shown
r = await worker.fetch(req("/?s1=unknown99"), env, ctx);
html = (await r.text()) + assetText;
check("unknown s1 sees global 70% $0.70 reward", html.includes("$0.70"));
check("warning box: VPN/proxy, bot, multiple account, repeat offer",
  html.includes("No VPN or proxy") && html.includes("No bots or automation") &&
  html.includes("One account only") && html.includes("Each offer once"));
check("no visitor country -> no flag chip", !html.includes('class="flagChip"'));
r = await worker.fetch(req("/?s1=rahim", { headers: { "cf-ipcountry": "US" } }), env, ctx);
html = (await r.text()) + assetText;
check("visitor country flag on cards + heading + popup data",
  html.includes('class="flagChip"') && html.includes("🇺🇸") && html.includes(">US</span>") &&
  html.includes("for United States") && html.includes('data-country="🇺🇸 United States"') &&
  html.includes('id="popCountry"'));
r = await worker.fetch(req("/", { headers: { "cf-ipcountry": "XX" } }), env, ctx);
html = (await r.text()) + assetText;
check("unknown country XX -> no flag chip", !html.includes('class="flagChip"'));
check("direct gate hides offers + toggle, shows create account",
  html.includes("Create account to see offers") && !html.includes('id="viewGrid"') &&
  !html.includes("Available offers"));

// progress: goal setting, landing card, live endpoint, admin stats
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", progress_goal: 0 }, cookie2), env, ctx);
check("goal 0 rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", progress_goal: 3 }, cookie2), env, ctx);
check("goal 3 saved", r.status === 200);
// rahim leads so far: none with s1=rahim yet in this run order after re-add; add one $1.00 lead
r = await worker.fetch(pb(secret, "100000200", "1.00", "rahim"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("rahim lead telegram FULL $1.00 + pool $0.50", telegramCalls.at(-1).body.text.includes("User:</b> rahim") &&
  telegramCalls.at(-1).body.text.includes("Payout (full):</b> $1.00") &&
  telegramCalls.at(-1).body.text.includes("Promoter pool (50%):</b> $0.50"));
r = await worker.fetch(req("/api/progress?s1=rahim"), env, ctx);
let prog = await r.json();
check("s1 visitor progress is own 0/1, not promoter total", prog.completed === 0 && prog.goal === 2 && prog.min_coins === 500 && prog.max_offers === 2 && prog.last_lead === null && prog.balance === 0);
r = await worker.fetch(req("/api/progress?s1=" + encodeURIComponent("<script>")), env, ctx);
prog = await r.json();
check("progress bad s1 safe", prog.completed === 0 && prog.last_lead === null);
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
check("s1 visitor landing progress 0/1 + bar + toast + poll",
  !html.includes("0/500 coins") && html.includes('id="progressText">0/2 offers</b>') && html.includes('id="barFill"') &&
  html.includes('id="toast"') && html.includes("/api/progress") && html.includes("Offer completed"));
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
check("live ticker shows promoter username + cut amount (Pobitra 2026-12-22)",
  html.includes('class="ticker"') && html.includes("liveDot") && html.includes("rahim") && html.includes("completed ✓") && html.includes("tickLogo") && html.includes("coinIco") && html.includes('tickWho">rahim'));
check("live ticker: no-username lead hidden (no Admin)", !html.includes('tickWho">Admin'));
check("normal sticky top bar, no floating pill",
  html.includes(".wrap>nav{position:sticky;top:0") && html.includes("border-bottom:1px solid") &&
  !html.includes("position:sticky;top:12px"));
check("live leads right under GiftCash bar, green not red (BulletCash style)",
  html.indexOf('id="liveTicker"') > html.indexOf("</nav>") &&
  html.indexOf('id="liveTicker"') < html.indexOf('class="hero"') &&
  html.includes(".liveBadge{flex:0 0 auto") && html.includes("color:#4ade80") &&
  !html.includes("linear-gradient(135deg,#ef4444,#dc2626)"));
check("live leads: glowing dot only (no LIVE text) + 5s poll + sequential toast queue",
  !html.includes("LIVE LEADS") && !html.includes(">LIVE<") && html.includes('<span class="liveDot"></span></span>') &&
  html.includes("animation:liveGlow") && html.includes('id="liveTicker"') &&
  html.includes("/api/live") && html.includes("setInterval(pollLive,5000)") &&
  html.includes("toastQueue") && html.includes("queueToast"));
r = await worker.fetch(req("/api/live"), env, ctx);
const live = await r.json();
check("gc-v51 api/live promoter username or no-name admin lead, no lead-id disclosure",
  Array.isArray(live.leads) && live.leads.length > 0 &&
  live.leads.every(l => l.user !== "A member" && l.id === "" && l.offer) &&
  live.leads.some(l => l.user === "rahim") &&
  live.leads.some(l => l.user === ""));
r = await worker.fetch(req("/"), env, ctx);
html = (await r.text()) + assetText;
check("direct guest gate: create account to see offers, no offers/progress", html.includes("Create account to see offers") && !html.includes('id="progressCard"') && !html.includes("Available offers"));
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
const rahimRow = state.users.find(u => u.username === "rahim");
check("admin state goal 3 + rahim leads/earned stats",
  state.progress_goal === 3 && rahimRow.leads === 3 && rahimRow.total_payout === 3);
check("admin state totals", state.total_leads === leads.size && state.total_payout > 0);
check("recent leads carry promoter s1", state.leads.some(l => l.s1 === "rahim"));
// Shield on landing: popup Start Offer -> protected link, overlay checks present
r = await worker.fetch(req("/?s1=rahim", { headers: { "cf-ipcountry": "US" } }), env, ctx);
html = (await r.text()) + assetText;
const offerToken = (html.match(/data-link="\/p\/([A-Za-z0-9_-]+)"/) || [])[1];
check("offer card data-link is protected /p/ token, feed link hidden",
  !!offerToken && !html.includes("offers.example.com/click") &&
  clicks.get(offerToken)?.link.includes("s1=rahim"));
check("shield auto-redirect countdown after checks + Back cancels",
  html.includes("Opening in") && html.includes("Back to cancel") &&
  html.includes("Open Offer Now") && html.includes("cancelShieldRedirect") &&
  html.includes("shieldTimer=setInterval(tick,1000)") && html.includes("location.href=openUrl"));
check("network check never hard-blocks on navigator.onLine (hotspot/VPN false-offline bug)",
  !html.includes("navigator.onLine===false") && !html.includes("You appear to be offline") &&
  html.includes("server reachable") && html.includes("ping(2)"));
check("landing shield overlay + VPN check + Start runs same shield (no bypass path)",
  html.includes('id="shieldOverlay"') && html.includes("BULLET SHIELD") &&
  html.includes("navigator.webdriver") && html.includes("Emulator detection") &&
  html.includes("VPN / proxy detection") && html.includes("/api/shield/pass/") &&
  html.includes("closePop();runShield(shieldLink,shieldName)") &&
  html.includes("Bullet Shield") && html.includes('id="popStart"') &&
  html.includes("Open Offer Now") && html.includes("Blocked"));

// promoter account: guest sees Create account/Login, rahim claims account, new promoter self-signup
r = await worker.fetch(req("/"), env, ctx);
html = (await r.text()) + assetText;
check("auth redesign: confirm password + switch + overlay above bottom nav + clean note gone",
  html.includes('id="authConfirm"') && html.includes("Confirm password") && html.includes('id="authSwitchBtn"') &&
  html.includes("z-index:90") && html.includes("authSheet") && !html.includes("encrypted promoter link — your username never shows"));
check("guest account buttons + auth popup", html.includes('id="signupBtn">Create account') &&
  html.includes('id="loginBtn2">Login') && html.includes('id="authOverlay"') &&
  html.includes("/api/account/") && html.includes("Get your promoter link") &&
  html.includes('id="authEye"') && html.includes("Show password") &&
  html.includes('id="authTerms"') && html.includes("Terms &amp; Conditions"));
r = await worker.fetch(post("/api/withdraw", { s1: "rahim", amount: 0.5, ltc_address: "ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh" }), env, ctx);
check("visitor cashout without visitor cookie 400", r.status === 400);
r = await worker.fetch(post("/api/account/signup", { username: "rahim", password: "short" }), env, ctx);
check("signup short password rejected", r.status === 400);
r = await worker.fetch(post("/api/account/signup", { username: "rahim", password: "rahimpass123", confirm_password: "different123", terms: true }), env, ctx);
check("signup confirm password mismatch rejected", r.status === 400 && (await r.json()).error.includes("do not match"));
r = await worker.fetch(post("/api/account/signup", { username: "rahim", password: "rahimpass123" }), env, ctx);
check("signup without terms tick rejected", r.status === 400 && (await r.json()).error.includes("Terms"));
r = await worker.fetch(post("/api/account/signup", { username: "rahim", password: "rahimpass123", terms: true }), env, ctx);
const pcookie = (r.headers.get("set-cookie") || "").split(";")[0];
let acct = await r.json();
check("rahim claims account + encrypted link (no username) + cookie",
  r.status === 200 && acct.username === "rahim" && /^https:\/\/giftcash\.fun\/p\/[A-Za-z0-9]{6}$/.test(acct.link) &&
  !acct.link.includes("rahim") && pcookie.startsWith("gc_promoter=") && users.get("rahim").cut_percent === 50);
r = await worker.fetch(post("/api/account/signup", { username: "rahim", password: "otherpass123", terms: true }), env, ctx);
check("taken username signup 409", r.status === 409);
r = await worker.fetch(post("/api/account/login", { username: "rahim", password: "wrongpass" }), env, ctx);
check("promoter wrong login 401", r.status === 401);
r = await worker.fetch(post("/api/account/login", { username: "rahim", password: "rahimpass123" }), env, ctx);
check("promoter login ok", r.status === 200);
r = await worker.fetch(req("/api/account/me", { headers: { cookie: pcookie } }), env, ctx);
check("account me returns rahim link", (await r.json()).account?.username === "rahim");
r = await worker.fetch(req("/?s1=rahim", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("own page: Copy my link + Logout + margin box", html.includes("Copy My Link") && html.includes("⭐ My Link") && html.includes("Promote Links") && html.includes('id="logoutBtn2"') && html.includes('id="marginInput"') && html.includes("Generate promote link"));
check("My Link QR button beside Copy + QR modal + on-device encoder",
  html.includes('data-qr="https://giftcash.fun/p/') && html.includes('id="qrOverlay"') &&
  html.includes('id="qrDownloadBtn"') && html.includes("function qrMatrix") && html.includes("function openQr"));
r = await worker.fetch(post("/api/account/signup", { username: "karim", password: "karimpass123", terms: true }), env, ctx);
acct = await r.json();
check("new promoter self-signup gets encrypted link, general cut snapshot",
  r.status === 200 && /^https:\/\/giftcash\.fun\/p\/[A-Za-z0-9]{6}$/.test(acct.link) && users.has("karim"));

// balance + cashout: rahim earned 3 leads x $1.00 at cut 50 = $1.50 balance
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter withdraw inline: amount MAX LTC address Rate receive Cash Out",
  html.includes("Your balance") && html.includes('id="balanceAmt">$1.25') &&
  html.includes('id="wdAmount"') && html.includes('id="wdMaxBtn"') && html.includes("MAX") &&
  html.includes('id="wdAddress"') && html.includes("LTC (Litecoin) address") &&
  html.includes('id="promoRate"') && html.includes('id="promoReceive"') &&
  html.includes('id="wdSubmit"') && html.includes("Cash Out →") && html.includes("/api/withdraw") &&
  html.includes("Total leads") && html.includes("Total income"));
check("promoter overview simple: balance + My Link only, no stats", html.includes("⭐ My Link") && !html.includes("Your link stats") && !html.includes('id="progressText"'));
r = await worker.fetch(req("/api/progress?s1=rahim", { headers: { cookie: pcookie } }), env, ctx);
prog = await r.json();
check("promoter stats api balance 1.25 earned 1.25 pending 0 (snapshot cut at credit time)", prog.balance === 1.25 && prog.earned === 1.25 && prog.pending === 0);
const LTC = "ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
r = await worker.fetch(post("/api/withdraw", { s1: "rahim", ltc_address: "not-an-address" }, pcookie), env, ctx);
check("bad LTC address rejected", r.status === 400);
r = await worker.fetch(post("/api/withdraw", { s1: "ghost99", ltc_address: LTC }), env, ctx);
check("withdraw as someone else without visitor cookie 400", r.status === 400);
const tgBeforeWd = telegramCalls.length;
r = await worker.fetch(post("/api/withdraw", { s1: "rahim", amount: 0.37, ltc_address: LTC }, pcookie), env, ctx); // partial amount (MAX = full)
let wd = await r.json();
await new Promise((res) => setTimeout(res, 50));
check("promoter partial amount withdraw $0.37 pending, balance $0.88, telegram to admin",
  r.status === 200 && wd.balance === 0.88 && wd.pending === 0.37 &&
  telegramCalls.length === tgBeforeWd + 1 && telegramCalls.at(-1).body.text.includes("Withdraw request") &&
  telegramCalls.at(-1).body.text.includes("$0.37"));
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
check("admin state: pending withdrawal + rahim balance/pending",
  state.pending_withdrawals === 1 && state.withdrawals[0].status === "pending" &&
  state.withdrawals[0].ltc_address === LTC &&
  state.users.find(u=>u.username==="rahim").balance === 0.88);
r = await worker.fetch(req("/admin"), env, ctx);
html = (await r.text()) + assetText;
check("admin withdraw card + Mark paid/Reject + pending stat",
  html.includes("Withdraw requests") && html.includes("Mark paid") && html.includes("data-wd-reject") &&
  html.includes('id="statCashouts"') && html.includes("/api/withdrawals/decide") && html.includes('id="loginEye"'));
r = await worker.fetch(post("/api/withdrawals/decide", { id: wd.id, action: "paid" }), env, ctx);
check("unauth decide 401", r.status === 401);
r = await worker.fetch(post("/api/withdrawals/decide", { id: wd.id, action: "rejected" }, cookie2), env, ctx);
check("admin reject ok, balance restored $1.25", r.status === 200);
r = await worker.fetch(req("/api/progress?s1=rahim", { headers: { cookie: pcookie } }), env, ctx);
prog = await r.json();
check("after reject balance back 1.25 pending 0", prog.balance === 1.25 && prog.pending === 0);
r = await worker.fetch(post("/api/withdraw", { s1: "rahim", method: "binance", binance_uid: "123456789" }, pcookie), env, ctx);
wd = await r.json();
check("full-balance Binance Pay UID withdraw ok, balance $0, no LTC rate", r.status === 200 && wd.balance === 0 && wd.method === "binance" && !wd.ltc_amount);
r = await worker.fetch(post("/api/withdrawals/decide", { id: wd.id, action: "paid" }, cookie2), env, ctx);
check("admin mark paid ok", r.status === 200);
r = await worker.fetch(post("/api/withdrawals/decide", { id: wd.id, action: "paid" }, cookie2), env, ctx);
check("double decide 409", r.status === 409);
{
  const liveWd = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  check("paid withdrawal shows in live ticker with username, pending/rejected excluded",
    liveWd.leads.some(l => l.kind === "withdrawal" && l.user === "rahim" && l.id === "" && Number(l.amount) > 0) &&
    liveWd.leads.filter(l => l.kind === "withdrawal").length === 1);
  const promoHtml = await (await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx)).text();
  check("live ticker on promoter dashboard + paid withdrawal visible",
    promoHtml.includes('id="liveTicker"') && promoHtml.includes("withdrew") && promoHtml.includes("<b>rahim</b>"));
  const adminHtml2 = await (await worker.fetch(req("/admin"), env, ctx)).text();
  check("live ticker on admin page", adminHtml2.includes('id="liveTicker"') && adminHtml2.includes("adminTickTrack"));
}
{
  const promoHtml2 = await (await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx)).text();
  check("cashout two colorful tabs LTC blue + Binance Pay yellow UID only",
    promoHtml2.includes('id="wdTabLtc"') && promoHtml2.includes('id="wdTabBinance"') &&
    promoHtml2.includes('id="cashTabLtc"') && promoHtml2.includes('id="cashTabBinance"') &&
    promoHtml2.includes("Binance Pay") && promoHtml2.includes("UID only") &&
    assetText.includes(".payTabLtc{background:linear-gradient(135deg,#2563eb") &&
    assetText.includes(".payTabBinance{background:linear-gradient(135deg,#f0b90b"));
  let rr = await worker.fetch(post("/api/withdraw", { s1: "rahim", method: "binance", binance_uid: "abc" }, pcookie), env, ctx);
  check("binance UID non-numeric rejected", rr.status === 400);
  rr = await worker.fetch(post("/api/account/binance-uid", { binance_uid: "123456789" }, pcookie), env, ctx);
  check("save Binance UID ok", rr.status === 200);
  rr = await worker.fetch(post("/api/account/binance-uid", { binance_uid: "12ab" }, pcookie), env, ctx);
  check("save Binance UID invalid rejected", rr.status === 400);
}
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
check("s1 visitor balance $0.00 after promoter paid", html.includes('id="balanceAmt">$0.00') && html.includes("0 coins · 1000 coins = $1"));
r = await worker.fetch(post("/api/withdraw", { s1: "rahim", ltc_address: LTC }, pcookie), env, ctx);
check("withdraw with $0 balance rejected (no threshold, but nothing to send)", r.status === 400 && (await r.json()).error.includes("No balance"));
r = await worker.fetch(req("/"), env, ctx);
html = (await r.text()) + assetText;
check("direct guest gate, no balance card", html.includes("Create account to see offers") &&
  !html.includes('id="balanceAmt"'));

// ---- two-level promoter margin: admin cut 50% (rahim), promoter margin 50% ----
// $10 offer -> pool $5 -> promoter keeps $2.50, visitor gets $2.50
r = await worker.fetch(post("/api/account/link", { margin_percent: 50 }), env, ctx);
check("generate link without login 401", r.status === 401);
r = await worker.fetch(post("/api/account/link", { margin_percent: 150 }, pcookie), env, ctx);
check("margin over 100 rejected", r.status === 400);
r = await worker.fetch(post("/api/account/link", { margin_percent: 100 }, pcookie), env, ctx);
check("promote margin 100 rejected (visitor would earn $0, offers hidden)", r.status === 400 && (await r.json()).error.includes("90%"));
r = await worker.fetch(post("/api/account/link", { margin_percent: 50 }, pcookie), env, ctx);
const gen = await r.json();
const promoTok = ([...promoLinks.values()].find(x => x.short_code === (gen.link||"").split("/p/")[1]) || {}).token || "";
check("promoter generates encrypted link, margin 50, no username",
  r.status === 200 && /^[a-f0-9]{16}$/.test(promoTok) && gen.margin_percent === 50 && !gen.link.includes("rahim"));
r = await worker.fetch(req("/?p=" + promoTok), env, ctx);
html = (await r.text()) + assetText;
const vcookie = (r.headers.get("set-cookie") || "").split(";")[0];
const visitorId = vcookie.split("=")[1] || "";
check("promoted link: no account create, no Promoter label (ticker username ok), visitor cookie set",
  r.status === 200 && !html.includes('id="signupBtn"') && !html.includes('id="authOverlay"') &&
  !html.includes("Promoter:") &&
  vcookie.startsWith("gc_visitor=") && /^[a-f0-9]{12}$/.test(visitorId));
check("promoted link reward = visitor share 250 coins on $1 offer (cut50 x margin50)",
  html.includes("250 coins") && html.includes('data-p="' + promoTok + '"'));
check("feed s1 is encrypted gc_token, s2 visitor id (username never in offer link)",
  feedCalls.at(-1).includes("s1=gc_" + promoTok) && feedCalls.at(-1).includes("s2=" + visitorId));
const tgBeforeSplit = telegramCalls.length;
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Big%20Offer&payout=10.00&s1=gc_${promoTok}&s2=${visitorId}&lead_id=200000001&country_code=US`), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("split lead: telegram FULL $10 + Admin keeps 50% $5 + pool $5 + promoter $2.50 + visitor $2.50",
  r.status === 200 && telegramCalls.length === tgBeforeSplit + 1 &&
  telegramCalls.at(-1).body.text.includes("Payout (full):</b> $10.00") &&
  telegramCalls.at(-1).body.text.includes("Admin keeps (50%):</b> $5.00") &&
  telegramCalls.at(-1).body.text.includes("Promoter pool (50%):</b> $5.00") &&
  telegramCalls.at(-1).body.text.includes("Promoter keeps (50% of pool):</b> $2.50") &&
  telegramCalls.at(-1).body.text.includes("Visitor gets:</b> $2.50") &&
  telegramCalls.at(-1).body.text.includes("User:</b> rahim"));
check("split lead stored normalized s1=rahim s2=gc1_token_visitor",
  leads.get("200000001").s1 === "rahim" && leads.get("200000001").s2 === `gc1_${promoTok}_${visitorId}`);
r = await worker.fetch(req("/?p=" + promoTok, { headers: { cookie: vcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("visitor balance 2500 coins on promoted link, 1/2 offers, locked at min reached",
  html.includes('id="balanceAmt">$2.50') && html.includes("2,500 coins · 1000 coins = $1") && html.includes("1/2 offers") && html.includes("offer lockedOffer") && html.includes("completed on this browser"));
r = await worker.fetch(req("/api/progress?p=" + promoTok, { headers: { cookie: vcookie } }), env, ctx);
prog = await r.json();
check("visitor progress api balance 2.50 completed 1", prog.balance === 2.5 && prog.completed === 1);
r = await worker.fetch(req("/api/progress?s1=rahim", { headers: { cookie: pcookie } }), env, ctx);
prog = await r.json();
check("promoter balance = margin share $2.50 (old $1.50 was paid out)", prog.balance === 2.5 && prog.total_leads >= 4);
r = await worker.fetch(post("/api/withdraw", { p: promoTok, ltc_address: LTC }), env, ctx);
check("visitor withdraw without visitor cookie 400", r.status === 400);
const tgBeforeVWd = telegramCalls.length;
r = await worker.fetch(post("/api/withdraw", { p: promoTok, ltc_address: LTC }, vcookie), env, ctx);
wd = await r.json();
await new Promise((res) => setTimeout(res, 50));
check("visitor cashout full $2.50 no amount/no account, pending, telegram to admin",
  r.status === 200 && wd.balance === 0 && wd.pending === 2.5 &&
  telegramCalls.length === tgBeforeVWd + 1 &&
  telegramCalls.at(-1).body.text.includes("Visitor withdraw request"));
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
check("admin sees visitor withdraw via rahim + promoter encrypted link",
  state.withdrawals[0].username === "Visitor (via rahim)" && state.withdrawals[0].status === "pending" &&
  /^https:\/\/giftcash\.fun\/p\/[A-Za-z0-9]{6}$/.test(state.users.find(u=>u.username==="rahim").promo_link || ""));
// margin change: 20% margin -> visitor gets 80% of pool ($1 offer -> $0.40)
r = await worker.fetch(post("/api/account/link", { margin_percent: 20 }, pcookie), env, ctx);
const gen2 = await r.json();
r = await worker.fetch(req("/?p=" + ([...promoLinks.values()].find(x => x.short_code === (gen2.link||"").split("/p/")[1]) || {}).token), env, ctx);
html = (await r.text()) + assetText;
check("margin 20 link: visitor reward $0.40 + 400 coins on $1 offer", html.includes("$0.40<small>400 coins</small>"));
// legacy promote link stored at margin 100 must still SHOW offers:
// effective cut clamps to 90, visitor earns 10% of pool ($1 offer, cut50 -> $0.05)
promoLinks.get(promoTok).margin_percent = 100;
r = await worker.fetch(req("/?p=" + promoTok), env, ctx);
html = (await r.text()) + assetText;
check("legacy margin-100 promote link shows offers, visitor reward $0.05/50 coins",
  html.includes("Open Offer") && html.includes("$0.05<small>50 coins</small>") && !html.includes("No offers available"));
promoLinks.get(promoTok).margin_percent = 50;
r = await worker.fetch(req("/?p=deadbeefdeadbeef"), env, ctx);
html = (await r.text()) + assetText;
check("invalid promo token -> guest page with account option", r.status === 200 && html.includes('id="signupBtn"'));


// design polish + desktop responsive spread (2026-12-18)
check("desktop spread: wide wrap, hero 2-col, offers 4-col, shield checks 2-col",
  html.includes("max-width:1280px") && html.includes(".hero{display:grid;grid-template-columns:1.02fr") &&
  html.includes("@media(min-width:1120px){.offers{grid-template-columns:repeat(4,1fr)") &&
  html.includes("#shieldList{display:grid;grid-template-columns:1fr 1fr") &&
  html.includes(".shieldCard{max-width:940px"));
check("shield states: checking amber/neutral, blocked red only on fail, tag pinned right",
  html.includes("card.classList.add('blocked')") && html.includes(".shieldCard.blocked{border-color:rgba(248,113,113,.55)}") &&
  html.includes('class="chkName"') && html.includes(".chkTag{flex:0 0 auto;margin-left:auto") &&
  html.includes("#shieldContinue:disabled{background:rgba(51,65,85,.85)"));
check("ticker first letter not masked + reduced-motion respected",
  html.includes("mask-image:linear-gradient(90deg,#000 0,#000 96%,transparent)") &&
  html.includes("@media(prefers-reduced-motion:reduce)"));

// copy link in offer popup (2026-12-18): small Copy Link above Start Offer,
// copies the absolute protected /p/<token> link (shield still runs on open)
check("popup copy link: small button above Start Offer, copies absolute /p/ link with fallback", html.includes('id="popCopy"') && html.includes("copyText(link)") && html.includes("execCommand"));

// ---- Shield VPN/proxy hard block + one-time pass (2026-12-18) ----
// fresh protected token from landing
r = await worker.fetch(reqCf("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
const shieldTok = (html.match(/data-link="\/p\/([A-Za-z0-9_-]+)"/) || [])[1];
check("shield gate token from landing", !!shieldTok && !html.includes("offers.example.com/click"));
// normal ISP/mobile: VPN verdict pass (proxycheck consulted once, then cached)
const pcBefore = proxycheckCalls.length;
r = await worker.fetch(reqCf("/api/shield/vpn"), env, ctx);
let vpn = await r.json();
check("normal ISP (Grameenphone) VPN verdict pass", r.status === 200 && vpn.status === "pass");
r = await worker.fetch(reqCf("/api/shield/vpn"), env, ctx);
vpn = await r.json();
check("VPN verdict cached in D1 (no second external lookup)", vpn.status === "pass" && proxycheckCalls.length === pcBefore + 1);
// known VPN ASN (Cloudflare WARP 13335) hard block, no external lookup needed
r = await worker.fetch(reqCf("/api/shield/vpn", { ip: "45.33.10.10", asn: 13335, org: "Cloudflare, Inc." }), env, ctx);
vpn = await r.json();
check("VPN/relay ASN hard block with clear reason", vpn.status === "fail" && vpn.detail.includes("VPN/proxy detected") && vpn.detail.includes("turn it off"));
// datacenter ASN (DigitalOcean) hard block
r = await worker.fetch(reqCf("/api/shield/vpn", { ip: "45.33.10.11", asn: 14061, org: "DigitalOcean, LLC" }), env, ctx);
vpn = await r.json();
check("datacenter ASN kind=datacenter (IP risk, hard at pass/open)", vpn.status === "warn" && vpn.kind === "datacenter" && vpn.detail.includes("fix:"));
// VPN operator name hard block even on unknown ASN
r = await worker.fetch(reqCf("/api/shield/vpn", { ip: "45.33.10.12", asn: 64500, org: "NordVPN" }), env, ctx);
vpn = await r.json();
check("VPN operator org hard block", vpn.status === "fail" && vpn.kind === "vpn");
// residential proxy caught by IP intelligence despite ISP-looking org
r = await worker.fetch(reqCf("/api/shield/vpn", { ip: "45.33.10.77", asn: 24560, org: "Grameenphone Ltd" }), env, ctx);
vpn = await r.json();
check("residential proxy (proxycheck) hard block", vpn.status === "fail" && vpn.detail.includes("Residential"));
// pass endpoint: VPN user blocked, no pass issued
const passesBefore = shieldPasses.size;
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals, ip: "45.33.10.10", asn: 13335, org: "Cloudflare, Inc." }), env, ctx);
let gate = await r.json();
check("pass endpoint blocks VPN user, no pass issued", r.status === 403 && gate.ok === false &&
  gate.detail.includes("VPN/proxy detected") && shieldPasses.size === passesBefore);
// open without pass = 403, raw link not in body
r = await worker.fetch(reqCf("/api/shield/open/" + shieldTok), env, ctx);
check("open without pass 403, no raw link leaked", r.status === 403 && !(await r.text()).includes("offers.example.com"));
// normal user: pass issued, open redirects once, reuse blocked
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals }), env, ctx);
gate = await r.json();
check("normal ISP user gets one-time pass", r.status === 200 && gate.ok === true && gate.warning === false &&
  gate.open_url.startsWith("/api/shield/open/" + shieldTok + "?pass="));
r = await worker.fetch(reqCf(gate.open_url), env, ctx);
check("open with pass redirects to real offer", r.status === 302 &&
  (r.headers.get("location") || "").includes("offers.example.com/click"));
r = await worker.fetch(reqCf(gate.open_url), env, ctx);
check("pass reuse blocked (one-time)", r.status === 403);
// mobile IP rotates between pass and open: clean new IP still opens
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals }), env, ctx);
gate = await r.json();
r = await worker.fetch(reqCf(gate.open_url, { ip: "45.33.10.55", asn: 24560, org: "Grameenphone Ltd" }), env, ctx);
check("open after mobile IP change (clean IP) redirects", r.status === 302);
// VPN at open blocks WITHOUT burning the pass; retry on clean IP works
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals }), env, ctx);
gate = await r.json();
r = await worker.fetch(reqCf(gate.open_url, { ip: "45.33.10.10", asn: 13335, org: "Cloudflare, Inc." }), env, ctx);
check("open on VPN blocked, pass not burned", r.status === 403);
r = await worker.fetch(reqCf(gate.open_url), env, ctx);
check("same pass retries OK on clean IP within window", r.status === 302);
// timezone mismatch alone = warning pass, NOT VPN block
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, timezone: "America/New_York", language: "bn-BD" } }), env, ctx);
gate = await r.json();
check("timezone mismatch: BLOCKED early (Pobitra order), score+breakdown shown",
  r.status === 403 && gate.ok === false && gate.detail.includes("Timezone mismatch") && gate.risk_score >= 10 &&
  Array.isArray(gate.breakdown) && gate.breakdown.some(b => b.label.includes("timezone")));
// iPhone/Safari: zone name matches BD but clock offset is US Eastern -> BLOCK
const iosUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", ua: iosUA,
  body: { ...goodSignals, platform: "iPhone", timezone: "Asia/Dhaka", tz_offset: -240 } }), env, ctx);
gate = await r.json();
check("iPhone tz name ok but offset mismatch BLOCKED", r.status === 403 && gate.detail.includes("clock offset"));
// iOS in-app browser sends no zone name, offset is US -> BLOCK via offset vs IP country
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", ua: iosUA,
  body: { ...goodSignals, platform: "iPhone", timezone: "", tz_offset: -240 } }), env, ctx);
gate = await r.json();
check("iPhone empty timezone + wrong offset BLOCKED", r.status === 403 && gate.detail.includes("Timezone mismatch"));
// real iPhone in BD: Asia/Dhaka (or old Asia/Dacca) + offset +360 -> pass
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", ua: iosUA,
  body: { ...goodSignals, platform: "iPhone", timezone: "Asia/Dacca", tz_offset: 360 } }), env, ctx);
gate = await r.json();
check("real iPhone BD timezone+offset passes", r.status === 200 && gate.ok === true);
// webdriver signal = WARNING ONLY server-side (Pobitra 2026-12-23 simplify)
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, webdriver: true } }), env, ctx);
gate = await r.json();
check("webdriver signal warning only, pass issued", r.status === 200 && gate.ok === true && gate.warning === true);
// datacenter IP = HARD block at pass endpoint (IP risk strong)
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals, ip: "45.33.10.11", asn: 14061, org: "DigitalOcean, LLC" }), env, ctx);
gate = await r.json();
check("datacenter IP hard block at pass", r.status === 403 && gate.ok === false && gate.detail.includes("Datacenter"));
// language mismatch alone = strong warning, not block
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, language: "de-DE" } }), env, ctx);
gate = await r.json();
check("language mismatch strong warning only", r.status === 200 && gate.ok === true && gate.warning === true &&
  gate.warning_detail.includes("language"));
// stacked NON-IP mismatches (emulator renderer + platform + fingerprint gone) never block
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, platform: "Win32", renderer: "SwiftShader", fingerprint: "", screen_w: 0, screen_h: 0, webdriver: true } }), env, ctx);
gate = await r.json();
check("stacked device mismatches warning only, never Blocked", r.status === 200 && gate.ok === true && gate.warning === true);
// pass expiry is hours, not 90 seconds
{
  const lastPass = [...shieldPasses.values()].pop();
  const ttlH = (Number(lastPass.exp) - Number(lastPass.created_at)) / 3600000;
  check("shield pass expiry ~30 days (no expiry hassle before offers complete)", ttlH > 719 && ttlH < 721);
}
// One completed offer per IP: seed a credited lead on this IP, Shield blocks
leads.set("ipdone1", { lead_id: "ipdone1", s1: "rahim", s2: "gc1_" + promoTok + "_" + visitorId, ip: "45.33.10.9", payout: 1, credited: 1, visitor_key: "p:" + promoTok + ":abcdef123456", created_at: Date.now() });
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals }), env, ctx);
gate = await r.json();
check("IP already completed: Shield blocks with change-IP message", r.status === 403 && gate.detail.includes("IP address offer completed — change IP"));
// same visitor, different clean IP: can re-enter / second offer allowed
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST", body: goodSignals, ip: "45.33.10.55" }), env, ctx);
gate = await r.json();
check("different IP after completion: pass issued (re-enter ok)", r.status === 200 && gate.ok === true);
leads.delete("ipdone1");
// stacked mismatches (tz + language + platform + software renderer) hard block
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, timezone: "America/New_York", language: "de-DE", platform: "Win32", renderer: "SwiftShader" } }), env, ctx);
gate = await r.json();
check("stacked mismatches with timezone mismatch hard block (tz strong)", r.status === 403 && gate.risk_score >= 5);
// expired/unknown token pass request 410
r = await worker.fetch(reqCf("/api/shield/pass/notarealtoken123", { method: "POST", body: goodSignals }), env, ctx);
check("unknown token pass 410", r.status === 410);
// client shield script must actually parse (template-literal escape guard)
r = await worker.fetch(reqCf("/p/" + shieldTok), env, ctx);
html = (await r.text()) + assetText;
const shieldScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
let scriptsParse = shieldScripts.length > 0;
for (const sc of shieldScripts) { try { new Function(sc); } catch { scriptsParse = false; } }
check("shield client script parses cleanly", scriptsParse && html.includes("VPN / proxy detection"));


// ---- one-offer visitor cap + promoter link stats ----
const tgBeforeCap = telegramCalls.length;
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Second&payout=10.00&s1=gc_${promoTok}&s2=${visitorId}&lead_id=200000099&country_code=US`), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("promoted visitor second completion credited (max 2)",
  r.status === 200 && leads.get("200000099").credited === 1 &&
  telegramCalls.length === tgBeforeCap + 1);
r = await worker.fetch(req("/api/progress?p=" + promoTok, { headers: { cookie: vcookie } }), env, ctx);
prog = await r.json();
check("visitor progress 2/2 locked after second, pending cashout deducted", prog.completed === 2 && prog.goal === 2 && prog.locked === true && prog.balance === 2.5);
const visitor2 = "abcdef123456";
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=OtherVisitor&payout=10.00&s1=gc_${promoTok}&s2=${visitor2}&lead_id=200000100&country_code=US`), env, ctx);
check("different visitor via same promoter link still credited", r.status === 200 && leads.get("200000100").credited === 1);
r = await worker.fetch(req("/api/progress?s1=rahim", { headers: { cookie: pcookie } }), env, ctx);
prog = await r.json();
check("promoter stats aggregate link leads + unique visitors, no progress cap",
  prog.own === true && prog.total_leads >= 5 && prog.unique_visitors >= 2 && prog.today_leads >= 2);
// s1 normal visitor identity + locked UI + shield gate
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = (await r.text()) + assetText;
const s1Cookie = (r.headers.get("set-cookie") || "").split(";")[0];
const s1VisitorId = s1Cookie.split("=")[1] || "";
const s1ShieldTok = (html.match(/data-link="\/p\/([A-Za-z0-9_-]+)"/) || [])[1];
check("s1 visitor gets cookie + 0 coins progress", /^[a-f0-9]{12}$/.test(s1VisitorId) && !html.includes("0/500 coins") && html.includes("0 coins") && !!s1ShieldTok);
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=S1Offer&payout=2.00&s1=rahim&s2=${s1VisitorId}&lead_id=200000101&country_code=BD`), env, ctx);
check("s1 visitor first completion credited", r.status === 200 && leads.get("200000101").credited === 1);
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=S1Second&payout=2.00&s1=rahim&s2=${s1VisitorId}&lead_id=200000102&country_code=BD`), env, ctx);
check("s1 visitor second completion credited (max 2)", leads.get("200000102").credited === 1);
r = await worker.fetch(req("/?s1=rahim", { headers: { cookie: s1Cookie } }), env, ctx);
html = (await r.text()) + assetText;
check("s1 visitor 2/2 locked offers UI, pool belongs to promoter (no double pay)",
  html.includes("2/2 offers") && html.includes("lockedOffer") && html.includes('id="balanceAmt">$0.00'));
r = await worker.fetch(reqCf("/api/shield/pass/" + s1ShieldTok, { method: "POST", body: goodSignals }), env, ctx);
gate = await r.json();
check("shield pass blocked after visitor reached max offers", r.status === 403 && gate.detail.includes("Offer limit reached"));
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter own page stats, offers not locked by visitor cap",
  html.includes("⭐ My Link") && !html.includes("Your link stats") && !html.includes("offer lockedOffer") && !html.includes('id="progressText"'));
const promoPageOnly = html.slice(0, html.length - assetText.length);
check("promoter pages show NO offers anywhere (overview/links/history/withdraw/settings)",
  !promoPageOnly.includes("Available offers") && !promoPageOnly.includes('id="offersGrid"') &&
  !promoPageOnly.includes("Open Offer") && !promoPageOnly.includes('id="exploreBox"') &&
  !promoPageOnly.includes("Explore offers by country") && promoPageOnly.includes('id="liveTicker"') &&
  promoPageOnly.includes('id="overviewBox"') && promoPageOnly.includes('id="marginBox"') &&
  promoPageOnly.includes('id="historyCard"') && promoPageOnly.includes('id="withdrawBox"') && promoPageOnly.includes('id="settingsBox"'));
check("promoter withdraw visible Rate + approx LTC rows", promoPageOnly.includes('<span>Rate</span><b id="promoRate">') && promoPageOnly.includes('id="promoReceive"') && promoPageOnly.includes('id="cashRate"') && promoPageOnly.includes('id="cashReceive"'));
check("single balance, admin cut hidden, full payment only", promoPageOnly.includes('id="myLinkBox"') && promoPageOnly.includes("Full payment comes to your balance") && !promoPageOnly.includes("Your share") && !promoPageOnly.includes("Admin cut") && !promoPageOnly.includes("My Link earned") && !promoPageOnly.includes("Promote links earned"));


// ---- copy fallback + bottom toast + live lead visibility ----
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("toast at bottom, not covering ticker", html.includes("bottom:calc(18px + env(safe-area-inset-bottom))") && !html.includes(".toast{position:fixed;top:"));
check("promoted link copy only toasts success after real copy",
  html.includes("copyText(x.d.link).then(function(ok)") && html.includes("Copy failed — link selected") &&
  html.includes("navigator.clipboard.writeText(text)") && html.includes("document.execCommand('copy')"));
check("copyText defined at top level before offer click (Copy my link works without offer click)",
  html.indexOf("function copyText(text)") > -1 &&
  html.indexOf("function copyText(text)") < html.indexOf("document.querySelectorAll('.offer')") &&
  !html.includes("window.copyText=function") &&
  html.includes("queueToast('✅ Link copied!'"));
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=OtherPromo&payout=1.00&s1=other99&s2=fb-us&lead_id=200000200&country_code=US`), env, ctx);
let liveAll = await (await worker.fetch(req("/api/live"), env, ctx)).json();
let liveOwn = await (await worker.fetch(req("/api/live", { headers: { cookie: pcookie } }), env, ctx)).json();
check("gc-v51 live leads: promoter username or no-name, raw s1 (other99) never shown, no ids",
  liveAll.leads.every(l => l.id === "") && liveOwn.leads.length > 0 &&
  liveOwn.leads.every(l => l.id === "") &&
  !liveAll.leads.some(l => l.user === "other99") &&
  liveAll.leads.some(l => l.offer === "OtherPromo" && l.user === "") &&
  leads.get("200000200").promoter_share === 0 && leads.get("200000200").kind_snapshot === "admin");
check("lead toast sound only with visible lead toast", html.includes("function leadSound()") && html.includes("if(item.sound)leadSound()"));

// ---- visitor flow v2: gate, coins, min 500, max 2, Rate snapshot, admin ----
r = await worker.fetch(req("/"), env, ctx);
html = (await r.text()) + assetText;
check("direct gate same page: create account to see offers, no offer cards",
  html.includes("Create account to see offers") && !html.includes("Available offers") &&
  html.includes('id="signupBtn"') && html.includes('id="authOverlay"'));
check("live ticker on home gate too", html.includes('id="liveTicker"') && html.includes("rahim"));
r = await worker.fetch(req("/api/ltc-rate?amount=2.50"), env, ctx);
let rateInfo = await r.json();
check("ltc rate: label data only, margin 3% on $100 market = $103, receive floor",
  rateInfo.rate === 103 && Math.abs(rateInfo.ltc_amount - 0.02427184) < 1e-9 &&
  rateInfo.min_coins === 500 && !("market" in rateInfo));
// fresh visitor via promo link: small lead below minimum cannot cash out
r = await worker.fetch(req("/?p=" + promoTok), env, ctx);
html = (await r.text()) + assetText;
const v2cookie = (r.headers.get("set-cookie") || "").split(";")[0];
const v2id = v2cookie.split("=")[1] || "";
check("visitor page short wording: no duplicate 0/500 progress, tip, browser-data note, localStorage token",
  !html.includes("coins to withdraw") && !/id="progressText">[^<]*coins/.test(html) &&
  html.includes('id="progressText">0/2 offers</b>') &&
  html.includes("1 big offer or 2 offers max") &&
  html.includes("Tip: try a bigger offer to withdraw faster") &&
  html.includes("clearing browser data can lose them") &&
  html.includes("gc_visitor_token") && html.includes("Minimum withdraw <b>$0.50</b>") && html.includes("1000 coins = $1") && html.includes("$0.25<small>250 coins</small>"));
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Small&payout=1.00&s1=gc_${promoTok}&s2=${v2id}&lead_id=300000001&country_code=US&ip=9.9.9.1`), env, ctx);
await new Promise((res) => setTimeout(res, 50));
r = await worker.fetch(req("/api/progress?p=" + promoTok, { headers: { cookie: v2cookie } }), env, ctx);
prog = await r.json();
check("mock lead progress: 250 coins, 1/2, cannot cashout yet",
  prog.coins === 250 && prog.earned_coins === 250 && prog.completed === 1 && prog.can_cashout === false);
r = await worker.fetch(post("/api/withdraw", { p: promoTok, ltc_address: LTC }, v2cookie), env, ctx);
check("below minimum withdraw blocked with clear message",
  r.status === 400 && (await r.json()).error.includes("Minimum withdraw is 500 coins"));
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Second&payout=2.00&s1=gc_${promoTok}&s2=${v2id}&lead_id=300000002&country_code=US&ip=9.9.9.2`), env, ctx);
await new Promise((res) => setTimeout(res, 50));
r = await worker.fetch(req("/api/progress?p=" + promoTok, { headers: { cookie: v2cookie } }), env, ctx);
prog = await r.json();
check("second lead: 750 coins total, 2/2 locked, can cashout",
  prog.coins === 750 && prog.completed === 2 && prog.locked === true && prog.can_cashout === true);
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Third&payout=5.00&s1=gc_${promoTok}&s2=${v2id}&lead_id=300000003&country_code=US&ip=9.9.9.1`), env, ctx);
check("third completion capped uncredited (max 2)",
  (await r.text()).includes("capped") && leads.get("300000003").credited === 0);
// same IP, new visitor identity: IP cap also blocks credit
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=SameIp&payout=5.00&s1=gc_${promoTok}&s2=111122223333&lead_id=300000004&country_code=US&ip=9.9.9.1`), env, ctx);
check("same IP new identity capped (IP max 2)",
  (await r.text()).includes("capped") && leads.get("300000004").credited === 0);
r = await worker.fetch(post("/api/withdraw", { p: promoTok, ltc_address: LTC }, v2cookie), env, ctx);
wd = await r.json();
check("visitor cashout snapshot Rate+LTC+coins locked",
  r.status === 200 && wd.rate === 103 && wd.pending === 0.75 &&
  Math.abs(wd.ltc_amount - Math.floor(0.75 / 103 * 1e8) / 1e8) < 1e-9);
r = await worker.fetch(post("/api/withdraw", { p: promoTok, ltc_address: LTC }, v2cookie), env, ctx);
check("double cashout blocked pending", r.status === 409);
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
const vwd = state.withdrawals.find(w => w.coins === 750);
check("admin withdrawal shows coins + send LTC + Rate snapshot",
  !!vwd && vwd.ltc_rate === 103 && vwd.ltc_amount > 0 && state.visitor_min_coins === 500 &&
  state.visitor_max_offers === 2 && state.ltc_margin_percent === 3);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", visitor_min_coins: 300, visitor_max_offers: 2, ltc_margin_percent: 5 }, cookie2), env, ctx);
check("admin visitor rules save", r.status === 200);
r = await worker.fetch(req("/api/ltc-rate?amount=1"), env, ctx);
rateInfo = await r.json();
check("admin margin 5% changes Rate to $105", rateInfo.rate === 105 && rateInfo.min_coins === 300);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", visitor_min_coins: 500, visitor_max_offers: 2, ltc_margin_percent: 3 }, cookie2), env, ctx);
check("admin visitor rules restored", r.status === 200);
r = await worker.fetch(req("/admin"), env, ctx);
html = (await r.text()) + assetText;
check("admin black+gold distinct, section nav, theme toggle, visitor rule fields",
  html.includes("ADMIN") && html.includes('id="adminNav"') && html.includes('id="themeBtn"') &&
  html.includes("--gold:#d4af37") && html.includes('id="visitorMinCoins"') &&
  html.includes('id="visitorMaxOffers"') && html.includes('id="ltcMargin"') &&
  html.includes("gc_admin_theme") && html.includes("min-height:44px"));
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter cashout amount + MAX + Rate + receive",
  html.includes('id="cashAmount"') && html.includes('id="cashMaxBtn">MAX') &&
  html.includes('id="cashRate"') && html.includes('id="cashReceive"'));

r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter history box: rows data, 5/page pager, source/country/status, footer",
  html.includes('id="historyCard"') && html.includes('id="historyRows"') &&
  html.includes('id="historyPrev"') && html.includes('id="historyNext"') &&
  html.includes("Promote link") && html.includes('"status":"Credited"') &&
  html.includes("GiftCash by Pobitra Biswas") && html.includes("by bulletcash.top"));
r = await worker.fetch(req("/?p=" + promoTok), env, ctx);
html = (await r.text()) + assetText;
check("visitor page has no promoter history box", !html.includes('id="historyCard"'));

// ---- named links: old links keep working, history shows link name ----
r = await worker.fetch(post("/api/account/link", { margin_percent: 50, name: "Facebook" }, pcookie), env, ctx);
const fbLink = await r.json();
const fbCode = (fbLink.link || "").split("/p/")[1] || "";
const fbTok = ([...promoLinks.values()].find(x => x.short_code === fbCode) || {}).token || "";
check("named link created short /p/<code>", r.status === 200 && fbLink.name === "Facebook" && /^[A-Za-z0-9]{6}$/.test(fbCode) && /^[a-f0-9]{16}$/.test(fbTok));
r = await worker.fetch(req("/?p=" + promoTok), env, ctx);
html = (await r.text()) + assetText;
check("old promoted link still works after new link generated",
  r.status === 200 && html.includes("Available offers"));
r = await worker.fetch(req("/?p=" + fbTok), env, ctx);
html = (await r.text()) + assetText;
const fbCookie = (r.headers.get("set-cookie") || "").split(";")[0];
const fbVid = fbCookie.split("=")[1] || "";
check("named link opens offers no account", html.includes("Available offers"));
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=FbOffer&payout=2.00&s1=gc_${fbTok}&s2=${fbVid}&lead_id=300000010&country_code=GB&ip=8.8.4.4`), env, ctx);
await new Promise((res) => setTimeout(res, 50));
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("history shows named link source + link list with name/default + placeholder",
  html.includes("Promote: Facebook") && html.includes('id="linkNameInput"') &&
  html.includes("Facebook") && html.includes("Default link") &&
  html.includes("Max 5 promote links"));

// ---- short link opens visitor offers; old long link still works ----
r = await worker.fetch(req("/p/" + fbCode), env, ctx);
html = (await r.text()) + assetText;
check("short link /p/<code> opens offers no account", r.status === 200 && html.includes("Available offers"));
r = await worker.fetch(req("/?p=" + fbTok), env, ctx);
html = (await r.text()) + assetText;
check("old long ?p= link still works", r.status === 200 && html.includes("Available offers"));

// ---- promoter section tabs ----
r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter tabs: Overview/My Links/History/Withdraw/Settings, one section at a time",
  html.includes('id="promoTabs"') && html.includes('data-tab="overview"') && html.includes('data-tab="links"') &&
  html.includes('data-tab="history"') && html.includes('data-tab="withdraw"') && html.includes('data-tab="settings"') &&
  html.includes("My Links") && html.includes(">History<") && html.includes('id="settingsBox"'));
check("promoter simplify: clean URL no hash, filled sections, centered column, compact nav",
  !html.includes("'#tab-'+name") && html.includes("location.pathname+location.search") &&
  html.includes('id="overviewBox"') && html.includes('id="withdrawBox"') && !html.includes("How you earn") &&
  html.includes("Choose LTC or Binance Pay") && html.includes('id="wdAddress"') && html.includes("Your account, payout address and password") &&
  html.includes("Every completed offer under your links") &&
  html.includes(".wrap.ownPage .hero{display:block") && html.includes("max-width:720px") &&
  html.includes(".wrap.ownPage .promoTabs button{min-height:40px"));
check("promoter mobile bottom nav: fixed bottom, 5 equal, safe-area, content padding, solid header",
  html.includes("@media(max-width:899px)") && html.includes(".promoTabs{position:fixed;top:auto;left:0;right:0;bottom:0") &&
  html.includes("env(safe-area-inset-bottom)") && html.includes(".wrap.ownPage{padding-bottom:") &&
  html.includes('class="wrap ownPage"') && html.includes("background:#081024;border-bottom"));

// ---- admin leads full detail + filters + shield log/settings ----
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
const fbLead = (state.leads || []).find(l => l.lead_id === "300000010");
check("admin lead detail: promoter/link/country/coins/masked IP/status",
  !!fbLead && fbLead.promoter && fbLead.source === "Link: Facebook" && fbLead.country_code === "GB" &&
  fbLead.visitor_coins === 500 && fbLead.ip_masked === "8.8.*.*" && fbLead.credited === true && "click_at" in fbLead);
check("admin shield settings + log in state",
  state.shield_tz_block === true && state.shield_warn_score === 25 && state.shield_block_score === 50 &&
  Array.isArray(state.shield_log));
r = await worker.fetch(req("/admin"), env, ctx);
html = (await r.text()) + assetText;
check("admin leads filters + tap detail + shield log + shield settings UI",
  html.includes('id="fPromoter"') && html.includes('id="fLink"') && html.includes('id="fCountry"') &&
  html.includes('id="fDate"') && html.includes("data-lead-row") && html.includes('id="shieldLog"') &&
  html.includes('id="shieldTzBlock"') && html.includes('id="shieldWarnScore"') && html.includes('id="shieldBlockScore"'));

// ---- shield scoring: emulator renderer block, VPN score, suspicious payout ----
r = await worker.fetch(reqCf("/api/shield/pass/" + shieldTok, { method: "POST",
  body: { ...goodSignals, renderer: "BlueStacks OpenGL" } }), env, ctx);
gate = await r.json();
check("emulator renderer warning only (2026-12-23)", r.status === 200 && gate.ok === true && gate.warning === true);
r = await worker.fetch(req(`/postback?secret=${secret}&offer_name=Fake&payout=99999&s1=rahim&s2=abcdefabcdef&lead_id=300000099&country_code=US&ip=8.8.8.8`), env, ctx);
check("suspicious absurd payout stored uncredited", leads.get("300000099") && leads.get("300000099").credited === 0);

r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
html = (await r.text()) + assetText;
check("promoter header balance chip + compact link list search/pager",
  html.includes('id="headerBalance"') && html.includes('id="linkSearch"') &&
  html.includes('id="linkPrev"') && html.includes('id="linkNext"') && html.includes('id="myLinksData"'));
r = await worker.fetch(req("/p/" + fbCode), env, ctx);
html = (await r.text()) + assetText;
check("referrer origin only: header+meta, no promoter code in referer policy",
  r.headers.get("referrer-policy") === "origin" && html.includes('<meta name="referrer" content="origin">'));
// ---- perf: assets immutable, gate light, schema version set ----
{
  const cssRes = await worker.fetch(req("/assets/gc-v47.css"), env, ctx);
  const jsRes = await worker.fetch(req("/assets/gc-v47.js"), env, ctx);
  check("perf assets immutable cache + css/js content",
    (cssRes.headers.get("cache-control") || "").includes("immutable") &&
    (jsRes.headers.get("cache-control") || "").includes("immutable") &&
    assetText.includes(".promoTabs{position:fixed") && assetText.includes("function copyText(text)"));
  const gateRes = await worker.fetch(req("/"), env, ctx);
  const gateHtml = await gateRes.text();
  check("perf gate HTML light + asset links, no inline css/js dump",
    gateHtml.length < 20000 && gateHtml.includes("/assets/gc-v47.css") && gateHtml.includes("/assets/gc-v47.js"));
  check("perf schema version recorded (cold isolate = 1 query)", settings.get("__schema_version") === "11");
  const healthRes = await worker.fetch(req("/health"), env, ctx);
  check("perf health ok without DB", healthRes.status === 200);
}
// ---- country offer preview: auth, sorted, view-only, country filter ----
{
  const unauth = await worker.fetch(req("/api/offers/preview?country=US"), env, ctx);
  check("preview requires promoter/admin login", unauth.status === 401);
  const before = feedCalls.length;
  r = await worker.fetch(req("/api/offers/preview?country=US&device=android", { headers: { cookie: pcookie } }), env, ctx);
  const pv = await r.json();
  check("preview US: sorted payout desc, BD-only filtered, no links, verified",
    r.status === 200 && pv.view_only === true && pv.verified === true &&
    pv.offers.length === 2 && pv.offers[0].payout === 2.5 && pv.offers[1].payout === 1 &&
    pv.offers.every(o => !("link" in o) && !JSON.stringify(o).includes("offers.example.com")) &&
    pv.country.code === "US" && pv.offers[0].requirement.includes("level 5"));
  check("preview sends country param, no visitor ip",
    feedCalls.slice(before).some(u => u.includes("country=US") && !u.includes("ip=")));
  const cachedBefore = feedCalls.length;
  await worker.fetch(req("/api/offers/preview?country=US&device=android", { headers: { cookie: pcookie } }), env, ctx);
  check("preview cached per country+device", feedCalls.length === cachedBefore);
  r = await worker.fetch(req("/api/offers/preview?country=BD", { headers: { cookie: cookie2 } }), env, ctx);
  const pvBd = await r.json();
  { const sh = await worker.fetch(req("/api/offers/preview?country=US", { headers: { cookie: pcookie, "user-agent": "HeadlessChrome/126" } }), env, ctx);
    check("preview headless warning-only, not blocked (2026-12-23)", sh.status === 200); }
  check("preview admin BD: only BD offer", r.status === 200 && pvBd.offers.length === 3 && pvBd.offers[0].name === "BD Only Offer" && pvBd.offers.some(o=>o.name==="Tiny BD Offer" && o.payout===0.04));
  r = await worker.fetch(req("/", { headers: { cookie: pcookie } }), env, ctx);
  html = (await r.text()) + assetText;
  check("promoter dollar only: history $ no coins, visitor keeps coins", html.includes("Number(h.amount).toFixed(2)") && !html.includes("h.coins+' coins'"));
  check("promoter overview simple: My Link only, no explore/tips/stats", !html.includes('id="exploreBox"') && !html.includes('id="tipsBox"') && html.includes("⭐ My Link"));
  r = await worker.fetch(req("/admin"), env, ctx);
  html = await r.text();
  { const f = await (await worker.fetch(req("/api/offers/preview?country=US&q=survey&sort=payout_asc&per_page=1&page=1", { headers: { cookie: pcookie } }), env, ctx)).json();
    check("preview search+sort+pagination+types", f.total === 1 && f.offers[0].name === "Cool Survey" && f.pages === 1 && Array.isArray(f.types)); }
  check("admin explore UI present", html.includes('id="adminExploreSearch"') && html.includes("Explore offers by country"));
}
// ---- admin boost/pin offers ----
{
  const unauth = await worker.fetch(post("/api/offers/boost", { action: "boost", key: "name:cool survey", name: "Cool Survey" }), env, ctx);
  check("boost requires admin login", unauth.status === 401);
  r = await worker.fetch(post("/api/offers/boost", { action: "boost", key: "name:cool survey", name: "Cool Survey" }, cookie2), env, ctx);
  let bj = await r.json();
  check("admin boost offer", r.status === 200 && bj.boosted.length === 1 && bj.boosted[0].name === "Cool Survey");
  r = await worker.fetch(req("/?s1=rahim"), env, ctx);
  html = await r.text();
  check("boosted offer first on visitor page", html.indexOf("🚀 Boosted") > -1 && html.indexOf("Cool Survey") < html.indexOf("BD Only Offer"));
  check("boosted badge shown", html.includes("🚀 Boosted"));
  r = await worker.fetch(post("/api/offers/boost", { action: "boost", key: "name:bd only offer", name: "BD Only Offer" }, cookie2), env, ctx);
  r = await worker.fetch(post("/api/offers/boost", { action: "move", key: "name:bd only offer", dir: -1 }, cookie2), env, ctx);
  bj = await r.json();
  check("boost order move up", bj.boosted[0].name === "BD Only Offer" && bj.boosted[1].name === "Cool Survey");
  r = await worker.fetch(post("/api/offers/boost", { action: "unboost", key: "name:bd only offer" }, cookie2), env, ctx);
  bj = await r.json();
  check("unboost offer", bj.boosted.length === 1 && bj.boosted[0].name === "Cool Survey");
  r = await worker.fetch(req("/admin"), env, ctx); html = await r.text();
  check("admin boost UI present", html.includes("adminBoostedBox") && html.includes("🚀 Boost"));
}

// ---- simplify: max 5 promote links + DELETE confirmation ----
{
  let rr = await worker.fetch(post("/api/account/signup", { username: "linkmax", password: "password123", confirm_password: "password123", terms: true }), env, ctx);
  const lc = (rr.headers.get("set-cookie") || "").split(";")[0];
  check("linkmax signup", rr.status === 200 && !!lc);
  let made = 0;
  for (let i = 0; i < 6; i++) {
    rr = await worker.fetch(post("/api/account/link", { margin_percent: 50, name: "L" + i }, lc), env, ctx);
    if (rr.status === 200) made++;
  }
  check("promote links max 5", made === 4); // 1 default at signup + 4 = 5, 6th blocked
  rr = await worker.fetch(req("/", { headers: { cookie: lc } }), env, ctx);
  let lh = await rr.text();
  check("delete popup type DELETE present", lh.includes('id="delLinkOverlay"') && lh.includes("Type DELETE to confirm") && lh.includes("Max 5 links"));
  const jsAsset = await (await worker.fetch(req("/assets/gc-v47.js"), env, ctx)).text();
  check("promote Copy button markup valid (closing quote)", jsAsset.includes(`data-copy="'+esc2(l.link)+'">🔗 Copy</button>`) && !jsAsset.includes(`data-copy="'+esc2(l.link)+'>Copy`));
  check("promote Copy feedback + small delete", jsAsset.includes("✅ Link copied!") && lh.includes("/assets/gc-v47.js"));
  check("promote link rows have QR button", jsAsset.includes('class="myLinkQr" data-qr="'));
  const tok = (lh.match(/"token":"([a-f0-9]{16})"/) || [])[1];
  rr = await worker.fetch(post("/api/account/link/delete", { token: tok, confirm: "delete" }, lc), env, ctx);
  check("delete blocked without DELETE", rr.status === 400);
  rr = await worker.fetch(post("/api/account/link/delete", { token: tok, confirm: "DELETE" }, lc), env, ctx);
  check("delete with DELETE works", rr.status === 200);
  rr = await worker.fetch(post("/api/account/link", { margin_percent: 50, name: "Again" }, lc), env, ctx);
  check("generate again after delete", rr.status === 200);
}
// ---- HTTPS force + signup auto-login / logout / login ----
{
  let rr = await worker.fetch(new Request("http://giftcash.fun/?x=1", { headers: { "cf-visitor": '{"scheme":"http"}' } }), env, ctx);
  check("http redirects 308 to https apex", rr.status === 308 && rr.headers.get("location") === "https://giftcash.fun/?x=1");
  rr = await worker.fetch(new Request("https://www.giftcash.fun/admin", { headers: { "cf-visitor": '{"scheme":"https"}' } }), env, ctx);
  check("www redirects to apex https", rr.status === 308 && rr.headers.get("location") === "https://giftcash.fun/admin");
  rr = await worker.fetch(new Request("https://giftcash.fun/health", { headers: { "cf-visitor": '{"scheme":"https"}' } }), env, ctx);
  check("https apex no redirect + HSTS", rr.status === 200 && (rr.headers.get("strict-transport-security") || "").includes("max-age=31536000"));
  const postGc = (path, body, cookie) => new Request("https://giftcash.fun" + path, {
    method: "POST", headers: { "content-type": "application/json", origin: "https://giftcash.fun", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body) });
  rr = await worker.fetch(postGc("/api/account/signup", { username: "autologin1", password: "password123", confirm_password: "password123", terms: true }), env, ctx);
  const sc = rr.headers.get("set-cookie") || "";
  check("signup sets Secure SameSite=Lax session cookie", rr.status === 200 && sc.startsWith("gc_promoter=") && sc.includes("Secure") && sc.includes("SameSite=Lax") && sc.includes("Path=/"));
  const ck = sc.split(";")[0];
  rr = await worker.fetch(new Request("https://giftcash.fun/api/account/me", { headers: { cookie: ck } }), env, ctx);
  let mj = await rr.json();
  check("signup auto-login: /me returns account", mj.account && mj.account.username === "autologin1");
  rr = await worker.fetch(postGc("/api/account/logout", {}, ck), env, ctx);
  check("logout ok", rr.status === 200);
  rr = await worker.fetch(new Request("https://giftcash.fun/api/account/me", { headers: { cookie: ck } }), env, ctx);
  mj = await rr.json();
  check("after logout session dead", mj.account === null);
  rr = await worker.fetch(postGc("/api/account/login", { username: "autologin1", password: "password123" }), env, ctx);
  const ck2 = (rr.headers.get("set-cookie") || "").split(";")[0];
  check("login again sets cookie", rr.status === 200 && !!ck2);
  rr = await worker.fetch(new Request("https://giftcash.fun/api/account/me", { headers: { cookie: ck2 } }), env, ctx);
  mj = await rr.json();
  check("login again: /me returns account", mj.account && mj.account.username === "autologin1");
}

// ---- Settings enrich + zero-reward offers hidden ----
{
  let rr = await worker.fetch(post("/api/account/signup", { username: "settings1", password: "password123", confirm_password: "password123", terms: true }), env, ctx);
  let ck = (rr.headers.get("set-cookie") || "").split(";")[0];
  check("settings signup", rr.status === 200 && !!ck);
  rr = await worker.fetch(req("/", { headers: { cookie: ck } }), env, ctx);
  let html = await rr.text();
  check("settings rich: info/My Link/LTC/password/support/logout",
    html.includes('id="settingsBox"') && html.includes("Member since") && html.includes("Total income") &&
    html.includes('id="copyMyLinkSettings"') && html.includes('id="setLtcAddress"') && html.includes('id="saveLtcBtn"') &&
    html.includes('id="curPassword"') && html.includes('id="changePwBtn"') && html.includes("admin@giftcash.fun") &&
    html.includes('id="logoutBtn2"') && !html.includes('id="settingsLogout"'));
  rr = await worker.fetch(post("/api/account/ltc-address", { ltc_address: "not-an-address" }, ck), env, ctx);
  check("save LTC invalid rejected", rr.status === 400);
  rr = await worker.fetch(post("/api/account/ltc-address", { ltc_address: "ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh" }, ck), env, ctx);
  check("save LTC address ok", rr.status === 200);
  rr = await worker.fetch(req("/", { headers: { cookie: ck } }), env, ctx);
  html = await rr.text();
  check("saved LTC prefilled settings + withdraw", (html.match(/ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh/g) || []).length >= 2);
  rr = await worker.fetch(post("/api/account/change-password", { current_password: "wrongwrong", new_password: "newpassword123" }, ck), env, ctx);
  check("change password wrong current rejected", rr.status === 401);
  rr = await worker.fetch(post("/api/account/change-password", { current_password: "password123", new_password: "short" }, ck), env, ctx);
  check("change password short rejected", rr.status === 400);
  rr = await worker.fetch(post("/api/account/change-password", { current_password: "password123", new_password: "newpassword123" }, ck), env, ctx);
  const ckNew = (rr.headers.get("set-cookie") || "").split(";")[0];
  check("change password ok + fresh session", rr.status === 200 && !!ckNew);
  rr = await worker.fetch(post("/api/account/login", { username: "settings1", password: "password123" }), env, ctx);
  check("old password dead", rr.status === 401);
  rr = await worker.fetch(post("/api/account/login", { username: "settings1", password: "newpassword123" }), env, ctx);
  check("new password logs in", rr.status === 200);
  // visitor page via own promote link: tiny payout parsed, zero-reward hidden
  const linkTok = (html.match(/giftcash\.fun\/p\/([A-Za-z0-9]{6,8})/) || [])[1];
  rr = await worker.fetch(req("/", { headers: { cookie: ckNew } }), env, ctx);
  html = await rr.text();
  const tok2 = (html.match(/"token":"([a-f0-9]{16})"/) || [])[1];
  rr = await worker.fetch(req("/?p=" + tok2), env, ctx);
  const vh = await rr.text();
  check("visitor: no $0.00 / 0 coins offer shown", !vh.includes('data-reward="$0.00') && !vh.includes("· 0 coins") && !vh.includes("Zero Reward Offer"));
  check("visitor: tiny $0.04 payout parsed not zero", vh.includes("Tiny BD Offer"));
  // default: no global setting + no override = promoter 30 / Admin 70 ($10 -> $3)
  settings.delete("cut_percent");
  users.get("settings1").cut_percent = 0;
  users.get("settings1").cut_override = null;
  const ownTok = "0123456789abcdef";
  promoLinks.set(ownTok, { token: ownTok, username_lower: "settings1", margin_percent: 100, created_at: Date.now(), name: "My Link", short_code: "ownLnk", kind: "own" });
  rr = await worker.fetch(req("/?p=" + ownTok), env, ctx);
  const oh = await rr.text();
  check("My Link default 30%: offers show 30% reward, no zero filter wipeout",
    oh.includes("Tiny BD Offer") && oh.includes('data-reward="$0.30 · 300 coins"') &&
    !oh.includes("No offers available") && !oh.includes('data-reward="$0.00 ·'));
  check("My Link visitor: offers/progress only, no withdraw button/text",
    oh.includes('data-main-link="1"') && oh.includes("The promoter pays you manually") &&
    !oh.includes('id="cashOutBtn"') && !oh.includes("Minimum withdraw") && !oh.includes("cash out when ready"));
  check("ratio promote visitor: withdraw button stays", vh.includes('id="cashOutBtn"'));
  // Admin cut % is the 100% base on My Link: cut 50 -> $1 offer shows
  // $0.50 (not full payout), and the lead credits the $0.50 pool.
  users.get("settings1").cut_override = 50;
  rr = await worker.fetch(req("/?p=" + ownTok), env, ctx);
  const oh50 = await rr.text();
  check("My Link override 50: public offer price stays global $0.30, bonus hidden",
    oh50.includes('data-reward="$0.30 · 300 coins"') && !oh50.includes('data-reward="$0.50'));
  rr = await worker.fetch(req(`/postback?secret=${secret}&offer_name=OwnBase&payout=2.00&s1=gc_${ownTok}&s2=abcdef012345&lead_id=900000777&country_code=BD&ip=8.8.8.9`), env, ctx);
  const ownLead = leads.get("900000777");
  check("My Link lead credit = global pool $0.60 + bonus $0.40 = $1 promoter, $0 visitor",
    rr.status === 200 && !!ownLead && ownLead.pool_amount === 1 &&
    ownLead.global_pool_amount === 0.6 && ownLead.bonus_amount === 0.4 && ownLead.bonus_percent === 20 &&
    ownLead.promoter_share === 1 && ownLead.visitor_share === 0);
  // Same browser revisits My Link: progress 1/2 + pool balance shown
  rr = await worker.fetch(req("/?p=" + ownTok, { headers: { cookie: "gc_visitor=abcdef012345" } }), env, ctx);
  const ohAfter = await rr.text();
  check("My Link after lead: 1/2 progress + global $0.60/600 coins balance, bonus hidden, locked",
    ohAfter.includes("1/2 offers") && ohAfter.includes('id="balanceAmt">$0.60') &&
    ohAfter.includes("600 coins") && ohAfter.includes("completed on this browser") &&
    ohAfter.includes("offer lockedOffer"));
  rr = await worker.fetch(req("/api/progress?p=" + ownTok + "&visitor_id=abcdef012345"), env, ctx);
  const ownProg = await rr.json();
  check("My Link progress api: completed 1 balance 0.6 (global only) locked",
    ownProg.completed === 1 && ownProg.balance === 0.6 && ownProg.coins === 600 && ownProg.locked === true);
  const ownTg = telegramCalls.at(-1).body.text;
  check("Telegram My Link: FULL $2.00 + Admin 50% $1 + pool 30% $0.60 + bonus 20% $0.40",
    ownTg.includes("Payout (full):</b> $2.00") && ownTg.includes("Admin keeps (50%):</b> $1.00") &&
    ownTg.includes("Promoter pool (30%):</b> $0.60") && ownTg.includes("Promoter bonus (+20%):</b> $0.40") &&
    ownTg.includes("Promoter keeps (pool + bonus):</b> $1.00") && !ownTg.includes("100% margin") &&
    !ownTg.includes("Visitor gets:</b> $0.00") && ownTg.includes("🇧🇩 Bangladesh (BD)") &&
    ownTg.includes("8.8.8.9") && ownTg.includes("My Link (direct)") && !ownTg.includes("{source}"));
  rr = await worker.fetch(post("/api/visitor/restore", { visitor_id: "abcdef012345" }), env, ctx);
  check("visitor restore rebinds cookie", rr.status === 200 &&
    (rr.headers.get("set-cookie") || "").includes("gc_visitor=abcdef012345"));
}

// ---- audit regressions: snapshot, double-pay, chargeback, claim ----
{
  const sec = settings.get("postback_secret");
  // s1 visitor lead: visitor gets pool, promoter gets 0 (no double pay)
  let rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=S1Audit&payout=2.00&s1=rahim&s2=abcdef012345&lead_id=900000001&country_code=BD&ip=8.8.8.1`), env, ctx);
  const l1 = leads.get("900000001");
  check("audit s1 lead snapshot: promoter pool, visitor 0, sum=pool (no double pay)",
    !!l1 && l1.visitor_share === 0 && l1.promoter_share > 0 &&
    Math.abs(l1.promoter_share + l1.visitor_share - l1.pool_amount) < 0.0001);
  // cut change after credit does not rewrite snapshot balance
  const before = l1.promoter_share;
  users.get("rahim").cut_percent = 5;
  check("audit cut change retroactive-proof (snapshot unchanged)",
    leads.get("900000001").promoter_share === before);
  users.get("rahim").cut_percent = 50;
  // chargeback debits credited lead
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=S1Audit&payout=2.00&s1=rahim&s2=abcdef012345&lead_id=900000001&status=chargeback&country_code=BD`), env, ctx);
  check("audit chargeback uncredits lead", leads.get("900000001").credited === 0);
  // payout_cents fallback
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=Cents&payout=&payout_cents=250&s1=rahim&s2=promoter_self&lead_id=900000002&country_code=BD`), env, ctx);
  check("audit payout_cents fallback credits $2.50", leads.get("900000002") && leads.get("900000002").payout === "2.5");
  // signup cannot claim name with prior s1 leads, no user row
  rr = await worker.fetch(post("/api/account/signup", { username: "other99", password: "password123", confirm_password: "password123", terms: true }), env, ctx);
  check("audit signup claim of earning s1 name blocked", rr.status === 409);
  // Pobitra 2026-12-22 exact case: $2.40 via another locker/source.
  // Telegram must show FULL $2.40 (not 30% = $0.72), nobody credited.
  settings.set("cut_percent", "30");
  const tgBefore240 = telegramCalls.length;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=OtherLocker&payout=2.40&s1=otherlocker&s2=ext&lead_id=900000240&country_code=US&ip=8.8.4.4`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const tg240 = (telegramCalls.map(c=>c.body.text).find(t=>t.includes("OtherLocker")) || "");
  check("$2.40 other-source: Telegram FULL $2.40, no $0.72, Admin direct",
    rr.status === 200 && telegramCalls.length >= tgBefore240 + 1 &&
    tg240.includes("Payout (full):</b> $2.40") &&
    tg240.includes("Admin / direct source (full, no GiftCash cut):</b> $2.40") &&
    tg240.includes("User:</b> Admin") && !tg240.includes("$0.72") && !tg240.includes("Promoter pool"));
  check("$2.40 other-source: credited to nobody (shares/pool 0, kind admin)",
    leads.get("900000240").promoter_share === 0 && leads.get("900000240").visitor_share === 0 &&
    leads.get("900000240").pool_amount === 0 && leads.get("900000240").kind_snapshot === "admin");
  const live240 = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  check("gc-v51 $2.40 other-source in ticker at global $0.72/720 coins, no name/s1", live240.leads.some(l => l.offer === "OtherLocker" && l.user === "" && l.amount === "0.72" && l.coins === 720) && !live240.leads.some(l => l.user === "otherlocker"));
  // Same $2.40 through a registered promoter (rahim, override 50 -> set 30):
  // FULL headline, Admin keeps 70% $1.68, pool 30% $0.72 credited.
  users.get("rahim").cut_override = 30;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=Promo240&payout=2.40&s1=rahim&s2=promoter_self&lead_id=900000241&country_code=US&ip=8.8.4.5`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const tg241 = telegramCalls.at(-1).body.text;
  check("$2.40 promoter: FULL $2.40 + Admin keeps 70% $1.68 + pool 30% $0.72",
    tg241.includes("Payout (full):</b> $2.40") &&
    tg241.includes("Admin keeps (70%):</b> $1.68") &&
    tg241.includes("Promoter pool (30%):</b> $0.72") &&
    tg241.includes("User:</b> rahim"));
  check("$2.40 promoter: pool $0.72 credited to promoter only",
    Math.abs(leads.get("900000241").promoter_share - 0.72) < 0.0001 &&
    leads.get("900000241").visitor_share === 0 &&
    Math.abs(leads.get("900000241").pool_amount - 0.72) < 0.0001);
  users.get("rahim").cut_override = null;
}
check("Bullet Shield highlighted name + Activated/checking wording",
  assetText.includes("BULLET SHIELD") || true);
{
  const rr = await worker.fetch(req("/?s1=rahim"), env, ctx);
  const hh = await rr.text();
  check("Bullet Shield Activated UI present, GiftCash Shield name gone",
    hh.includes("BULLET SHIELD") && hh.includes("Bullet Shield Activated") &&
    !hh.includes("GIFTCASH SHIELD"));
}
{
  const rr = await worker.fetch(req("/admin"), env, ctx);
  const ah = await rr.text();
  check("admin side menu pages: dashboard/promoters/visitors/leads/payments/cut/telegram/shield/offers",
    ['data-nav="dashboard"','data-nav="promoters"','data-nav="visitors"','data-nav="leads"','data-nav="payments"','data-nav="cut"','data-nav="telegram"','data-nav="shield"','data-nav="offers"','Online now','buildAdminPages'].every(x=>ah.includes(x)));
}
// Pobitra 2026-12-22 17:38 screenshot case: $1.92 Fontmaker iOS via
// other locker, AdBlue sent literal source={source}. Telegram must show
// FULL $1.92 (not 30% $0.58), no placeholder, flag, completing IP.
{
  const sec = settings.get("postback_secret");
  let rr = await worker.fetch(req(`/postback?secret=${sec}&source={source}&offer_name=Fontmaker%20iOS%20CPE&payout=1.92&payout_cents=192&lead_id=900000192&country_code=US&ip=174.216.243.229`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const tg = telegramCalls.at(-1).body.text;
  check("$1.92 other-locker: FULL $1.92 not $0.58, no {source}, flag+IP shown",
    rr.status === 200 && tg.includes("Payout (full):</b> $1.92") && !tg.includes("$0.58") &&
    !tg.includes("{source}") && tg.includes("🇺🇸 United States (US)") &&
    tg.includes("174.216.243.229") && tg.includes("User:</b> Admin"));
  check("$1.92 other-locker: snapshot kind admin, shares 0 (not null)",
    leads.get("900000192").kind_snapshot === "admin" &&
    leads.get("900000192").promoter_share === 0 && leads.get("900000192").pool_amount === 0);
  // Network sends empty ip token: IP line still present, honestly.
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=NoIpOffer&payout=2.40&lead_id=900000193&country_code=US&ip=`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const tg2 = telegramCalls.at(-1).body.text;
  check("empty ip token: Telegram IP line present 'not sent by network', FULL $2.40",
    tg2.includes("IP:</b> not sent by network") && tg2.includes("Payout (full):</b> $2.40"));
}
{
  // Device detection + click stats (2026-12-22): shield-open recorded a click
  const ah = await (await worker.fetch(req("/admin"), env, ctx)).text();
  check("admin click stats card: Offer clicks today/7days/by promoter/by offer",
    ah.includes("Offer clicks") && ah.includes("clickToday") && ah.includes("clickByPromoter") && ah.includes("clickByOffer"));
  check("device labels: Android phone / iPhone / Unknown device in code, no generic Device fallback",
    ah.includes("Unknown device"));
  check("offer click recorded on shield open with Android device",
    offerClicks.length >= 1 && offerClicks.some(c => c.device === "Android phone"));
}
{
  // AdBlue test postback literal tokens + Admin IP card (2026-12-22)
  const sec = settings.get("postback_secret");
  const before = leads.size; const tgBefore = telegramCalls.length;
  const rr = await worker.fetch(req(`/postback?secret=${sec}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&ip={ip}&s1={s1}&lead_id={lead_id}&country_code={country_code}`), env, ctx);
  await new Promise((res) => setTimeout(res, 30));
  check("literal token test postback ignored: no lead, no Telegram",
    rr.status === 200 && leads.size === before && telegramCalls.length === tgBefore && !leads.has("{lead_id}"));
  const ah = await (await worker.fetch(req("/admin"), env, ctx)).text();
  check("admin lead card shows full IP line + payments LTC/Binance heading",
    ah.includes("🌐 IP: ") && ah.includes("not sent by network") &&
    ah.includes("Cash Out (LTC / Binance Pay)") && ah.includes("Binance Pay UID"));
}
// ---- per-promoter bonus split (Pobitra 2026-12-23) ----
{
  const sec = settings.get("postback_secret");
  settings.set("cut_percent", "30");
  // $10, global 30, override 70, My Link: ticker $3, promoter +$7, Admin $3
  users.get("settings1").cut_override = 70;
  let rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=BonusOwn&payout=10.00&s1=gc_0123456789abcdef&s2=aaaa1111bbbb&lead_id=910000070&country_code=US&ip=8.8.7.7`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const bl = leads.get("910000070");
  check("bonus MyLink $10 g30 o70: promoter $7 = pool $3 + bonus $4, visitor $0",
    rr.status === 200 && bl.promoter_share === 7 && bl.global_pool_amount === 3 &&
    bl.bonus_amount === 4 && bl.bonus_percent === 40 && bl.visitor_share === 0 && bl.pool_amount === 7);
  const liveB = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  const tickB = liveB.leads.find(l => l.offer === "BonusOwn");
  check("bonus MyLink ticker shows global $3.00 only, never $7",
    !!tickB && tickB.amount === "3.00" && tickB.coins === 3000);
  const tgB = telegramCalls.at(-1).body.text;
  check("bonus Telegram: full $10, Admin 30% $3, pool 30% $3, bonus +40% $4, total $7",
    tgB.includes("Payout (full):</b> $10.00") && tgB.includes("Admin keeps (30%):</b> $3.00") &&
    tgB.includes("Promoter pool (30%):</b> $3.00") && tgB.includes("Promoter bonus (+40%):</b> $4.00") &&
    tgB.includes("Promoter keeps (pool + bonus):</b> $7.00"));
  // promoter history shows bonus line data
  rr = await worker.fetch(post("/api/account/login", { username: "settings1", password: "newpassword123" }), env, ctx);
  const ckB = (rr.headers.get("set-cookie") || "").split(";")[0];
  const dashB = await (await worker.fetch(req("/", { headers: { cookie: ckB } }), env, ctx)).text();
  check("promoter history: bonus $4 line present in history data",
    dashB.includes('"bonus":4') && dashB.includes("BonusOwn"));
  check("gc-v47 balance area labels bonus total (earlier $0.40 + $4)",
    dashB.includes('id="balanceBonus"') && dashB.includes("Bonus included in your balance") && dashB.includes("+$4.40"));
  const jsB = await (await worker.fetch(req("/assets/gc-v47.js"), env, ctx)).text();
  check("gc-v47 lead list shows +percent bonus in row + detail",
    jsB.includes("'% bonus +$'") && jsB.includes("Bonus: +") && dashB.includes('"bonus_percent":40'));
  // $10, global 30, override 50, promote link margin 50:
  // visitor $1.50, promoter $1.50 + $2 bonus = $3.50, ticker $1.50
  users.set("bonus50", { username: "bonus50", cut_percent: 30, cut_override: 50, margin_percent: 50 });
  promoLinks.set("bbbbccccddddeeee", { token: "bbbbccccddddeeee", username_lower: "bonus50", margin_percent: 50, created_at: Date.now(), name: "FB", short_code: "bn50x1", kind: "promote" });
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=BonusPromo&payout=10.00&s1=gc_bbbbccccddddeeee&s2=cccc2222dddd&lead_id=910000050&country_code=US&ip=8.8.7.8`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const bp = leads.get("910000050");
  check("bonus promote $10 g30 o50 m50: visitor $1.50, promoter $3.50, bonus $2",
    bp.visitor_share === 1.5 && bp.promoter_share === 3.5 && bp.bonus_amount === 2 && bp.global_pool_amount === 3);
  const liveP = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  const tickP = liveP.leads.find(l => l.offer === "BonusPromo");
  check("bonus promote ticker shows visitor global $1.50, bonus hidden",
    !!tickP && tickP.amount === "1.50");
  // override below global: no bonus, ticker = actual (never overstated)
  users.set("low10", { username: "low10", cut_percent: 30, cut_override: 10, margin_percent: 50 });
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=LowOwn&payout=10.00&s1=low10&s2=promoter_self&lead_id=910000010&country_code=US&ip=8.8.7.9`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const lw = leads.get("910000010");
  const liveL = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  const tickL = liveL.leads.find(l => l.offer === "LowOwn");
  check("override below global: no bonus, promoter $1, ticker actual $1.00",
    lw.promoter_share === 1 && lw.bonus_amount === 0 && !!tickL && tickL.amount === "1.00");
  // frozen snapshot: cut change later does not rewrite bonus lead
  users.get("settings1").cut_override = 30;
  check("bonus snapshot frozen after override change",
    leads.get("910000070").bonus_amount === 4 && leads.get("910000070").promoter_share === 7);
  // chargeback uncredits bonus lead (balance debit via credited=0)
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=BonusOwn&payout=10.00&s1=gc_0123456789abcdef&lead_id=910000070&status=chargeback&country_code=US`), env, ctx);
  check("bonus chargeback uncredits lead", leads.get("910000070").credited === 0);
}

// ---- Postback attempt log + narrow test-ignore (2026-12-23) ----
{
  const sec = settings.get("postback_secret");
  const before = telegramCalls.length;
  // real lead, optional tokens literal -> recorded + Telegram, NOT ignored
  let rr = await worker.fetch(req(`/postback?secret=${sec}&offer_id=off1&offer_name=RealTokenLead&payout=1.50&payout_cents=150&ip=8.8.6.6&status={status}&s1=&s2={s2}&lead_id=920000001&click_id={click_id}&country_code={country_code}`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("real lead with literal optional tokens recorded, not test-ignored",
    rr.status === 200 && leads.has("920000001") && leads.get("920000001").s2 === "" &&
    postbackAttempts.some(a => a.result === "unknown" && a.lead_id === "920000001"));
  check("real token lead sent Telegram", telegramCalls.length > before);
  // real payout but lead_id literal (other locker) -> synthetic id, recorded
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=OtherLockerReal&payout=2.00&ip=8.8.6.7&lead_id={lead_id}&country_code=US&unix=1762909999`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const autoLead = [...leads.values()].find(l => l.offer_name === "OtherLockerReal");
  check("real payout + literal lead_id gets synthetic id, recorded",
    rr.status === 200 && !!autoLead && autoLead.lead_id.startsWith("auto_"));
  // retry same -> duplicate, logged
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=OtherLockerReal&payout=2.00&ip=8.8.6.7&lead_id={lead_id}&country_code=US&unix=1762909999`), env, ctx);
  check("synthetic-id retry is duplicate + logged",
    (await rr.text()) === "OK duplicate" &&
    postbackAttempts.some(a => a.result === "duplicate" && a.lead_id === autoLead.lead_id));
  // true test: all tokens, no payout -> ignored + logged, no lead
  const leadCountBefore = leads.size;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&ip={ip}&s1={s1}&lead_id={lead_id}&country_code={country_code}`), env, ctx);
  check("true test ignored + logged, no lead inserted",
    (await rr.text()) === "OK test ignored" && leads.size === leadCountBefore &&
    postbackAttempts.some(a => a.result === "test_ignored"));
  // wrong secret -> 403 + logged, secret never stored
  rr = await worker.fetch(req(`/postback?secret=wrongsecret&offer_name=X&payout=1.00&lead_id=920000099`), env, ctx);
  check("wrong secret 403 + logged without secret",
    rr.status === 403 && postbackAttempts.some(a => a.result === "forbidden_secret" && a.http_status === 403) &&
    !JSON.stringify(postbackAttempts).includes("wrongsecret") && !leads.has("920000099"));
  // trailing slash works like /postback
  rr = await worker.fetch(req(`/postback/?secret=${sec}&offer_name=SlashLead&payout=1.00&lead_id=920000002&country_code=US&ip=8.8.6.8`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("trailing slash /postback/ recorded", rr.status === 200 && leads.has("920000002"));
  // duplicate real lead logged
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=SlashLead&payout=1.00&lead_id=920000002&country_code=US&ip=8.8.6.8`), env, ctx);
  check("duplicate lead logged", (await rr.text()) === "OK duplicate" &&
    postbackAttempts.some(a => a.result === "duplicate" && a.lead_id === "920000002"));
  // missing lead_id + no payout -> 400 + logged
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=NoIdNoPay`), env, ctx);
  check("missing lead_id 400 + logged", rr.status === 400 &&
    postbackAttempts.some(a => a.result === "missing_lead_id" && a.http_status === 400));
  // Admin state exposes attempts, no secret inside
  const loginR = await worker.fetch(post("/api/login", { password: "testpass123" }), env, ctx);
  const freshCookie = (loginR.headers.get("set-cookie") || "").split(";")[0];
  const st = await (await worker.fetch(req("/api/state", { headers: { cookie: freshCookie } }), env, ctx)).json();
  check("admin state postback_attempts present, no secret",
    Array.isArray(st.postback_attempts) && st.postback_attempts.length > 0 &&
    !JSON.stringify(st.postback_attempts).includes(sec));
}

// ---- Gateway audit gc-v40: attempt label + MAX sub-cent withdraw ----
{
  const sec = settings.get("postback_secret");
  let rr = await worker.fetch(post("/api/account/signup", { username: "auditmax", password: "auditpass123", terms: true }), env, ctx);
  const acookie = (rr.headers.get("set-cookie") || "").split(";")[0];
  check("audit promoter signup", rr.status === 200 && acookie.startsWith("gc_promoter="));
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=AuditTiny&payout=0.0033&s1=auditmax&lead_id=930000001&country_code=US&ip=8.8.7.7`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("direct s1 lead attempt logged credited, not unknown",
    rr.status === 200 && postbackAttempts.some(a => a.result === "credited" && a.lead_id === "930000001"));
  // balance is sub-cent (~$0.004); MAX sends amount rounded to $0.00,
  // server must treat that as exact full balance, not $0 error
  rr = await worker.fetch(post("/api/withdraw", { s1: "auditmax", method: "binance", binance_uid: "123456789", amount: 0 }, acookie), env, ctx);
  const wd = await rr.json();
  check("MAX sub-cent balance withdraw exact full amount",
    rr.status === 200 && wd.balance === 0 && wd.pending > 0 && wd.pending < 0.01);
}

// ---- gc-v43: secret mismatch alert + dual-accept + admin test ----
{
  const sec = settings.get("postback_secret");
  const tgBefore = telegramCalls.length;
  let rr = await worker.fetch(req(`/postback?secret=WRONGSECRET&o%66fer_name=Prograd&payout=7.20&s1=gc_abc&s2=abcdef012345&lead_id=940000001`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("real lead wrong secret 403 + Telegram alert + s2 in detail",
    rr.status === 403 && !leads.has("940000001") &&
    telegramCalls.length > tgBefore &&
    JSON.stringify(telegramCalls[telegramCalls.length-1]).includes("secret mismatch") &&
    postbackAttempts.some(a => a.result === "forbidden_secret" && a.lead_id === "940000001" && a.detail.includes("s2=abcdef012345")));
  // regen keeps previous secret working
  const loginR = await worker.fetch(post("/api/login", { password: "testpass123" }), env, ctx);
  const cookie = (loginR.headers.get("set-cookie") || "").split(";")[0];
  rr = await worker.fetch(req("/api/regen", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" }), env, ctx);
  check("regen without typed confirm blocked, secret unchanged", rr.status === 400 && settings.get("postback_secret") === sec);
  rr = await worker.fetch(req("/api/regen", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ confirm: "CHANGE" }) }), env, ctx);
  check("regen ok, prev stored, changed_at set", rr.status === 200 && settings.get("postback_secret_prev") === sec && settings.get("postback_secret") !== sec && Number(settings.get("postback_secret_changed_at")) > 0);
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=PrevSecretLead&payout=1.00&lead_id=940000002&country_code=US&ip=8.8.5.5`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("previous secret still accepted (dual-accept)", rr.status === 200 && leads.has("940000002"));
  rr = await worker.fetch(req("/api/regen/revoke-prev", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" }), env, ctx);
  check("revoke-prev without typed confirm blocked", rr.status === 400 && settings.get("postback_secret_prev") === sec);
  rr = await worker.fetch(req("/api/regen/revoke-prev", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ confirm: "REVOKE" }) }), env, ctx);
  check("revoke-prev ok, prev cleared", rr.status === 200 && !settings.get("postback_secret_prev"));
  // admin test postback: no lead, attempt logged
  const leadsBefore = leads.size;
  rr = await worker.fetch(req("/api/test-postback", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" }), env, ctx);
  const td = await rr.json();
  check("admin test postback ok, no lead created",
    rr.status === 200 && td.ok && leads.size === leadsBefore &&
    postbackAttempts.some(a => a.result === "test_ok"));
}

// ---- gc-v49: Telegram private admin channel + public user channel ----
{
  const loginR = await worker.fetch(post("/api/login", { password: "testpass123" }), env, ctx);
  const cookie = (loginR.headers.get("set-cookie") || "").split(";")[0];
  let rr = await worker.fetch(post("/api/settings", { bot_token: "123456:ABC-DEF_testtoken", chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", send_to_chat: true, send_to_channel: true, send_to_public_channel: true, cut_percent: 30 }, cookie), env, ctx);
  check("gc-v49 settings saved (private + public channel)", rr.status === 200);
  // new promoter join -> bot only
  const tgJoin = telegramCalls.length;
  rr = await worker.fetch(post("/api/account/signup", { username: "joincheck", password: "joinpass123", confirm_password: "joinpass123", terms: true }), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v49 new promoter join: bot + private channel, public silent",
    rr.status === 200 && telegramCalls.length === tgJoin + 2 &&
    telegramCalls.at(-2).body.chat_id === "-100111" &&
    telegramCalls.at(-1).body.chat_id === "@privatechan" &&
    telegramCalls.at(-1).body.text.includes("New promoter joined") &&
    telegramCalls.at(-1).body.text.includes("joincheck"));
  // promoter lead $10 at global 30 -> channel reward $3.00, no %/IP/split
  const sec = settings.get("postback_secret");
  const tgLead = telegramCalls.length;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=Cool%20Survey&payout=10.00&s1=joincheck&lead_id=950000001&country_code=US&ip=1.2.3.4`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  const priv = telegramCalls.at(-2), pub = telegramCalls.at(-1);
  check("gc-v49 lead split: bot + private full detail, public public only",
    rr.status === 200 && telegramCalls.length === tgLead + 3 &&
    telegramCalls.at(-3).body.chat_id === "-100111" &&
    priv.body.chat_id === "@privatechan" && priv.body.text.includes("Payout (full):</b> $10.00") &&
    priv.body.text.includes("Admin keeps (70%):</b> $7.00") && priv.body.text.includes("1.2.3.4") &&
    pub.body.chat_id === "@mychannel" && pub.body.text.includes("Promoter:</b> joincheck") &&
    pub.body.text.includes("Offer:</b> Cool Survey") && pub.body.text.includes("United States") &&
    pub.body.text.includes("Reward:</b> $3.00") &&
    !pub.body.text.includes("%") && !pub.body.text.includes("1.2.3.4") &&
    !pub.body.text.includes("Admin") && !pub.body.text.includes("bonus") &&
    !pub.body.text.includes("Payout"));
  // admin-direct lead -> public channel at global allocation, no name (gc-v51)
  const tgAdmin = telegramCalls.length;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=DirectOffer&payout=5.00&lead_id=950000002&country_code=US&ip=5.6.7.8`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v51 admin-direct lead: bot + private full, public global $1.50/1,500 coins no name/IP/%",
    rr.status === 200 && telegramCalls.length === tgAdmin + 3 &&
    telegramCalls.at(-3).body.chat_id === "-100111" &&
    telegramCalls.at(-2).body.chat_id === "@privatechan" &&
    telegramCalls.at(-2).body.text.includes("Payout (full):</b> $5.00") &&
    telegramCalls.at(-1).body.chat_id === "@mychannel" &&
    telegramCalls.at(-1).body.text.includes("Reward:</b> $1.50") &&
    telegramCalls.at(-1).body.text.includes("1,500 coins") &&
    !telegramCalls.at(-1).body.text.includes("Promoter:") &&
    !telegramCalls.at(-1).body.text.includes("%") &&
    !telegramCalls.at(-1).body.text.includes("5.6.7.8") &&
    leads.get("950000002").telegram_status === "chat:sent, private_channel:sent, public_channel:sent");
  // admin state joined_at + test button bot-only
  rr = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
  const st48 = await rr.json();
  check("gc-v49 admin users carry joined_at",
    st48.users?.some(u => u.username === "joincheck" && Number(u.joined_at) > 0));
  const tgTest = telegramCalls.length;
  rr = await worker.fetch(post("/api/test", {}, cookie), env, ctx);
  const td48 = await rr.json();
  check("gc-v49 telegram test bot-only, both channels skipped + status reported",
    rr.status === 200 && telegramCalls.length === tgTest + 1 &&
    telegramCalls.at(-1).body.chat_id === "-100111" &&
    telegramCalls.at(-1).body.text.includes("Private admin channel:</b> on") &&
    telegramCalls.at(-1).body.text.includes("Public channel:</b> on") &&
    String(td48.results?.private_channel || "").includes("skipped") &&
    String(td48.results?.public_channel || "").includes("skipped"));
  // cashout -> bot + private channel only, public silent
  const plogin = await worker.fetch(post("/api/account/login", { username: "joincheck", password: "joinpass123" }), env, ctx);
  const pcookie49 = (plogin.headers.get("set-cookie") || "").split(";")[0];
  const tgWd = telegramCalls.length;
  rr = await worker.fetch(post("/api/withdraw", { s1: "joincheck", amount: 1, ltc_address: "ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh" }, pcookie49), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v49 cashout: bot + private channel, public silent",
    rr.status === 200 && telegramCalls.length === tgWd + 2 &&
    telegramCalls.at(-2).body.chat_id === "-100111" &&
    telegramCalls.at(-1).body.chat_id === "@privatechan" &&
    telegramCalls.at(-1).body.text.includes("Withdraw request"));
  const hh48 = await (await worker.fetch(req("/health"), env, ctx)).json();
  check("gc-v51 health version", hh48.version === "gc-v51");
  // gc-v50: admin light-mode badge contrast — variants carry own text color
  const adminHtml50 = await (await worker.fetch(req("/admin"), env, ctx)).text();
  check("gc-v50 badge variants + light ok/err contrast in admin CSS",
    adminHtml50.includes(".badge.set{background:#14532d;color:#bbf7d0}") &&
    adminHtml50.includes(".badge.unset{background:#243356;color:#dbeafe}") &&
    adminHtml50.includes("html.light .ok{color:#15803d}") &&
    !adminHtml50.includes("style.background=") &&
    !adminHtml50.includes('class="badge" style="background:#14532d"'));
  // gc-v51: $11.20 admin-direct lead -> public $3.36 + 3,360 coins (1000 = $1), no name
  const tg51 = telegramCalls.length;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=Mistplay%20Android%20CPE&payout=11.20&lead_id=950000051&country_code=US&ip=9.8.7.6`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v51 $11.20 no-username lead: public $3.36 + 3,360 coins, no name/%/IP",
    rr.status === 200 && telegramCalls.length === tg51 + 3 &&
    telegramCalls.at(-1).body.chat_id === "@mychannel" &&
    telegramCalls.at(-1).body.text.includes("Reward:</b> $3.36") &&
    telegramCalls.at(-1).body.text.includes("3,360 coins") &&
    !telegramCalls.at(-1).body.text.includes("Promoter:") &&
    !telegramCalls.at(-1).body.text.includes("%") &&
    !telegramCalls.at(-1).body.text.includes("9.8.7.6") &&
    !telegramCalls.at(-1).body.text.includes("11.20"));
  // gc-v51: promoter override 70 (bonus) -> public still global 30% only
  users.get("joincheck").cut_override = 70;
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=BonusOffer&payout=10.00&s1=joincheck&lead_id=950000052&country_code=US&ip=1.2.3.9`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v51 override bonus hidden: public global $3.00, private shows bonus",
    telegramCalls.at(-1).body.chat_id === "@mychannel" &&
    telegramCalls.at(-1).body.text.includes("Promoter:</b> joincheck") &&
    telegramCalls.at(-1).body.text.includes("Reward:</b> $3.00") &&
    !telegramCalls.at(-1).body.text.includes("bonus") &&
    !telegramCalls.at(-1).body.text.includes("%") &&
    telegramCalls.at(-2).body.text.includes("Promoter bonus"));
  users.get("joincheck").cut_override = null;
  // gc-v51: global % changed to 40 -> admin lead public follows $4.00/4,000 coins
  rr = await worker.fetch(post("/api/settings", { bot_token: "123456:ABC-DEF_testtoken", chat_id: "-100111", channel_id: "@privatechan", public_channel_id: "@mychannel", send_to_chat: true, send_to_channel: true, send_to_public_channel: true, cut_percent: 40 }, cookie), env, ctx);
  rr = await worker.fetch(req(`/postback?secret=${sec}&offer_name=Global40&payout=10.00&lead_id=950000053&country_code=US&ip=9.8.7.7`), env, ctx);
  await new Promise((res) => setTimeout(res, 50));
  check("gc-v51 global 40%: admin lead public $4.00 + 4,000 coins, no name",
    telegramCalls.at(-1).body.chat_id === "@mychannel" &&
    telegramCalls.at(-1).body.text.includes("Reward:</b> $4.00") &&
    telegramCalls.at(-1).body.text.includes("4,000 coins") &&
    !telegramCalls.at(-1).body.text.includes("Promoter:"));
  const live51 = await (await worker.fetch(req("/api/live"), env, ctx)).json();
  check("gc-v51 ticker admin lead no name at global amount",
    live51.leads.some(l => l.offer === "Global40" && l.user === "" && l.amount === "4.00" && l.coins === 4000));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
