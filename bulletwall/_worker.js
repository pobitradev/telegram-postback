// BulletWall — standalone offerwall for publishers.
// Cloudflare Pages advanced mode worker + D1 (DB binding).
// Offers: AdBlue feed (owner enters User ID + Offers API key in /admin).
// Publishers apply, get a wall link, set their cut %, receive postbacks.
// Lead -> publisher postback + Telegram alert. Keys server-side only.
const enc = new TextEncoder();
const b64 = (bytes) => { let s=""; for (const b of bytes) s+=String.fromCharCode(b); return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); };
const unb64 = (str) => { str=String(str).replace(/-/g,"+").replace(/_/g,"/"); while(str.length%4)str+="="; return Uint8Array.from(atob(str),c=>c.charCodeAt(0)); };
const randToken=(n=24)=>{const a=new Uint8Array(n);crypto.getRandomValues(a);return b64(a);};
async function sha256hex(t){const h=await crypto.subtle.digest("SHA-256",enc.encode(t));return[...new Uint8Array(h)].map(b=>b.toString(16).padStart(2,"0")).join("");}
async function pbkdf2(pw,salt){const k=await crypto.subtle.importKey("raw",enc.encode(pw),"PBKDF2",false,["deriveBits"]);const bits=await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:unb64(salt),iterations:100000},k,256);return b64(new Uint8Array(bits));}
function tse(a,b){const x=enc.encode(String(a||"")),y=enc.encode(String(b||""));if(x.length!==y.length||!x.length)return false;let d=0;for(let i=0;i<x.length;i++)d|=x[i]^y[i];return d===0;}
const esc=s=>String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const cap=(v,n=300)=>String(v??"").slice(0,n);
const maskKey=k=>{k=String(k||"");return !k?"":k.length>8?`${k.slice(0,4)}…••••••…${k.slice(-4)}`:"••••••••";};

