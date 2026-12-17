// Local mock test: fake D1 + fake Telegram fetch
import worker from "./_worker.js";

const settings = new Map();
const leads = new Map();
const rate = new Map();
const users = new Map();
let telegramCalls = [];
let feedCalls = [];

globalThis.fetch = async (url, opts) => {
  if (String(url).includes("feed.php")) {
    feedCalls.push(String(url));
    return { ok: true, text: async () => JSON.stringify({ offers: [
      { anchor: "Cool Survey", url: "https://offers.example.com/click?s1=rahim", payout: "1.00",
        conversion: "Complete the survey to the end", image: "https://img.example.com/a.png" },
      { anchor: "<script>alert(2)</script> Game", url: "https://offers.example.com/game", payout: 2.5,
        conversion: "Install and reach level 5" },
      { anchor: "Bad Link Offer", url: "javascript:alert(3)", payout: 9, conversion: "x" },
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
      if (sql.includes("FROM settings")) return settings.has(this._args[0]) ? { v: settings.get(this._args[0]) } : null;
      if (sql.includes("FROM rate")) return rate.has(this._args[0]) ? { count: rate.get(this._args[0]) } : null;
      if (sql.includes("FROM users")) return users.get(this._args[0]) || null;
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads") && !sql.includes("lower(s1)"))
        return { c: leads.size, total: [...leads.values()].reduce((a,l)=>a+(Number(l.payout)||0),0) };
      if (sql.includes("COUNT(*)") && sql.includes("FROM leads"))
        return { c: [...leads.values()].filter(l => (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase()).length };
      if (sql.includes("FROM leads") && sql.includes("lower(s1)")) {
        const mine = [...leads.values()].filter(l => (l.s1||"").toLowerCase() === String(this._args[0]).toLowerCase());
        return mine.length ? mine[mine.length - 1] : null;
      }
      return null;
    },
    async all() {
      if (sql.includes("LEFT JOIN users")) return { results: [...leads.values()].reverse().slice(0,12).map(l=>({s1:l.s1,offer_name:l.offer_name,payout:l.payout,cut_percent:(users.get((l.s1||"").toLowerCase())||{}).cut_percent ?? null})) };
      if (sql.includes("FROM users")) return { results: [...users.values()] };
      if (sql.includes("GROUP BY lower(s1)")) {
        const by = {};
        for (const l of leads.values()) { if (!l.s1) continue; const u = l.s1.toLowerCase();
          by[u] = by[u] || { u, c: 0, total: 0 }; by[u].c++; by[u].total += Number(l.payout) || 0; }
        return { results: Object.values(by) };
      }
      return { results: [...leads.values()].reverse() };
    },
    async run() {
      if (sql.startsWith("INSERT INTO settings")) settings.set(this._args[0], this._args[1]);
      else if (sql.startsWith("INSERT INTO rate")) rate.set(this._args[0], this._args[1]);
      else if (sql.startsWith("INSERT OR IGNORE INTO leads")) {
        const [lead_id, offer_id, offer_name, payout, payout_cents, country_code, s1, s2, click_id, status, unix_ts, ip, telegram_status, created_at] = this._args;
        if (leads.has(lead_id)) return { meta: { changes: 0 } };
        leads.set(lead_id, { lead_id, offer_id, offer_name, payout, payout_cents, country_code, s1, s2, click_id, status, unix_ts, ip, telegram_status, created_at });
        return { meta: { changes: 1 } };
      }
      else if (sql.startsWith("UPDATE leads")) { const l = leads.get(this._args[1]); if (l) l.telegram_status = this._args[0]; }
      else if (sql.includes("INSERT INTO users")) users.set(this._args[0], { username: this._args[1], cut_percent: this._args[2] });
      else if (sql.startsWith("DELETE FROM users")) users.delete(this._args[0]);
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
r = await worker.fetch(post("/api/settings", { bot_token: "123456:ABC-DEF_testtoken", chat_id: "-100111", channel_id: "@mychannel", send_to_chat: true, send_to_channel: true }, cookie), env, ctx);
check("settings saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
state = await r.json();
check("token never returned", state.bot_token_set === true && !JSON.stringify(state).includes("ABC-DEF"));

// test message
r = await worker.fetch(post("/api/test", {}, cookie), env, ctx);
check("test telegram sent to chat+channel", r.status === 200 && telegramCalls.length === 2 && telegramCalls[0].body.chat_id==="-100111" && telegramCalls[1].body.chat_id==="@mychannel");

// postback wrong secret
const pb = (sec, lead, payout = "1.25", s1 = "user42") => req(`/postback?secret=${sec}&offer_id=f0J6oYa2zxwxvrk&offer_name=Cool%20Survey&payout=${payout}&payout_cents=125&ip=&status=1&unix=1762905600&s1=${s1}&s2=fb-us&lead_id=${lead}&click_id=cK7Qm2LpXw9aZ&country_code=US`);
r = await worker.fetch(pb("wrong", "100000123"), env, ctx);
check("wrong secret 403, no telegram", r.status === 403 && telegramCalls.length === 2);

// postback correct
r = await worker.fetch(pb(secret, "100000123"), env, ctx);
check("postback OK", r.status === 200);
await new Promise((res) => setTimeout(res, 50));
check("telegram lead sent chat+channel", telegramCalls.length === 4 && telegramCalls[2].body.text.includes("$1.25") && telegramCalls[3].body.chat_id==="@mychannel");
check("lead recorded sent", leads.get("100000123").telegram_status === "chat:sent, channel:sent");

// duplicate retry same lead_id
r = await worker.fetch(pb(secret, "100000123"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("duplicate ignored, no double telegram", (await r.text()).includes("duplicate") && telegramCalls.length === 4);

// cut % : invalid rejected, 50% shows half in Telegram, real payout still saved
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@mychannel", cut_percent: 150 }, cookie), env, ctx);
check("cut over 100 rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@mychannel", cut_percent: 50 }, cookie), env, ctx);
check("cut 50 saved", r.status === 200);
r = await worker.fetch(req("/api/state", { headers: { cookie } }), env, ctx);
state = await r.json();
check("state shows cut 50", state.cut_percent === 50);
r = await worker.fetch(post("/api/test", {}, cookie), env, ctx);
check("test message shows cut example $0.50", r.status === 200 && telegramCalls.at(-1).body.text.includes("Cut:</b> 50%") && telegramCalls.at(-1).body.text.includes("$0.50"));
const beforeCutLead = telegramCalls.length;
r = await worker.fetch(pb(secret, "100000124", "1.00"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("cut lead telegram shows $0.50 not $1.00", telegramCalls.length === beforeCutLead + 2 &&
  telegramCalls.at(-1).body.text.includes("Payout:</b> $0.50") && !telegramCalls.at(-1).body.text.includes("$1.00"));
check("real payout still saved $1.00", leads.get("100000124").payout === "1.00");
// cut 0 = full payout again
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@mychannel", cut_percent: 0 }, cookie), env, ctx);
r = await worker.fetch(pb(secret, "100000125", "2.00"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("cut 0 shows full $2.00", telegramCalls.at(-1).body.text.includes("Payout:</b> $2.00"));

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
check("s1=rahim telegram shows User rahim + $0.50", telegramCalls.at(-1).body.text.includes("User:</b> rahim") &&
  telegramCalls.at(-1).body.text.includes("Payout:</b> $0.50"));
// unknown s1 uses global cut (0 = full), no User line
r = await worker.fetch(pb(secret, "100000127", "1.00", "unknown99"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("unknown s1 full payout, no User line", telegramCalls.at(-1).body.text.includes("Payout:</b> $1.00") &&
  !telegramCalls.at(-1).body.text.includes("User:</b>"));
// update user cut to 25, then delete
r = await worker.fetch(post("/api/users", { username: "Rahim", cut_percent: 25 }, cookie), env, ctx);
r = await worker.fetch(pb(secret, "100000128", "1.00", "rahim"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("updated cut 25 shows $0.25", telegramCalls.at(-1).body.text.includes("Payout:</b> $0.25"));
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
let html = await r.text();
check("landing shows GiftCash + user chip, offers-setup (no keys yet), no Admin option",
  r.status === 200 && html.includes("GiftCash") && html.includes("rahim") && html.includes("Offers are being set up") &&
  !html.includes('href="/admin"') && !html.includes(">Admin<"));
r = await worker.fetch(req("/admin"), env, ctx);
html = await r.text();
check("admin page at /admin promoter design + link copy", r.status === 200 && html.includes("Gift") && html.includes("Promoters &amp; their links") && html.includes("statPromoters") && html.includes("https://giftcash.fun/?s1="));
check("GiftCash one word, no space, in landing + admin titles", html.includes('<span class="wordmark">Gift<span>Cash</span></span> Admin') && !html.includes("Gift Cash"));
check("admin script quote-safe (no broken inline onclick)", !html.includes('onclick="copyUserLink(') && html.includes("data-copy-user") && html.includes("data-del-user"));
check("admin never blank: visible loading card + retry + noscript", html.includes('<div class="card" id="loadingCard">') && html.includes("Loading admin") && html.includes('id="retryBtn"') && html.includes("<noscript>") && html.includes("Could not load admin"));
r = await worker.fetch(req("/nope"), env, ctx);
check("unknown path 404", r.status === 404);
// offer link: invalid rejected, https with {s1} saved, landing button carries s1
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", offer_link: "javascript:alert(1)" }, cookie2), env, ctx);
check("non-https offer link rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", channel_id: "@mychannel", offer_link: "https://offers.example.com/wall?s1={s1}" }, cookie2), env, ctx);
check("offer link saved", r.status === 200);
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = await r.text();
check("landing View Offers carries s1=rahim", html.includes("View Offers") && html.includes("https://offers.example.com/wall?s1=rahim"));
// offer link without placeholder gets s1 appended
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", offer_link: "https://offers.example.com/wall" }, cookie2), env, ctx);
r = await worker.fetch(req("/?s1=karim"), env, ctx);
html = await r.text();
check("landing appends s1 when no placeholder", html.includes("https://offers.example.com/wall?s1=karim"));
// XSS in s1 is escaped / not reflected raw
r = await worker.fetch(req("/?s1=" + encodeURIComponent("<script>alert(1)</script>")), env, ctx);
html = await r.text();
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
html = await r.text();
check("feed called with user_id+key+s1", feedCalls.length >= 1 &&
  feedCalls.at(-1).includes("user_id=811786") && feedCalls.at(-1).includes("api_key=TESTKEY123456") &&
  feedCalls.at(-1).includes("s1=rahim"));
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
  html.includes("View requirement"));
check("offer without image gets fallback cover (never blank)",
  html.includes("cover noImg") && html.includes("coverFallback"));
check("second offer reward cut $1.25 + requirement in popup data",
  html.includes("$1.25") && html.includes('data-req="Install and reach level 5"'));
// unknown s1 -> global cut 0 = full payout shown
r = await worker.fetch(req("/?s1=unknown99"), env, ctx);
html = await r.text();
check("unknown s1 sees full $1.00 reward", html.includes("$1.00"));
check("warning box: VPN/proxy, bot, multiple account, repeat offer",
  html.includes("No VPN or proxy") && html.includes("No bots or automation") &&
  html.includes("One account only") && html.includes("Each offer once"));

// progress: goal setting, landing card, live endpoint, admin stats
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", progress_goal: 0 }, cookie2), env, ctx);
check("goal 0 rejected", r.status === 400);
r = await worker.fetch(post("/api/settings", { chat_id: "-100111", progress_goal: 3 }, cookie2), env, ctx);
check("goal 3 saved", r.status === 200);
// rahim leads so far: none with s1=rahim yet in this run order after re-add; add one $1.00 lead
r = await worker.fetch(pb(secret, "100000200", "1.00", "rahim"), env, ctx);
await new Promise((res) => setTimeout(res, 50));
check("rahim lead telegram cut $0.50", telegramCalls.at(-1).body.text.includes("User:</b> rahim") &&
  telegramCalls.at(-1).body.text.includes("Payout:</b> $0.50"));
r = await worker.fetch(req("/api/progress?s1=rahim"), env, ctx);
let prog = await r.json();
check("progress endpoint 3/3 + last lead cut payout", prog.completed === 3 && prog.goal === 3 &&
  prog.last_lead.lead_id === "100000200" && prog.last_lead.payout === "0.50");
r = await worker.fetch(req("/api/progress?s1=" + encodeURIComponent("<script>")), env, ctx);
prog = await r.json();
check("progress bad s1 safe", prog.completed === 0 && prog.last_lead === null);
r = await worker.fetch(req("/?s1=rahim"), env, ctx);
html = await r.text();
check("landing progress card 3/3 + bar + toast + poll",
  html.includes("3/3 offers completed") && html.includes('id="barFill"') &&
  html.includes('id="toast"') && html.includes("/api/progress") && html.includes("Offer completed"));
r = await worker.fetch(req("/"), env, ctx);
html = await r.text();
check("live ticker shows who completed + cut amount",
  html.includes('class="ticker"') && html.includes("LIVE") && html.includes("rahim") && html.includes("completed"));
check("guest landing shows progress card 0/3 + steps, no poll s1", html.includes('id="progressCard"') && html.includes("0/3 offers completed") && html.includes("How it works"));
r = await worker.fetch(req("/api/state", { headers: { cookie: cookie2 } }), env, ctx);
state = await r.json();
const rahimRow = state.users.find(u => u.username === "rahim");
check("admin state goal 3 + rahim leads/earned stats",
  state.progress_goal === 3 && rahimRow.leads === 3 && rahimRow.total_payout === 3);
check("admin state totals", state.total_leads === leads.size && state.total_payout > 0);
check("recent leads carry promoter s1", state.leads.some(l => l.s1 === "rahim"));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