async function initDb(db){await db.batch([
 db.prepare(`CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS publishers(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT UNIQUE NOT NULL,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,site TEXT,password_salt TEXT NOT NULL,password_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',cut INTEGER NOT NULL DEFAULT 20,postback_url TEXT DEFAULT '',balance_coins INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,kind TEXT NOT NULL,ref TEXT NOT NULL,exp INTEGER NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS leads(lead_id TEXT PRIMARY KEY,publisher_code TEXT,subid TEXT,offer_name TEXT,payout REAL,member_coins INTEGER,publisher_coins INTEGER,country TEXT,telegram_status TEXT,forward_status TEXT,created_at INTEGER NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS clicks(id TEXT PRIMARY KEY,link TEXT NOT NULL,created_at INTEGER NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS offer_cache(cache_key TEXT PRIMARY KEY,offers_json TEXT NOT NULL,fetched_at INTEGER NOT NULL)`),
 db.prepare(`CREATE TABLE IF NOT EXISTS rate(bucket TEXT PRIMARY KEY,count INTEGER NOT NULL)`),
]);}
const getS=async(db,k)=>{const r=await db.prepare(`SELECT v FROM settings WHERE k=?`).bind(k).first();return r?r.v:null;};
const setS=async(db,k,v)=>db.prepare(`INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).bind(k,v).run();
async function rateLimit(db,key,limit){const m=Math.floor(Date.now()/60000),b=`${key}:${m}`;const r=await db.prepare(`SELECT count FROM rate WHERE bucket=?`).bind(b).first();const c=(r?r.count:0)+1;await db.prepare(`INSERT INTO rate(bucket,count) VALUES(?,?) ON CONFLICT(bucket) DO UPDATE SET count=excluded.count`).bind(b,c).run();return c<=limit;}

const SEC={"content-security-policy":"default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'","x-content-type-options":"nosniff","referrer-policy":"no-referrer","strict-transport-security":"max-age=31536000; includeSubDomains"};
const html=(body,status=200,extra={})=>new Response(body,{status,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store",...SEC,...extra}});
const json=(d,status=200)=>new Response(JSON.stringify(d),{status,headers:{"content-type":"application/json","cache-control":"no-store",...SEC}});
const redirect=(loc,extra={})=>new Response(null,{status:303,headers:{location:loc,...SEC,...extra}});

async function makeSession(db,kind,ref){const t=randToken(32);await db.prepare(`INSERT INTO sessions(hash,kind,ref,exp) VALUES(?,?,?,?)`).bind(await sha256hex(t),kind,String(ref),Date.now()+7*864e5).run();return `bw_session=${t}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${7*86400}`;}
async function sessionOf(req,db){const m=(req.headers.get("cookie")||"").match(/(?:^|;\s*)bw_session=([^;]+)/);if(!m)return null;const r=await db.prepare(`SELECT kind,ref,exp FROM sessions WHERE hash=?`).bind(await sha256hex(m[1])).first();return r&&r.exp>Date.now()?r:null;}
async function publisherOf(req,db){const s=await sessionOf(req,db);if(!s||s.kind!=="publisher")return null;return db.prepare(`SELECT * FROM publishers WHERE id=?`).bind(Number(s.ref)).first();}
const isAdmin=async(req,db)=>{const s=await sessionOf(req,db);return !!(s&&s.kind==="admin");};

// ---- AdBlue feed ----
const FEED="https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php";
function pick(o,names){for(const n of names)if(o&&o[n]!==undefined&&o[n]!==null&&o[n]!=="")return o[n];return null;}
function normalize(raw){let list=Array.isArray(raw)?raw:null;if(!list&&raw&&typeof raw==="object"){for(const k of["offers","data","results","items","campaigns"])if(Array.isArray(raw[k])){list=raw[k];break;}}if(!list)return[];
 const out=[];for(const o of list.slice(0,100)){if(!o||typeof o!=="object")continue;const name=cap(pick(o,["anchor","name","title","offer_name"]),200);const link=cap(pick(o,["url","link","tracking_url","click_url"]),1000);if(!name||!/^https:\/\//i.test(link))continue;
  out.push({id:cap(pick(o,["id","offer_id"])??name,80),name,link,payout:Math.max(0,Math.min(10000,parseFloat(pick(o,["payout","amount","reward","price"]))||0)),image:(()=>{const i=cap(pick(o,["image","picture","icon","image_url","icon_url"]),500);return/^https:\/\//i.test(i)?i:"";})(),desc:cap(pick(o,["conversion","description","requirements","requirement"]),300),category:cap(pick(o,["category","type"])||"Offer",40)});}return out;}
async function fetchOffers(db,{country="",device="desktop",ip="",ua="",s1=""}={}){
 const userId=((await getS(db,"adblue_user_id"))||"").trim(),apiKey=((await getS(db,"api_key"))||"").trim();
 if(!userId||!apiKey)return{configured:false,offers:[],missing:[!userId&&"User ID",!apiKey&&"Offers API key"].filter(Boolean)};
 const ck=`${country}:${device}`;const cached=await db.prepare(`SELECT offers_json,fetched_at FROM offer_cache WHERE cache_key=?`).bind(ck).first();
 if(cached&&Date.now()-cached.fetched_at<5*60*1000)return{configured:true,offers:JSON.parse(cached.offers_json),cached:true};
 const params=new URLSearchParams({user_id:userId,api_key:apiKey,s1,s2:"",ip,user_agent:ua});
 let offers=[];try{const ctrl=new AbortController();const t=setTimeout(()=>ctrl.abort(),8000);const res=await fetch(`${FEED}?${params}`,{headers:{accept:"application/json","user-agent":ua||"BulletWall/1.0"},signal:ctrl.signal});clearTimeout(t);
  if(res.ok){let text=await res.text();const j=text.match(/^[\w$.]+\((.*)\)\s*;?\s*$/s);if(j)text=j[1];offers=normalize(JSON.parse(text));}}catch(e){}
 if(!offers.length&&cached)return{configured:true,offers:JSON.parse(cached.offers_json),cached:true,stale:true};
 const final=offers.slice(0,30);
 await db.prepare(`INSERT INTO offer_cache(cache_key,offers_json,fetched_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO UPDATE SET offers_json=excluded.offers_json,fetched_at=excluded.fetched_at`).bind(ck,JSON.stringify(final),Date.now()).run();
 return{configured:true,offers:final};}
const deviceOf=req=>{const ua=req.headers.get("user-agent")||"";return/iphone|ipad|ipod/i.test(ua)?"ios":/android/i.test(ua)?"android":/mobile/i.test(ua)?"mobile":"desktop";};

// ---- UI ----
const CSS=`*{box-sizing:border-box;margin:0;padding:0}html,body{overflow-x:hidden;max-width:100%}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:radial-gradient(1000px 520px at 50% -140px,#123a6e 0%,#050d1d 60%);color:#eaf2ff;min-height:100vh}
.wrap{max-width:980px;margin:0 auto;padding:0 16px 50px;min-height:100dvh;display:flex;flex-direction:column}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 2px;border-bottom:1px solid #1d3a63;flex-wrap:wrap}
.logo{display:flex;align-items:center;gap:11px;font-size:22px;font-weight:900;color:#fff;text-decoration:none}.logo i{width:42px;height:42px;border-radius:12px;background:linear-gradient(180deg,rgba(255,255,255,.5),transparent 50%),linear-gradient(135deg,#22c55e,#0e7a3d);display:flex;align-items:center;justify-content:center;font-style:normal;font-size:22px;box-shadow:0 8px 24px rgba(34,197,94,.45)}.logo span{color:#38bdf8}
nav{display:flex;gap:8px;flex-wrap:wrap}nav a{color:#bcd4f5;text-decoration:none;font-weight:700;font-size:14px;padding:9px 14px;border-radius:99px;border:1px solid #1d3a63;background:rgba(13,32,61,.7)}nav a:hover{color:#fff;border-color:#38bdf8}
.hero{text-align:center;padding:52px 10px 30px}.pill{display:inline-block;background:rgba(56,189,248,.14);color:#7dd3fc;border:1px solid rgba(56,189,248,.5);border-radius:999px;padding:7px 16px;font-size:13px;font-weight:800}
h1{font-size:clamp(30px,6vw,48px);font-weight:900;line-height:1.12;margin:18px 0 12px}h1 span{color:#22c55e}
.sub{color:#a9c2e4;font-size:17px;line-height:1.6;max-width:620px;margin:0 auto}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:linear-gradient(180deg,rgba(255,255,255,.45),transparent 50%),linear-gradient(135deg,#2ee06f,#0e7a3d);color:#04150a;border:1px solid rgba(255,255,255,.4);border-radius:14px;padding:14px 26px;font-weight:900;font-size:16px;cursor:pointer;text-decoration:none;box-shadow:inset 0 2px 0 rgba(255,255,255,.7),0 12px 30px rgba(34,197,94,.35)}.btn:hover{filter:brightness(1.08)}
.btn.ghost{background:#0d203d;color:#dbeafe;border-color:#1d3a63;box-shadow:none}.btn.small{padding:9px 16px;font-size:14px;border-radius:11px}.btn.full{width:100%;margin-top:16px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:34px}@media(max-width:700px){.grid{grid-template-columns:1fr}}
.card{background:linear-gradient(180deg,rgba(255,255,255,.13),transparent 42%),linear-gradient(180deg,#0d2247,#071633);border:1px solid #1d3a63;border-top:4px solid rgba(255,255,255,.75);border-radius:22px;padding:24px;box-shadow:inset 0 2px 0 rgba(255,255,255,.4),0 20px 46px rgba(0,0,0,.45)}
.card h3{font-size:18px;margin-bottom:8px}.card p{color:#a9c2e4;font-size:14px;line-height:1.6}.card .ic{font-size:30px;margin-bottom:12px}
.panel{background:linear-gradient(180deg,rgba(255,255,255,.12),transparent 42%),#0a1c3a;border:1px solid #1d3a63;border-top:4px solid rgba(255,255,255,.75);border-radius:22px;padding:26px;max-width:600px;width:100%;margin:34px auto;box-shadow:inset 0 2px 0 rgba(255,255,255,.4),0 20px 50px rgba(0,0,0,.45)}
.panel.wide{max-width:860px}.panel h1{font-size:25px;margin:0 0 8px}.panel p{color:#a9c2e4;font-size:14px;line-height:1.6}
label{display:block;font-size:13px;font-weight:800;color:#cfe3ff;margin:16px 0 7px}
input,select{width:100%;background:#050f22;border:1.5px solid #1d3a63;border-radius:13px;color:#fff;padding:13px 15px;font-size:15px;outline:none}input:focus{border-color:#38bdf8}
.hint{font-size:12px;color:#7e9cc4;margin-top:5px;line-height:1.55}
.msg{background:#0b2e1c;border:1px solid #166534;border-radius:13px;padding:13px;font-size:14px;margin:14px 0;word-break:break-all;line-height:1.55}.msg.err{background:#2a1215;border-color:#991b1b}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:10px}td,th{padding:9px 6px;border-bottom:1px solid #1d3a63;text-align:left;word-break:break-word;vertical-align:top}
h2{font-size:20px;margin:28px 0 6px}.badge{display:inline-block;padding:3px 10px;border-radius:99px;font-size:12px;font-weight:800}.badge.ok{background:#14532d;color:#4ade80}.badge.wait{background:#3a2c07;color:#fbbf24}.badge.no{background:#3a0d12;color:#f87171}
.offer{display:flex;gap:16px;align-items:center;background:linear-gradient(180deg,rgba(255,255,255,.12),transparent 42%),linear-gradient(180deg,#0d2247,#071633);border:1px solid #1d3a63;border-radius:20px;padding:18px;margin-top:14px;box-shadow:0 16px 38px rgba(0,0,0,.4)}
.offer img,.offer .oicon{width:76px;height:76px;flex:0 0 76px;border-radius:17px;object-fit:cover;background:#12305c;display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:900;color:#38bdf8}
.offer .name{font-size:18px;font-weight:800;line-height:1.3;overflow-wrap:anywhere}.offer .desc{color:#a9c2e4;font-size:14px;line-height:1.5;margin-top:5px}
.offer .coins{color:#22c55e;font-weight:900;font-size:16px;margin-top:7px}.offer .side{margin-left:auto;text-align:center;flex:0 0 auto}
.avail{color:#a9c2e4;font-size:13px;margin-bottom:9px}.avail i{display:inline-block;width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 9px #22c55e;margin-right:6px}
@media(max-width:560px){.offer{flex-wrap:wrap}.offer img,.offer .oicon{width:60px;height:60px;flex-basis:60px}.offer .side{margin-left:0;width:100%}.offer .side .btn{width:100%}.panel{padding:20px 17px}}
.empty{border:1px dashed #2b5285;border-radius:20px;padding:36px 22px;text-align:center;color:#a9c2e4;line-height:1.65;margin-top:18px}
footer{color:#6f8db5;font-size:12px;line-height:1.65;text-align:center;padding:34px 10px 0;margin-top:auto}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:18px}@media(max-width:560px){.stats{grid-template-columns:1fr 1fr}}
.stat{background:#071633;border:1px solid #1d3a63;border-radius:16px;padding:16px;text-align:center}.stat b{display:block;font-size:24px;color:#22c55e}.stat span{color:#8fb0d9;font-size:12px;font-weight:700}`;
const layout=(title,body)=>`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="description" content="BulletWall — the offerwall for publishers. Add one wall link, set your cut, earn on every completion."><style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
const header=(extra="")=>`<header><a class="logo" href="/"><i>🧱</i>Bullet<span>Wall</span></a><nav><a href="/">Home</a><a href="/apply">Become a Publisher</a><a href="/dashboard">Dashboard</a>${extra}</nav></header>`;
const footer=`<footer>Rewards are credited only after the advertiser confirms a valid completion. Duplicate or fraudulent completions are not rewarded.<br>© ${new Date().getFullYear()} BulletWall. All rights reserved.</footer>`;

async function landing(env){const db=env.DB;const pubs=await db.prepare(`SELECT COUNT(*) c FROM publishers WHERE status='approved'`).first();const leads=await db.prepare(`SELECT COUNT(*) c FROM leads`).first();
 return html(layout("BulletWall — Offerwall for Publishers",`${header()}
 <section class="hero"><span class="pill">⚡ Offerwall for Publishers</span>
 <h1>Add one wall.<br>Earn on every <span>completion</span>.</h1>
 <p class="sub">Put the BulletWall link on your site or app. Your users complete offers, you set your own cut, and every lead is credited automatically with a postback to your server.</p>
 <p style="margin-top:26px;display:flex;gap:12px;justify-content:center;flex-wrap:wrap"><a class="btn" href="/apply">Become a Publisher →</a><a class="btn ghost" href="/wall?pub=demo&subid=demo">Preview the Wall</a></p>
 <div class="stats" style="max-width:560px;margin:34px auto 0"><div class="stat"><b>${pubs?pubs.c:0}</b><span>APPROVED PUBLISHERS</span></div><div class="stat"><b>${leads?leads.c:0}</b><span>LEADS CREDITED</span></div><div class="stat"><b>500</b><span>COINS PER $1</span></div></div></section>
 <section class="grid">
  <div class="card"><div class="ic">🔗</div><h3>One wall link</h3><p>Apply, get your personal wall link with your publisher code, and pass your user ID as subid. No SDK, no heavy setup.</p></div>
  <div class="card"><div class="ic">✂️</div><h3>You set the cut</h3><p>Choose your margin percentage. Offer prices on your wall update automatically — your cut is credited to your balance on every lead.</p></div>
  <div class="card"><div class="ic">📡</div><h3>Instant postback</h3><p>Every confirmed completion fires a postback to your URL with the coins your user earned, so you can credit them instantly.</p></div>
 </section>${footer}`));}

const applyPage=(msg="",err=false)=>html(layout("BulletWall — Become a Publisher",`${header()}
 <div class="panel"><h1>Become a Publisher</h1><p>Apply once. After approval you get your wall link, cut settings and postback setup in your dashboard.</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <form method="post" action="/apply">
 <label>Your name</label><input name="name" required minlength="2" maxlength="80" autocomplete="name">
 <label>Email</label><input name="email" type="email" required maxlength="120" autocomplete="email">
 <label>Your site / app URL</label><input name="site" type="url" maxlength="200" placeholder="https://yoursite.com">
 <label>Password (at least 8 characters)</label><input name="password" type="password" required minlength="8" autocomplete="new-password">
 <label>Your cut (%)</label><input name="cut" type="number" min="0" max="90" step="1" value="20">
 <div class="hint">Example: offer payout $0.40 = 200 coins. Cut 20% → you earn 40 coins, your user sees 160 coins.</div>
 <button class="btn full" type="submit">Apply Now →</button></form>
 <p style="margin-top:16px;text-align:center">Already a publisher? <a href="/login" style="color:#38bdf8;font-weight:800">Log in</a></p></div>${footer}`),err?400:200);

const loginPage=(msg="",err=false)=>html(layout("BulletWall — Publisher Login",`${header()}
 <div class="panel"><h1>Publisher Login</h1><p>Log in to your BulletWall dashboard.</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <form method="post" action="/login"><label>Email</label><input name="email" type="email" required autocomplete="email">
 <label>Password</label><input name="password" type="password" required autocomplete="current-password">
 <button class="btn full" type="submit">Log in</button></form>
 <p style="margin-top:16px;text-align:center">New here? <a href="/apply" style="color:#38bdf8;font-weight:800">Become a Publisher</a></p></div>${footer}`),err?400:200);

async function dashboard(req,env,msg="",err=false){const db=env.DB;const pub=await publisherOf(req,db);if(!pub)return redirect("/login");
 const origin=new URL(req.url).origin;const wallLink=`${origin}/wall?pub=${pub.code}&subid={subid}`;
 const leads=await db.prepare(`SELECT offer_name,subid,payout,member_coins,publisher_coins,country,created_at FROM leads WHERE publisher_code=? ORDER BY created_at DESC LIMIT 15`).bind(pub.code).all();
 const rows=(leads.results||[]).map(r=>`<tr><td>${esc(r.offer_name||"-")}</td><td>${esc(r.subid||"-")}</td><td>$${Number(r.payout||0).toFixed(2)}</td><td>${r.member_coins}</td><td>${r.publisher_coins}</td><td>${esc(r.country||"-")}</td></tr>`).join("");
 const badge=pub.status==="approved"?`<span class="badge ok">APPROVED</span>`:pub.status==="rejected"?`<span class="badge no">REJECTED</span>`:`<span class="badge wait">PENDING APPROVAL</span>`;
 return html(layout("BulletWall — Dashboard",`${header()}
 <div class="panel wide"><h1>Welcome, ${esc(pub.name)} ${badge}</h1>
 <p>Publisher code: <b style="color:#fff">${esc(pub.code)}</b> · Balance: <b style="color:#22c55e">${pub.balance_coins} coins</b></p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 ${pub.status!=="approved"?`<div class="msg err">Your wall link activates after admin approval. You can set your cut and postback URL now.</div>`:""}
 <label>Your wall link (replace {subid} with your user ID)</label><div class="msg">${esc(wallLink)}</div>
 <form method="post" action="/dashboard/save">
 <label>Your cut (%)</label><input name="cut" type="number" min="0" max="90" step="1" value="${pub.cut}">
 <div class="hint">Prices on your wall show after this cut. Your cut coins land in your balance on every lead.</div>
 <label>Your postback URL</label><input name="postback_url" type="url" maxlength="500" value="${esc(pub.postback_url||"")}" placeholder="https://yoursite.com/postback?subid={subid}&coins={coins}&lead_id={lead_id}">
 <div class="hint">We call this URL on every confirmed lead. Placeholders: {subid} {coins} {payout} {lead_id} {offer_name} {country}.</div>
 <p style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" type="submit">Save settings</button>
 <a class="btn ghost" href="/wall?pub=${esc(pub.code)}&subid=preview">Preview my wall</a></p></form>
 <h2>Recent leads</h2>${rows?`<table><tr><th>Offer</th><th>Subid</th><th>Payout</th><th>User coins</th><th>Your coins</th><th>Country</th></tr>${rows}</table>`:`<p>No leads yet.</p>`}
 <form method="post" action="/logout" style="margin-top:22px"><button class="btn ghost small" type="submit">Log out</button></form>
 </div>${footer}`));}

async function wallPage(req,env){const db=env.DB;const url=new URL(req.url);
 const code=cap(url.searchParams.get("pub"),40).replace(/[^A-Za-z0-9_-]/g,"");
 const subid=cap(url.searchParams.get("subid"),80).replace(/[^A-Za-z0-9._-]/g,"")||"guest";
 let pub=null,cut=20;
 if(code&&code!=="demo"){pub=await db.prepare(`SELECT * FROM publishers WHERE code=?`).bind(code).first();
  if(!pub||pub.status!=="approved")return html(layout("BulletWall",`${header()}<div class="empty"><b>This wall is not active yet.</b><br>The publisher link may be wrong or still waiting for approval.</div>${footer}`),404);
  cut=pub.cut;}
 const country=cap(req.cf?.country||req.headers.get("cf-ipcountry")||"",2).toUpperCase();
 const s1=`${code||"demo"}.${subid}`;
 const{configured,offers}=await fetchOffers(db,{country,device:deviceOf(req),ip:req.headers.get("cf-connecting-ip")||"",ua:req.headers.get("user-agent")||"",s1});
 const cards=[];
 for(const o of offers){const clickId=(await sha256hex(o.link+"|"+s1)).slice(0,24);
  await db.prepare(`INSERT INTO clicks(id,link,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET link=excluded.link`).bind(clickId,o.link,Date.now()).run();
  const coins=Math.floor(o.payout*500*(100-cut)/100);
  cards.push(`<article class="offer">${o.image?`<img src="${esc(o.image)}" alt="" loading="lazy">`:`<div class="oicon">${esc(o.name.slice(0,1).toUpperCase())}</div>`}
   <div><div class="name">${esc(o.name)}</div>${o.desc?`<div class="desc">${esc(o.desc)}</div>`:""}
   <div class="coins">🪙 ${coins} coins</div><div class="hint">${esc(o.category)}</div></div>
   <div class="side"><div class="avail"><i></i>Available Now</div><a class="btn small" href="/go/${clickId}?s1=${encodeURIComponent(s1)}" rel="nofollow noopener">Start Now →</a></div></article>`);}
 return html(layout("BulletWall — Earn Coins",`${header()}
 <section class="hero" style="padding:36px 10px 6px"><span class="pill">🧱 BulletWall</span>
 <h1 style="font-size:clamp(26px,5vw,38px)">Complete offers, <span>earn coins</span></h1>
 <p class="sub">Pick any offer below and follow the steps. Coins are credited after the advertiser confirms your completion.</p></section>
 ${!configured?`<div class="empty"><b>Offers are being set up.</b><br>Please check back soon.</div>`:cards.length?cards.join(""):`<div class="empty"><b>No offers available right now</b> for your country and device.<br>Please check back later.</div>`}
 ${footer}`));}

async function goRedirect(req,env,id){const db=env.DB;const row=await db.prepare(`SELECT link FROM clicks WHERE id=?`).bind(cap(id,64)).first();
 if(!row||!/^https:\/\//i.test(row.link))return html(layout("Not found",`${header()}<div class="empty">This offer is no longer available.</div>${footer}`),404);
 const s1=cap(new URL(req.url).searchParams.get("s1"),120).replace(/[^A-Za-z0-9._-]/g,"");
 let link=row.link;if(link.includes("SUBID1HERE"))link=link.replaceAll("SUBID1HERE",encodeURIComponent(s1));
 try{const u=new URL(link);u.searchParams.set("s1",s1);link=u.toString();}catch{link+=(link.includes("?")?"&":"?")+"s1="+encodeURIComponent(s1);}
 return new Response(null,{status:302,headers:{location:link,...SEC}});}

// ---- Telegram ----
const escHtml=s=>String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
async function sendTelegram(token,chatId,text){const res=await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,text,parse_mode:"HTML",disable_web_page_preview:true})});if(!res.ok)throw new Error("telegram "+res.status);}

async function postback(req,env){const db=env.DB;const ip=req.headers.get("cf-connecting-ip")||"unknown";
 if(!(await rateLimit(db,`pb:${ip}`,120)))return json({ok:false,error:"rate_limited"},429);
 const url=new URL(req.url);const secret=await getS(db,"postback_secret");
 if(!secret||!tse(url.searchParams.get("secret")||"",secret))return json({ok:false,error:"bad_secret"},403);
 const leadId=cap(url.searchParams.get("lead_id"),64);if(!leadId)return json({ok:false,error:"lead_id_required"},400);
 if(await db.prepare(`SELECT lead_id FROM leads WHERE lead_id=?`).bind(leadId).first())return json({ok:true,duplicate:true});
 const payout=Math.max(0,Math.min(10000,parseFloat(url.searchParams.get("payout"))||0));
 const s1=cap(url.searchParams.get("s1"),120);const dot=s1.indexOf(".");
 const pubCode=dot>0?s1.slice(0,dot):"",subid=dot>0?s1.slice(dot+1):s1;
 const pub=pubCode?await db.prepare(`SELECT * FROM publishers WHERE code=?`).bind(pubCode).first():null;
 const cut=pub?pub.cut:20;const totalCoins=Math.floor(payout*500);
 const publisherCoins=Math.floor(totalCoins*cut/100),memberCoins=totalCoins-publisherCoins;
 const offerName=cap(url.searchParams.get("offer_name"),200),country=cap(url.searchParams.get("country_code"),8);
 await db.prepare(`INSERT INTO leads(lead_id,publisher_code,subid,offer_name,payout,member_coins,publisher_coins,country,telegram_status,forward_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  .bind(leadId,pubCode,subid,offerName,payout,memberCoins,publisherCoins,country,"pending","pending",Date.now()).run();
 if(pub)await db.prepare(`UPDATE publishers SET balance_coins=balance_coins+? WHERE id=?`).bind(publisherCoins,pub.id).run();
 let forward="no publisher postback";
 if(pub&&pub.postback_url){try{const u=pub.postback_url.replaceAll("{subid}",encodeURIComponent(subid)).replaceAll("{coins}",String(memberCoins)).replaceAll("{payout}",String(payout)).replaceAll("{lead_id}",encodeURIComponent(leadId)).replaceAll("{offer_name}",encodeURIComponent(offerName)).replaceAll("{country}",encodeURIComponent(country));
   const ctrl=new AbortController();const t=setTimeout(()=>ctrl.abort(),6000);const r=await fetch(u,{signal:ctrl.signal});clearTimeout(t);forward=r.ok?"sent":"failed "+r.status;}catch(e){forward="failed";}}
 let tg="not configured";const botToken=await getS(db,"bot_token"),chatId=await getS(db,"chat_id");
 if(botToken&&chatId){try{await sendTelegram(botToken,chatId,["🎉 <b>New BulletWall lead!</b>",offerName?`🎁 <b>Offer:</b> ${escHtml(offerName)}`:"",`💰 <b>Payout:</b> $${payout.toFixed(2)}`,`🪙 <b>User coins:</b> ${memberCoins} · <b>Publisher cut:</b> ${publisherCoins} (${cut}%)`,pub?`🧱 <b>Publisher:</b> ${escHtml(pub.name)} (${escHtml(pubCode)})`:`🧱 <b>Publisher code:</b> ${escHtml(pubCode||"-")}`,`👤 <b>Subid:</b> ${escHtml(subid||"-")}`,country?`🌍 <b>Country:</b> ${escHtml(country)}`:"",`🧾 <b>Lead ID:</b> ${escHtml(leadId)}`].filter(Boolean).join("\n"));tg="sent";}catch(e){tg="failed";}}
 await db.prepare(`UPDATE leads SET telegram_status=?,forward_status=? WHERE lead_id=?`).bind(tg,forward,leadId).run();
 return json({ok:true,member_coins:memberCoins,publisher_coins:publisherCoins,telegram:tg,forward});}

// ---- Admin ----
async function adminPage(req,env,msg="",err=false){const db=env.DB;
 if(!(await getS(db,"admin_password_hash")))return html(layout("BulletWall — Admin Setup",`${header()}
  <div class="panel"><h1>BulletWall admin setup</h1><p>Create your admin password. You will use it to open the admin panel.</p>
  ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
  <form method="post" action="/admin/setup"><label>Admin password (at least 8 characters)</label><input type="password" name="password" required minlength="8" autocomplete="new-password">
  <label>Repeat password</label><input type="password" name="password2" required minlength="8" autocomplete="new-password">
  <button class="btn full" type="submit">Create password</button></form></div>${footer}`));
 if(!(await isAdmin(req,db)))return html(layout("BulletWall — Admin Login",`${header()}
  <div class="panel"><h1>Admin login</h1><p>Enter your admin password.</p>
  ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
  <form method="post" action="/admin/login"><label>Password</label><input type="password" name="password" required autocomplete="current-password">
  <button class="btn full" type="submit">Log in</button></form></div>${footer}`));
 const userId=(await getS(db,"adblue_user_id"))||"",savedKey=(await getS(db,"api_key"))||"",botToken=(await getS(db,"bot_token"))||"",chatId=(await getS(db,"chat_id"))||"";
 let secret=await getS(db,"postback_secret");if(!secret){secret=randToken(24);await setS(db,"postback_secret",secret);}
 const origin=new URL(req.url).origin;
 const pbLink=`${origin}/postback?secret=${secret}&lead_id={lead_id}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&country_code={country_code}&s1={s1}&s2={s2}&click_id={click_id}&status={status}&unix={unix}`;
 const pubs=await db.prepare(`SELECT * FROM publishers ORDER BY created_at DESC LIMIT 50`).all();
 const pubRows=(pubs.results||[]).map(p=>`<tr><td><b>${esc(p.name)}</b><br>${esc(p.email)}<br><span class="hint">${esc(p.site||"")}</span></td><td>${esc(p.code)}</td><td>${p.cut}%</td><td>${p.balance_coins}</td>
  <td>${p.status==="approved"?`<span class="badge ok">APPROVED</span>`:p.status==="rejected"?`<span class="badge no">REJECTED</span>`:`<span class="badge wait">PENDING</span>`}</td>
  <td><form method="post" action="/admin/publisher" style="display:flex;gap:6px;flex-wrap:wrap"><input type="hidden" name="id" value="${p.id}">
  <button class="btn small" name="action" value="approve" type="submit">Approve</button>
  <button class="btn ghost small" name="action" value="reject" type="submit">Reject</button></form></td></tr>`).join("");
 const leads=await db.prepare(`SELECT * FROM leads ORDER BY created_at DESC LIMIT 15`).all();
 const leadRows=(leads.results||[]).map(r=>`<tr><td>${esc(r.offer_name||"-")}</td><td>${esc(r.publisher_code||"-")}</td><td>${esc(r.subid||"-")}</td><td>$${Number(r.payout||0).toFixed(2)}</td><td>${r.member_coins}/${r.publisher_coins}</td><td>${esc(r.telegram_status||"-")}</td></tr>`).join("");
 return html(layout("BulletWall — Admin",`${header()}
 <div class="panel wide"><h1>BulletWall admin</h1><p>Connect the AdBlue feed, Telegram alerts, and approve publishers.</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <form method="post" action="/admin/save">
 <label>AdBlue User ID ${userId?`<span style="color:#4ade80">saved ✓ ${esc(userId)}</span>`:`<span style="color:#fbbf24">not set</span>`}</label>
 <input name="adblue_user_id" inputmode="numeric" value="${esc(userId)}" placeholder="e.g. 811786">
 <label>AdBlue Offers API key ${savedKey?`<span style="color:#4ade80">saved ✓ ${esc(maskKey(savedKey))}</span>`:`<span style="color:#fbbf24">not set</span>`}</label>
 <input type="password" name="api_key" autocomplete="off" placeholder="${savedKey?"•••••••• (leave empty to keep)":"Paste the Offers API key"}">
 <div class="hint">Stored server-side only, never sent to browsers. Leave empty to keep the saved key.</div>
 <label>Telegram bot token ${botToken?`<span style="color:#4ade80">saved ✓ ${esc(maskKey(botToken))}</span>`:`<span style="color:#fbbf24">not set</span>`}</label>
 <input type="password" name="bot_token" autocomplete="off" placeholder="${botToken?"•••••••• (leave empty to keep)":"Paste bot token from BotFather"}">
 <label>Telegram chat ID / channel ID ${chatId?`<span style="color:#4ade80">saved ✓ ${esc(chatId)}</span>`:`<span style="color:#fbbf24">not set</span>`}</label>
 <input name="chat_id" value="${esc(chatId)}" placeholder="-1001234567890 or @channelname" autocomplete="off">
 <p style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" type="submit">Save settings</button>
 <button class="btn ghost" type="submit" formaction="/admin/test-feed">Test feed</button>
 <button class="btn ghost" type="submit" formaction="/admin/test-telegram">Send Telegram test</button></p></form>
 <label>Postback link for AdBlue (API → Postback) — one link for the whole wall</label><div class="msg">${esc(pbLink)}</div>
 <form method="post" action="/admin/regen-secret" style="display:inline"><button class="btn ghost small" type="submit">Regenerate secret</button></form>
 <form method="post" action="/admin/test-postback" style="display:inline;margin-left:8px"><button class="btn small" type="submit">Send test postback</button></form>
 <h2>Publishers</h2>${pubRows?`<table><tr><th>Publisher</th><th>Code</th><th>Cut</th><th>Balance</th><th>Status</th><th>Action</th></tr>${pubRows}</table>`:`<p>No publishers yet.</p>`}
 <h2>Recent leads</h2>${leadRows?`<table><tr><th>Offer</th><th>Publisher</th><th>Subid</th><th>Payout</th><th>User/Pub coins</th><th>Telegram</th></tr>${leadRows}</table>`:`<p>No leads yet.</p>`}
 <form method="post" action="/admin/logout" style="margin-top:22px"><button class="btn ghost small" type="submit">Log out</button></form>
 </div>${footer}`));}

export default{async fetch(req,env){const db=env.DB;await initDb(db);
 const url=new URL(req.url),path=url.pathname,ip=req.headers.get("cf-connecting-ip")||"unknown";
 if(path==="/health")return json({ok:true,service:"bulletwall"});
 if(path==="/"&&req.method==="GET")return landing(env);
 if(path==="/apply"&&req.method==="GET")return applyPage();
 if(path==="/login"&&req.method==="GET")return loginPage();
 if(path==="/dashboard"&&req.method==="GET")return dashboard(req,env);
 if(path==="/wall"&&req.method==="GET")return wallPage(req,env);
 if(path.startsWith("/go/"))return goRedirect(req,env,path.slice(4));
 if(path==="/postback")return postback(req,env);
 if(path==="/admin"&&req.method==="GET")return adminPage(req,env);

 if(req.method==="POST"&&path==="/apply"){
  if(!(await rateLimit(db,`apply:${ip}`,10)))return applyPage("Too many attempts. Try again in a minute.",true);
  const f=await req.formData();const name=cap(f.get("name"),80).trim(),email=cap(f.get("email"),120).trim().toLowerCase(),site=cap(f.get("site"),200).trim(),pw=String(f.get("password")||"");
  const cut=Math.max(0,Math.min(90,parseInt(f.get("cut"))||20));
  if(name.length<2)return applyPage("Please enter your name.",true);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return applyPage("That email does not look right.",true);
  if(site&&!/^https?:\/\//i.test(site))return applyPage("Site URL must start with https://",true);
  if(pw.length<8)return applyPage("Password must be at least 8 characters.",true);
  if(await db.prepare(`SELECT id FROM publishers WHERE email=?`).bind(email).first())return applyPage("This email already applied. Log in instead.",true);
  const salt=randToken(16),code="bw"+randToken(6).replace(/[^A-Za-z0-9]/g,"").slice(0,8).toLowerCase();
  const r=await db.prepare(`INSERT INTO publishers(code,name,email,site,password_salt,password_hash,status,cut,created_at) VALUES(?,?,?,?,?,?, 'pending',?,?)`)
   .bind(code,name,email,site,salt,await pbkdf2(pw,salt),cut,Date.now()).run();
  const cookie=await makeSession(db,"publisher",r.meta.last_row_id);
  return redirect("/dashboard",{"set-cookie":cookie});}
 if(req.method==="POST"&&path==="/login"){
  if(!(await rateLimit(db,`login:${ip}`,10)))return loginPage("Too many attempts. Try again in a minute.",true);
  const f=await req.formData();const email=cap(f.get("email"),120).trim().toLowerCase(),pw=String(f.get("password")||"");
  const pub=await db.prepare(`SELECT * FROM publishers WHERE email=?`).bind(email).first();
  if(!pub||!tse(await pbkdf2(pw,pub.password_salt),pub.password_hash))return loginPage("Wrong email or password.",true);
  return redirect("/dashboard",{"set-cookie":await makeSession(db,"publisher",pub.id)});}
 if(req.method==="POST"&&path==="/logout"){const s=await sessionOf(req,db);if(s)await db.prepare(`DELETE FROM sessions WHERE kind=? AND ref=?`).bind(s.kind,s.ref).run();
  return redirect("/",{"set-cookie":"bw_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"});}
 if(req.method==="POST"&&path==="/dashboard/save"){const pub=await publisherOf(req,db);if(!pub)return redirect("/login");
  const f=await req.formData();const cut=Math.max(0,Math.min(90,parseInt(f.get("cut"))||0));const pb=cap(f.get("postback_url"),500).trim();
  if(pb&&!/^https:\/\//i.test(pb))return dashboard(req,env,"Postback URL must start with https://",true);
  await db.prepare(`UPDATE publishers SET cut=?,postback_url=? WHERE id=?`).bind(cut,pb,pub.id).run();
  return dashboard(req,env,"Settings saved. Wall prices now use your new cut.");}

 if(req.method==="POST"&&path==="/admin/setup"){
  if(await getS(db,"admin_password_hash"))return adminPage(req,env,"Password is already set. Log in instead.",true);
  const f=await req.formData();const pw=String(f.get("password")||""),pw2=String(f.get("password2")||"");
  if(pw.length<8)return adminPage(req,env,"Password must be at least 8 characters.",true);
  if(pw!==pw2)return adminPage(req,env,"Passwords do not match.",true);
  const salt=randToken(16);await setS(db,"admin_password_salt",salt);await setS(db,"admin_password_hash",await pbkdf2(pw,salt));
  return redirect("/admin",{"set-cookie":await makeSession(db,"admin","owner")});}
 if(req.method==="POST"&&path==="/admin/login"){
  if(!(await rateLimit(db,`alogin:${ip}`,10)))return adminPage(req,env,"Too many attempts. Try again in a minute.",true);
  const f=await req.formData();const pw=String(f.get("password")||"");
  const salt=await getS(db,"admin_password_salt"),hash=await getS(db,"admin_password_hash");
  if(!salt||!hash||!tse(await pbkdf2(pw,salt),hash))return adminPage(req,env,"Wrong password.",true);
  return redirect("/admin",{"set-cookie":await makeSession(db,"admin","owner")});}
 if(req.method==="POST"&&path.startsWith("/admin/")){
  if(!(await isAdmin(req,db)))return adminPage(req,env,"Please log in first.",true);
  if(path==="/admin/logout"){await db.prepare(`DELETE FROM sessions WHERE kind='admin'`).run();return redirect("/admin",{"set-cookie":"bw_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"});}
  if(path==="/admin/regen-secret"){await setS(db,"postback_secret",randToken(24));return adminPage(req,env,"New postback secret created. Update the link in AdBlue.");}
  if(path==="/admin/publisher"){const f=await req.formData();const id=Number(f.get("id")),action=String(f.get("action")||"");
   if(id&&(action==="approve"||action==="reject"))await db.prepare(`UPDATE publishers SET status=? WHERE id=?`).bind(action==="approve"?"approved":"rejected",id).run();
   return adminPage(req,env,action==="approve"?"Publisher approved. Their wall link is now live.":"Publisher rejected.");}
  if(path==="/admin/test-postback"){const secret=await getS(db,"postback_secret");if(!secret)return adminPage(req,env,"Reload admin first to create the secret.",true);
   const leadId="test-"+Date.now();const u=new URL(req.url);u.pathname="/postback";
   u.search=new URLSearchParams({secret,lead_id:leadId,offer_name:"TEST Offer",payout:"0.40",country_code:"US",s1:"demo.testuser",status:"1"}).toString();
   const r1=await postback(new Request(u.toString(),{headers:req.headers}),env);const d1=await r1.json().catch(()=>({}));
   const r2=await postback(new Request(u.toString(),{headers:req.headers}),env);const d2=await r2.json().catch(()=>({}));
   return adminPage(req,env,r1.ok&&d1.ok&&d2.duplicate?`Test postback OK ✅ $0.40 lead = ${d1.member_coins} user coins + ${d1.publisher_coins} publisher coins, duplicate correctly ignored. Telegram: ${d1.telegram}.`:`Test problem: ${JSON.stringify(d1)} / ${JSON.stringify(d2)}`,!(r1.ok&&d1.ok&&d2.duplicate));}
  // save / test-feed / test-telegram share the settings form
  const f=await req.formData();const userId=cap(f.get("adblue_user_id"),20).trim();
  if(userId&&!/^\d{1,20}$/.test(userId))return adminPage(req,env,"AdBlue User ID must be numbers only.",true);
  if(f.has("adblue_user_id"))await setS(db,"adblue_user_id",userId);
  const apiKey=cap(f.get("api_key"),500).trim();if(apiKey)await setS(db,"api_key",apiKey);
  const botToken=cap(f.get("bot_token"),200).trim();if(botToken)await setS(db,"bot_token",botToken);
  const chatId=cap(f.get("chat_id"),64).trim();
  if(chatId&&!/^(-?\d+|@[A-Za-z0-9_]{4,})$/.test(chatId))return adminPage(req,env,"Chat ID format is not valid.",true);
  if(f.has("chat_id"))await setS(db,"chat_id",chatId);
  await db.prepare(`DELETE FROM offer_cache`).run();
  if(path==="/admin/test-feed"){const country=cap(req.cf?.country||"US",2).toUpperCase();
   const result=await fetchOffers(db,{country,device:deviceOf(req),ip,ua:req.headers.get("user-agent")||"",s1:"demo.test"});
   if(!result.configured)return adminPage(req,env,`Feed is not connected yet — missing: ${result.missing.join(" and ")}.`,true);
   return adminPage(req,env,result.offers.length?`Feed works ✅ ${result.offers.length} offer(s) for ${country}. First: ${result.offers.slice(0,3).map(o=>o.name).join(" | ")}`:"Feed returned 0 offers for your country/device right now. Check User ID and Offers key.",!result.offers.length);}
  if(path==="/admin/test-telegram"){const bt=await getS(db,"bot_token"),ci=await getS(db,"chat_id");
   if(!bt||!ci)return adminPage(req,env,"Save bot token and chat ID first, then test.",true);
   try{await sendTelegram(bt,ci,"✅ <b>BulletWall test</b>\nAll good — lead notifications will arrive here.");return adminPage(req,env,"Telegram test sent ✅ Check your Telegram.");}
   catch(e){return adminPage(req,env,"Telegram test failed. Check bot token, chat ID, and bot admin rights.",true);}}
  return adminPage(req,env,"Settings saved.");}
 return html(layout("Not found",`${header()}<div class="empty">Page not found. <a href="/" style="color:#38bdf8">Go home</a></div>${footer}`),404);
}};
