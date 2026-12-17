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

// ---- UI (CPALead-standard clean dashboard design, BulletWall brand) ----
const CSS=`*{box-sizing:border-box;margin:0;padding:0}html,body{overflow-x:hidden;max-width:100%}
body{font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f6fb;color:#16233b;min-height:100vh;-webkit-font-smoothing:antialiased}
a{color:#1d6fe0;text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1180px;margin:0 auto;padding:0 20px}
.topbar{position:sticky;top:0;z-index:50;background:rgba(255,255,255,.94);backdrop-filter:blur(8px);border-bottom:1px solid #e2e9f4}
.topbar .wrap{display:flex;align-items:center;gap:26px;height:64px}
.logo{display:flex;align-items:center;gap:10px;font-size:21px;font-weight:900;color:#0b1f3a;letter-spacing:-.3px}.logo:hover{text-decoration:none}
.logo .mark{width:38px;height:38px;border-radius:10px;background:linear-gradient(145deg,#22c55e,#0e7a3d);display:flex;align-items:center;justify-content:center;box-shadow:0 6px 16px rgba(34,197,94,.35)}
.logo span{color:#16a34a}
nav.main{display:flex;gap:4px;margin-left:8px}nav.main a{color:#3d5170;font-weight:600;font-size:14.5px;padding:9px 13px;border-radius:9px}nav.main a:hover{background:#eef3fb;color:#0b1f3a;text-decoration:none}
.top-actions{margin-left:auto;display:flex;gap:10px;align-items:center}
.btn{white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:8px;background:#16a34a;color:#fff;border:1px solid #16a34a;border-radius:10px;padding:11px 20px;font-weight:700;font-size:15px;cursor:pointer;box-shadow:0 4px 14px rgba(22,163,74,.28)}
.btn:hover{background:#128a3e;text-decoration:none}.btn.ghost{background:#fff;color:#16233b;border-color:#cfdaea;box-shadow:none}.btn.ghost:hover{background:#eef3fb}
.btn.blue{background:#1d6fe0;border-color:#1d6fe0;box-shadow:0 4px 14px rgba(29,111,224,.28)}.btn.blue:hover{background:#185ec2}
.btn.small{padding:8px 14px;font-size:13.5px;border-radius:8px}.btn.full{width:100%;margin-top:18px;padding:13px}
.btn.danger{background:#fff;color:#c22727;border-color:#f0c4c4;box-shadow:none}.btn.danger:hover{background:#fdf0f0}
.hero{background:linear-gradient(180deg,#0b1f3a 0%,#0e2c52 78%,#10355f 100%);color:#fff;padding:64px 0 70px;position:relative;overflow:hidden}
.hero:before{content:"";position:absolute;inset:0;background:radial-gradient(700px 340px at 85% -60px,rgba(34,197,94,.32),transparent 65%),radial-gradient(600px 300px at 5% 110%,rgba(29,111,224,.30),transparent 65%)}
.hero .wrap{position:relative;display:grid;grid-template-columns:1.05fr .95fr;gap:48px;align-items:center}
.eyebrow{display:inline-flex;align-items:center;gap:8px;background:rgba(34,197,94,.16);border:1px solid rgba(74,222,128,.45);color:#86efac;border-radius:999px;padding:6px 14px;font-size:12.5px;font-weight:800;letter-spacing:.6px;text-transform:uppercase}
h1{font-size:clamp(32px,4.6vw,50px);font-weight:900;line-height:1.12;letter-spacing:-.8px;margin:18px 0 14px}h1 .g{color:#4ade80}
.lead{color:#b9cde8;font-size:17px;line-height:1.65;max-width:540px}
.hero-cta{display:flex;gap:12px;margin-top:28px;flex-wrap:wrap}.hero-cta .btn{padding:14px 26px;font-size:16px}
.hero-cta .btn.ghost{background:rgba(255,255,255,.08);color:#fff;border-color:rgba(255,255,255,.35)}
.hero-points{display:flex;gap:22px;margin-top:30px;flex-wrap:wrap;color:#d7e5f7;font-size:14px;font-weight:600}
.hero-points li{list-style:none;display:flex;gap:8px;align-items:center}.tick{width:19px;height:19px;border-radius:50%;background:#16a34a;display:inline-flex;align-items:center;justify-content:center;flex:0 0 19px}
.mock{background:#fff;color:#16233b;border-radius:16px;box-shadow:0 30px 70px rgba(0,0,0,.45);padding:20px;border:1px solid #dbe5f2}
.mock-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.mock-head b{font-size:15px}.mock-head span{font-size:11px;font-weight:800;color:#128a3e;background:#e7f7ec;border-radius:99px;padding:4px 10px}
.mock-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.mock-stat{background:#f3f6fb;border:1px solid #e2e9f4;border-radius:11px;padding:12px 10px;text-align:center}
.mock-stat small{display:block;color:#6b7f9e;font-size:10.5px;font-weight:800;letter-spacing:.5px;text-transform:uppercase}
.mock-stat b{font-size:19px;color:#0b1f3a}.mock-stat b.g{color:#16a34a}
.mock-row{display:flex;align-items:center;gap:12px;padding:12px 4px;border-bottom:1px solid #edf1f8;font-size:13.5px}
.mock-row:last-child{border-bottom:none}.mock-ic{width:36px;height:36px;border-radius:9px;background:#eaf2fd;color:#1d6fe0;display:flex;align-items:center;justify-content:center;font-weight:900;flex:0 0 36px}
.mock-row .amt{margin-left:auto;font-weight:800;color:#16a34a}
.section{padding:64px 0}.section.alt{background:#fff;border-top:1px solid #e2e9f4;border-bottom:1px solid #e2e9f4}
.sec-head{text-align:center;max-width:640px;margin:0 auto 40px}.sec-head h2{font-size:clamp(25px,3.4vw,34px);font-weight:900;letter-spacing:-.5px;color:#0b1f3a}
.sec-head p{color:#5a6f8f;margin-top:10px;line-height:1.65;font-size:15.5px}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
.step{background:#fff;border:1px solid #e2e9f4;border-radius:16px;padding:28px;position:relative}
.step .num{width:42px;height:42px;border-radius:12px;background:#0b1f3a;color:#4ade80;font-weight:900;font-size:18px;display:flex;align-items:center;justify-content:center;margin-bottom:16px}
.step h3,.feat h3{font-size:17px;color:#0b1f3a;margin-bottom:8px}.step p,.feat p{color:#5a6f8f;font-size:14.5px;line-height:1.65}
.feats{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
.feat{background:#f8fafd;border:1px solid #e2e9f4;border-radius:16px;padding:26px}
.feat .ic{width:46px;height:46px;border-radius:12px;background:#e7f7ec;color:#128a3e;display:flex;align-items:center;justify-content:center;margin-bottom:15px}
.calc{background:#0b1f3a;color:#fff;border-radius:20px;padding:36px;display:grid;grid-template-columns:1fr 1fr;gap:36px;align-items:center}
.calc h2{font-size:27px;font-weight:900;letter-spacing:-.4px}.calc p{color:#b9cde8;line-height:1.65;margin-top:10px;font-size:15px}
.calc-box{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.16);border-radius:16px;padding:24px}
.calc-box label{color:#d7e5f7}.calc-out{display:flex;justify-content:space-between;gap:12px;margin-top:18px}
.calc-out div{flex:1;background:rgba(255,255,255,.07);border-radius:12px;padding:14px;text-align:center}
.calc-out small{display:block;color:#9db6d8;font-size:11px;font-weight:800;letter-spacing:.5px;text-transform:uppercase}
.calc-out b{font-size:24px;color:#4ade80}.calc-out b.w{color:#fff}
input[type=range]{width:100%;accent-color:#22c55e;height:32px}
.faq{max-width:760px;margin:0 auto}details{background:#fff;border:1px solid #e2e9f4;border-radius:13px;padding:18px 22px;margin-bottom:12px}
summary{font-weight:800;color:#0b1f3a;cursor:pointer;font-size:15.5px}details p{color:#5a6f8f;line-height:1.65;margin-top:10px;font-size:14.5px}
.cta{background:linear-gradient(120deg,#128a3e,#16a34a);color:#fff;border-radius:20px;padding:44px;text-align:center}
.cta h2{font-size:30px;font-weight:900}.cta p{color:#d9f5e3;margin:12px auto 24px;max-width:520px;line-height:1.65}
.cta .btn{background:#fff;color:#0e7a3d;border-color:#fff;padding:14px 30px;font-size:16px}
footer.site{background:#081831;color:#8fa8c8;padding:52px 0 34px;font-size:14px}
.foot-grid{display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:34px}
footer.site h4{color:#fff;font-size:14px;margin-bottom:14px}footer.site li{list-style:none;margin-bottom:9px}
footer.site a{color:#8fa8c8}footer.site a:hover{color:#fff}
.foot-base{border-top:1px solid #16305a;margin-top:36px;padding-top:20px;font-size:12.5px;line-height:1.7}
/* app layout (dashboard / admin) */
.app{display:grid;grid-template-columns:232px 1fr;min-height:calc(100vh - 64px)}
.side{background:#0b1f3a;color:#c4d6ef;padding:24px 14px;position:sticky;top:64px;height:calc(100vh - 64px);display:flex;flex-direction:column}
.side .who{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:13px;padding:14px;margin-bottom:20px}
.side .who b{color:#fff;display:block;font-size:15px;overflow-wrap:anywhere}.side .who small{color:#8fa8c8;font-size:12px}
.side nav{display:flex;flex-direction:column;gap:3px}
.side nav a{display:flex;align-items:center;gap:11px;color:#c4d6ef;font-weight:600;font-size:14.5px;padding:11px 13px;border-radius:10px}
.side nav a:hover{background:rgba(255,255,255,.08);color:#fff;text-decoration:none}
.side nav a.on{background:#16a34a;color:#fff}
.side .sp{flex:1}.side form button{width:100%}
.main{padding:30px 34px 60px;min-width:0}
.main h1{font-size:26px;margin:0 0 6px;color:#0b1f3a}.crumb{color:#6b7f9e;font-size:13.5px;margin-bottom:24px}
.statgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:22px}
.statcard{background:#fff;border:1px solid #e2e9f4;border-radius:15px;padding:20px}
.statcard small{display:block;color:#6b7f9e;font-size:11.5px;font-weight:800;letter-spacing:.6px;text-transform:uppercase;margin-bottom:8px}
.statcard b{font-size:27px;color:#0b1f3a;letter-spacing:-.5px}.statcard b.g{color:#16a34a}
.statcard .sub2{color:#6b7f9e;font-size:13px;margin-top:5px}
.card{background:#fff;border:1px solid #e2e9f4;border-radius:16px;padding:26px;margin-bottom:22px}
.card>h2{font-size:18px;color:#0b1f3a;margin-bottom:6px}.card>.desc{color:#5a6f8f;font-size:14px;line-height:1.6;margin-bottom:8px}
label{display:block;font-size:13.5px;font-weight:700;color:#24365a;margin:18px 0 7px}
input,select,textarea{width:100%;background:#fff;border:1.5px solid #cfdaea;border-radius:10px;color:#16233b;padding:12px 14px;font-size:15px;outline:none;font-family:inherit}
input:focus,select:focus{border-color:#1d6fe0;box-shadow:0 0 0 3px rgba(29,111,224,.14)}
.hint{font-size:12.5px;color:#7a8fb0;margin-top:6px;line-height:1.6}
.saved{color:#128a3e;font-weight:800;font-size:12.5px}.notset{color:#b45309;font-weight:800;font-size:12.5px}
.msg{background:#e7f7ec;border:1px solid #a9dfba;color:#0e5c2c;border-radius:11px;padding:14px 16px;font-size:14px;margin:16px 0;word-break:break-all;line-height:1.6}
.msg.err{background:#fdf0f0;border-color:#f0c4c4;color:#8f1d1d}
.copyrow{display:flex;gap:10px}.copyrow input{font-family:ui-monospace,Menlo,monospace;font-size:13px;background:#f3f6fb}
table{width:100%;border-collapse:collapse;font-size:13.5px;margin-top:12px}
th{text-align:left;color:#6b7f9e;font-size:11.5px;font-weight:800;letter-spacing:.5px;text-transform:uppercase;padding:10px 8px;border-bottom:2px solid #e2e9f4}
td{padding:12px 8px;border-bottom:1px solid #edf1f8;vertical-align:top;overflow-wrap:anywhere}
tr:hover td{background:#f8fafd}
.badge{display:inline-block;padding:4px 11px;border-radius:99px;font-size:11.5px;font-weight:800;letter-spacing:.3px}
.badge.ok{background:#e7f7ec;color:#128a3e}.badge.wait{background:#fef4e0;color:#b45309}.badge.no{background:#fdf0f0;color:#c22727}.badge.blue{background:#eaf2fd;color:#1d6fe0}
.tblwrap{overflow-x:auto}
.empty{border:1.5px dashed #cfdaea;border-radius:16px;padding:40px 24px;text-align:center;color:#5a6f8f;line-height:1.7;background:#fff}
.empty b{color:#0b1f3a;font-size:16px}
/* auth */
.auth{min-height:calc(100vh - 64px);display:grid;grid-template-columns:1fr 1fr}
.auth-side{background:linear-gradient(160deg,#0b1f3a,#10355f);color:#fff;padding:56px;display:flex;flex-direction:column;justify-content:center}
.auth-side h2{font-size:32px;font-weight:900;line-height:1.2;letter-spacing:-.5px}.auth-side h2 span{color:#4ade80}
.auth-side ul{margin-top:28px}.auth-side li{list-style:none;display:flex;gap:11px;align-items:flex-start;margin-bottom:16px;color:#d7e5f7;line-height:1.55;font-size:15px}
.auth-main{display:flex;align-items:center;justify-content:center;padding:40px 24px}
.auth-box{width:100%;max-width:440px}.auth-box h1{font-size:27px;color:#0b1f3a;margin:0 0 8px}
.auth-box .sub3{color:#5a6f8f;font-size:14.5px;line-height:1.6}
/* wall */
.wall-head{background:linear-gradient(120deg,#0b1f3a,#10355f);color:#fff;padding:34px 0 30px}
.wall-head h1{font-size:clamp(24px,4vw,34px);margin:10px 0 8px}.wall-head p{color:#b9cde8;line-height:1.6;max-width:600px}
.wall-tools{display:flex;gap:12px;margin:22px 0 6px;flex-wrap:wrap;align-items:center}
.search{flex:1;min-width:200px;position:relative}.search input{padding-left:42px;border-radius:12px}
.search svg{position:absolute;left:14px;top:50%;transform:translateY(-50%);color:#7a8fb0}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{border:1.5px solid #cfdaea;background:#fff;color:#3d5170;font-weight:700;font-size:13.5px;padding:9px 16px;border-radius:99px;cursor:pointer}
.chip.on{background:#0b1f3a;color:#fff;border-color:#0b1f3a}
.offer{display:flex;gap:18px;align-items:center;background:#fff;border:1px solid #e2e9f4;border-radius:16px;padding:18px 20px;margin-top:14px;transition:box-shadow .15s,border-color .15s}
.offer:hover{border-color:#a9dfba;box-shadow:0 10px 28px rgba(11,31,58,.09)}
.offer img,.offer .oicon{width:72px;height:72px;flex:0 0 72px;border-radius:15px;object-fit:cover;background:#eaf2fd;color:#1d6fe0;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900}
.offer .name{font-size:17px;font-weight:800;color:#0b1f3a;line-height:1.35;overflow-wrap:anywhere}
.offer .desc{color:#5a6f8f;font-size:14px;line-height:1.55;margin-top:4px}
.offer .meta{display:flex;gap:8px;margin-top:9px;flex-wrap:wrap;align-items:center}
.coins{display:inline-flex;align-items:center;gap:6px;background:#e7f7ec;color:#0e7a3d;font-weight:900;font-size:14.5px;border-radius:99px;padding:5px 13px}
.avail{color:#128a3e;font-size:13px;font-weight:700;display:inline-flex;align-items:center;gap:7px}
.avail i{width:8px;height:8px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.22)}
.offer .side2{margin-left:auto;flex:0 0 auto;text-align:center}
@media(max-width:960px){.hero .wrap{grid-template-columns:1fr}.steps,.feats{grid-template-columns:1fr 1fr}.calc{grid-template-columns:1fr}.foot-grid{grid-template-columns:1fr 1fr}.auth{grid-template-columns:1fr}.auth-side{display:none}.statgrid{grid-template-columns:1fr 1fr}}
@media(max-width:760px){nav.main{display:none}.app{grid-template-columns:1fr}.side{position:static;height:auto;padding:16px}.side nav{flex-direction:row;flex-wrap:wrap}.side nav a{padding:9px 12px;font-size:13.5px}.side .who{margin-bottom:12px}.main{padding:22px 16px 50px}.steps,.feats{grid-template-columns:1fr}.section{padding:44px 0}.hero{padding:44px 0 50px}.mock-stats{grid-template-columns:1fr 1fr}}
@media(max-width:560px){.offer{flex-wrap:wrap}.offer img,.offer .oicon{width:58px;height:58px;flex-basis:58px}.offer .side2{margin-left:0;width:100%}.offer .side2 .btn{width:100%}.statgrid{grid-template-columns:1fr 1fr}.top-actions .btn.ghost{display:none}.topbar .wrap{gap:12px}.top-actions .btn{padding:9px 13px;font-size:13.5px}.card{padding:20px 17px}.calc{padding:26px 20px}.cta{padding:34px 22px}}`;
const svg=(p,s=20)=>`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
const I={
 link:svg('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',22),
 cut:svg('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/>',22),
 zap:svg('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',22),
 chart:svg('<path d="M3 3v18h18"/><path d="M7 15v3M12 10v8M17 6v12"/>',22),
 shield:svg('<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',22),
 globe:svg('<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',22),
 grid:svg('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',19),
 wall:svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9.3h18M3 14.7h18M9 4v5.3M15 9.3v5.4M9 14.7V20"/>',19),
 send:svg('<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',19),
 users:svg('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',19),
 plug:svg('<path d="M9 2v6M15 2v6M5 8h14v3a7 7 0 0 1-14 0z"/><path d="M12 18v4"/>',19),
 coin:svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v10M15 9.5c-.6-1-1.7-1.5-3-1.5-1.7 0-3 .9-3 2.2 0 2.9 6 1.7 6 4.1 0 1.3-1.3 2.2-3 2.2-1.3 0-2.4-.5-3-1.5"/>',16),
 check:`<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round"><path d="M20 6 9 17l-5-5"/></svg>`,
 search:svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',18),
};
const layout=(title,body)=>`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="description" content="BulletWall — the offerwall for publishers. Add one wall link, set your cut, earn on every completion."><style>${CSS}</style></head><body>${body}<script>document.querySelectorAll('[data-copy]').forEach(b=>b.addEventListener('click',()=>{const i=document.getElementById(b.dataset.copy);if(!i)return;i.select();navigator.clipboard&&navigator.clipboard.writeText(i.value);b.textContent='Copied ✓';setTimeout(()=>b.textContent='Copy',1600)}));</script></body></html>`;
const logo=`<a class="logo" href="/"><span class="mark"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9.3h18M3 14.7h18M9 4v5.3M15 9.3v5.4M9 14.7V20"/></svg></span>Bullet<span>Wall</span></a>`;
const topbar=(actions=`<a class="btn ghost small" href="/login">Publisher Login</a><a class="btn small" href="/apply">Become a Publisher</a>`)=>`<div class="topbar"><div class="wrap">${logo}<nav class="main"><a href="/">Home</a><a href="/#how">How it works</a><a href="/#features">Features</a><a href="/wall?pub=demo&subid=demo">Wall Preview</a></nav><div class="top-actions">${actions}</div></div></div>`;
const footer=`<footer class="site"><div class="wrap"><div class="foot-grid">
 <div>${logo}<p style="margin-top:14px;line-height:1.7;max-width:300px">The offerwall for publishers. One wall link, your own cut, instant postbacks on every confirmed completion.</p></div>
 <div><h4>Publishers</h4><ul><li><a href="/apply">Become a Publisher</a></li><li><a href="/login">Publisher Login</a></li><li><a href="/dashboard">Dashboard</a></li></ul></div>
 <div><h4>Product</h4><ul><li><a href="/wall?pub=demo&subid=demo">Wall Preview</a></li><li><a href="/#how">How it works</a></li><li><a href="/#features">Features</a></li></ul></div>
 <div><h4>Support</h4><ul><li><a href="/#faq">FAQ</a></li><li><a href="/admin">Admin</a></li></ul></div></div>
 <div class="foot-base">Rewards are credited only after the advertiser confirms a valid completion. Duplicate or fraudulent completions are not rewarded. Publishers must not complete their own offers or use incentivized traffic outside their own wall.<br>© ${new Date().getFullYear()} BulletWall. All rights reserved.</div></div></footer>`;
const money=n=>"$"+Number(n||0).toFixed(2);
const dayStart=off=>{const d=new Date();d.setUTCHours(0,0,0,0);return d.getTime()-off*864e5;};

async function landing(env){const db=env.DB;
 const pubs=await db.prepare(`SELECT COUNT(*) c FROM publishers WHERE status='approved'`).first();
 const leads=await db.prepare(`SELECT COUNT(*) c FROM leads`).first();
 const feat=(ic,t,p)=>`<div class="feat"><div class="ic">${ic}</div><h3>${t}</h3><p>${p}</p></div>`;
 return html(layout("BulletWall — Offerwall for Publishers",`${topbar()}
 <section class="hero"><div class="wrap"><div>
  <span class="eyebrow">Offerwall for Publishers</span>
  <h1>Add one wall.<br>Earn on every <span class="g">completion</span>.</h1>
  <p class="lead">Put the BulletWall link on your site or app. Your users complete offers, you set your own cut, and every confirmed lead fires a postback to your server — automatically.</p>
  <div class="hero-cta"><a class="btn" href="/apply">Become a Publisher →</a><a class="btn ghost" href="/wall?pub=demo&subid=demo">Preview the Wall</a></div>
  <ul class="hero-points"><li><span class="tick">${I.check}</span>No SDK needed</li><li><span class="tick">${I.check}</span>You set the cut</li><li><span class="tick">${I.check}</span>Instant postbacks</li></ul>
 </div><div class="mock"><div class="mock-head"><b>Publisher Dashboard</b><span>PREVIEW</span></div>
  <div class="mock-stats"><div class="mock-stat"><small>Today</small><b class="g">—</b></div><div class="mock-stat"><small>Yesterday</small><b>—</b></div><div class="mock-stat"><small>This Month</small><b>—</b></div><div class="mock-stat"><small>All Time</small><b>—</b></div></div>
  <div style="margin-top:10px">
   <div class="mock-row"><span class="mock-ic">S</span><div><b>Survey offer</b><br><small style="color:#6b7f9e">Your cut credited instantly</small></div><span class="amt">+coins</span></div>
   <div class="mock-row"><span class="mock-ic">G</span><div><b>Game install</b><br><small style="color:#6b7f9e">Postback sent to your server</small></div><span class="amt">+coins</span></div>
   <div class="mock-row"><span class="mock-ic">C</span><div><b>CPA signup</b><br><small style="color:#6b7f9e">Duplicate leads ignored</small></div><span class="amt">+coins</span></div>
  </div></div></div></section>
 <section class="section" id="how"><div class="wrap">
  <div class="sec-head"><h2>Live in three steps</h2><p>The same way big offerwall networks work — apply, place your link, get paid on every confirmed completion.</p></div>
  <div class="steps">
   <div class="step"><div class="num">1</div><h3>Apply as a publisher</h3><p>Create your account and tell us about your site or app. After approval your wall link activates in your dashboard.</p></div>
   <div class="step"><div class="num">2</div><h3>Place your wall link</h3><p>Add one link anywhere — a button, a menu item, an iframe. Pass your user ID as <b>subid</b> and prices show after your cut.</p></div>
   <div class="step"><div class="num">3</div><h3>Earn on completions</h3><p>Every confirmed lead credits your cut to your balance and fires a postback so you can reward your user instantly.</p></div>
  </div>
  <div class="statgrid" style="margin-top:26px">
   <div class="statcard"><small>Approved Publishers</small><b>${pubs?pubs.c:0}</b><div class="sub2">Real count, updated live</div></div>
   <div class="statcard"><small>Leads Credited</small><b>${leads?leads.c:0}</b><div class="sub2">Confirmed completions only</div></div>
   <div class="statcard"><small>Exchange Rate</small><b class="g">500</b><div class="sub2">Coins per $1 payout</div></div>
   <div class="statcard"><small>Postback</small><b>Instant</b><div class="sub2">Fired on every lead</div></div>
  </div></div></section>
 <section class="section alt" id="features"><div class="wrap">
  <div class="sec-head"><h2>Everything a publisher needs</h2><p>Dashboard, tools, statistics and postback control — maintained like the big networks, in one clean panel.</p></div>
  <div class="feats">
   ${feat(I.link,"One wall link","Your personal link carries your publisher code. Pass any user ID as subid — no SDK, no heavy integration.")}
   ${feat(I.cut,"You set the cut","Choose your margin percentage. Wall prices update automatically and your cut lands in your balance on every lead.")}
   ${feat(I.zap,"Instant postback","Confirmed completions call your URL with subid, coins and lead ID, so your users are rewarded in seconds.")}
   ${feat(I.chart,"Real statistics","Today, yesterday, month and all-time earnings, plus a full lead history with offer, country and coins.")}
   ${feat(I.globe,"Country & device offers","Offers are matched to each visitor's country and device automatically, so users only see what they can complete.")}
   ${feat(I.shield,"Fraud-safe crediting","Duplicate leads are ignored and rewards credit only after advertiser confirmation.")}
  </div></div></section>
 <section class="section"><div class="wrap"><div class="calc"><div>
  <h2>See what your cut earns</h2><p>Drag the slider. Example uses a $0.40 offer payout = 200 coins at the 500 coins per $1 rate. The rest goes to your user — that is what keeps them completing offers.</p></div>
  <div class="calc-box"><label>Your cut: <b id="cutVal" style="color:#4ade80">20%</b></label>
  <input type="range" id="cutRange" min="0" max="90" value="20">
  <div class="calc-out"><div><small>You earn</small><b id="youEarn">40</b><small>coins / lead</small></div><div><small>User sees</small><b class="w" id="userSees">160</b><small>coins</small></div></div></div></div>
  <script>const r=document.getElementById('cutRange');const upd=()=>{const c=+r.value;document.getElementById('cutVal').textContent=c+'%';document.getElementById('youEarn').textContent=Math.floor(200*c/100);document.getElementById('userSees').textContent=200-Math.floor(200*c/100)};r.addEventListener('input',upd);upd();</script>
 </div></section>
 <section class="section alt" id="faq"><div class="wrap">
  <div class="sec-head"><h2>Frequently asked questions</h2></div><div class="faq">
  <details><summary>How do I get my wall link?</summary><p>Apply on this site. Once approved, your dashboard shows your personal wall link with your publisher code. Replace {subid} with your own user ID for each visitor.</p></details>
  <details><summary>How does the cut work?</summary><p>Offer payout converts at 500 coins per $1. If you set a 20% cut on a $0.40 offer (200 coins), you earn 40 coins and your user sees 160 coins on the wall.</p></details>
  <details><summary>When is a lead credited?</summary><p>Only after the advertiser confirms a valid completion. At that moment your balance is credited and your postback URL is called. Duplicate lead IDs are ignored.</p></details>
  <details><summary>What postback placeholders can I use?</summary><p>{subid}, {coins}, {payout}, {lead_id}, {offer_name} and {country} — set your URL in the dashboard postback section.</p></details>
  </div></div></section>
 <section class="section"><div class="wrap"><div class="cta"><h2>Start earning with BulletWall</h2><p>Apply once, place one link, and earn your cut on every confirmed completion.</p><a class="btn" href="/apply">Become a Publisher →</a></div></div></section>
 ${footer}`));}

const authSide=`<div class="auth-side"><h2>One wall link.<br>Your cut, <span>your earnings</span>.</h2><ul>
 <li><span class="tick">${I.check}</span>Dashboard with today / month / all-time statistics</li>
 <li><span class="tick">${I.check}</span>Set your own margin percentage any time</li>
 <li><span class="tick">${I.check}</span>Instant postback to your server on every lead</li>
 <li><span class="tick">${I.check}</span>Offers matched by country and device</li></ul></div>`;
const applyPage=(msg="",err=false)=>html(layout("BulletWall — Become a Publisher",`${topbar(`<a class="btn ghost small" href="/login">Publisher Login</a>`)}
 <div class="auth">${authSide}<div class="auth-main"><div class="auth-box"><h1>Become a Publisher</h1>
 <p class="sub3">Apply once. After approval you get your wall link, cut settings and postback setup in your dashboard.</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <form method="post" action="/apply">
 <label>Your name</label><input name="name" required minlength="2" maxlength="80" autocomplete="name" placeholder="Full name">
 <label>Email</label><input name="email" type="email" required maxlength="120" autocomplete="email" placeholder="you@example.com">
 <label>Your site / app URL</label><input name="site" type="url" maxlength="200" placeholder="https://yoursite.com">
 <label>Password (at least 8 characters)</label><input name="password" type="password" required minlength="8" autocomplete="new-password">
 <label>Your cut (%)</label><input name="cut" type="number" min="0" max="90" step="1" value="20">
 <div class="hint">Example: offer payout $0.40 = 200 coins. Cut 20% → you earn 40 coins, your user sees 160 coins.</div>
 <button class="btn full" type="submit">Apply Now →</button></form>
 <p style="margin-top:18px;text-align:center;color:#5a6f8f;font-size:14px">Already a publisher? <a href="/login" style="font-weight:700">Log in</a></p>
 </div></div></div>`),err?400:200);

const loginPage=(msg="",err=false)=>html(layout("BulletWall — Publisher Login",`${topbar(`<a class="btn small" href="/apply">Become a Publisher</a>`)}
 <div class="auth">${authSide}<div class="auth-main"><div class="auth-box"><h1>Publisher Login</h1>
 <p class="sub3">Log in to your BulletWall dashboard — statistics, wall link, cut and postback settings.</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <form method="post" action="/login"><label>Email</label><input name="email" type="email" required autocomplete="email" placeholder="you@example.com">
 <label>Password</label><input name="password" type="password" required autocomplete="current-password">
 <button class="btn full" type="submit">Log in</button></form>
 <p style="margin-top:18px;text-align:center;color:#5a6f8f;font-size:14px">New here? <a href="/apply" style="font-weight:700">Become a Publisher</a></p>
 </div></div></div>`),err?400:200);

const sideNav=(who,sub,items,logoutAction)=>`<aside class="side"><div class="who"><b>${who}</b><small>${sub}</small></div>
 <nav>${items.map(([href,ic,label],i)=>`<a href="${href}" class="${i===0?"on":""}">${ic}${label}</a>`).join("")}</nav>
 <div class="sp"></div><form method="post" action="${logoutAction}"><button class="btn ghost small" type="submit">Log out</button></form></aside>`;

async function dashboard(req,env,msg="",err=false){const db=env.DB;const pub=await publisherOf(req,db);if(!pub)return redirect("/login");
 const origin=new URL(req.url).origin;const wallLink=`${origin}/wall?pub=${pub.code}&subid={subid}`;
 const agg=async(from,to)=>{const r=await db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(publisher_coins),0) coins,COALESCE(SUM(payout),0) pay FROM leads WHERE publisher_code=? AND created_at>=? AND created_at<?`).bind(pub.code,from,to).first();return r||{c:0,coins:0,pay:0};};
 const now=Date.now();
 const [today,yday,month,all]=await Promise.all([agg(dayStart(0),now+1),agg(dayStart(1),dayStart(0)),agg(dayStart(30),now+1),agg(0,now+1)]);
 const leads=await db.prepare(`SELECT offer_name,subid,payout,member_coins,publisher_coins,country,created_at FROM leads WHERE publisher_code=? ORDER BY created_at DESC LIMIT 20`).bind(pub.code).all();
 const rows=(leads.results||[]).map(r=>`<tr><td><b>${esc(r.offer_name||"-")}</b></td><td>${esc(r.subid||"-")}</td><td>${money(r.payout)}</td><td>${r.member_coins}</td><td><b style="color:#128a3e">+${r.publisher_coins}</b></td><td>${esc(r.country||"-")}</td><td>${new Date(r.created_at).toISOString().slice(0,10)}</td></tr>`).join("");
 const badge=pub.status==="approved"?`<span class="badge ok">APPROVED</span>`:pub.status==="rejected"?`<span class="badge no">REJECTED</span>`:`<span class="badge wait">PENDING APPROVAL</span>`;
 const stat=(label,a)=>`<div class="statcard"><small>${label}</small><b class="g">${a.coins}</b><div class="sub2">coins · ${a.c} lead${a.c===1?"":"s"} · ${money(a.pay)} payout</div></div>`;
 return html(layout("BulletWall — Publisher Dashboard",`${topbar(`<a class="btn ghost small" href="/wall?pub=${esc(pub.code)}&subid=preview">Preview My Wall</a>`)}
 <div class="app">${sideNav(esc(pub.name),`Publisher code: ${esc(pub.code)}`,[["#overview",I.grid,"Dashboard"],["#wall",I.wall,"My Wall"],["#postback",I.send,"Postback"],["#statistics",I.chart,"Statistics"]],"/logout")}
 <main class="main" id="overview"><h1>Welcome, ${esc(pub.name)} ${badge}</h1>
 <p class="crumb">Publisher Dashboard · Balance <b style="color:#128a3e">${pub.balance_coins} coins</b> · Cut ${pub.cut}%</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 ${pub.status!=="approved"?`<div class="msg err">Your wall link activates after admin approval. You can set your cut and postback URL now, so you are ready the moment you are approved.</div>`:""}
 <div class="statgrid">${stat("Today",today)}${stat("Yesterday",yday)}${stat("Last 30 Days",month)}${stat("All Time",all)}</div>
 <div class="card" id="wall"><h2>My Wall</h2><p class="desc">Place this link on your site or app. Replace <b>{subid}</b> with your own user ID for each visitor — that is how you know who to reward.</p>
 <label>Your wall link</label><div class="copyrow"><input id="wallLink" readonly value="${esc(wallLink)}"><button class="btn blue" type="button" data-copy="wallLink">Copy</button></div>
 <form method="post" action="/dashboard/save">
 <label>Your cut (%)</label><input name="cut" type="number" min="0" max="90" step="1" value="${pub.cut}" style="max-width:220px">
 <div class="hint">Prices on your wall show after this cut. Your cut coins land in your balance on every confirmed lead.</div>
 <div id="postback"><label>Your postback URL</label>
 <input name="postback_url" type="url" maxlength="500" value="${esc(pub.postback_url||"")}" placeholder="https://yoursite.com/postback?subid={subid}&coins={coins}&lead_id={lead_id}">
 <div class="hint">We call this URL on every confirmed lead. Placeholders: <b>{subid}</b> <b>{coins}</b> <b>{payout}</b> <b>{lead_id}</b> <b>{offer_name}</b> <b>{country}</b>. Credit your user when it arrives, and ignore a lead_id you have already seen.</div></div>
 <p style="margin-top:20px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" type="submit">Save settings</button>
 <a class="btn ghost" href="/wall?pub=${esc(pub.code)}&subid=preview">Preview my wall</a></p></form></div>
 <div class="card" id="statistics"><h2>Statistics — Recent Leads</h2><p class="desc">Every confirmed completion on your wall, newest first.</p>
 ${rows?`<div class="tblwrap"><table><tr><th>Offer</th><th>Subid</th><th>Payout</th><th>User Coins</th><th>Your Coins</th><th>Country</th><th>Date</th></tr>${rows}</table></div>`:`<div class="empty"><b>No leads yet.</b><br>Share your wall link — confirmed completions will appear here with your cut.</div>`}
 </div></main></div>`));}

async function wallPage(req,env){const db=env.DB;const url=new URL(req.url);
 const code=cap(url.searchParams.get("pub"),40).replace(/[^A-Za-z0-9_-]/g,"");
 const subid=cap(url.searchParams.get("subid"),80).replace(/[^A-Za-z0-9._-]/g,"")||"guest";
 let pub=null,cut=20;
 if(code&&code!=="demo"){pub=await db.prepare(`SELECT * FROM publishers WHERE code=?`).bind(code).first();
  if(!pub||pub.status!=="approved")return html(layout("BulletWall",`${topbar()}<div class="wrap" style="padding:44px 20px"><div class="empty"><b>This wall is not active yet.</b><br>The publisher link may be wrong or still waiting for approval.</div></div>${footer}`),404);
  cut=pub.cut;}
 const country=cap(req.cf?.country||req.headers.get("cf-ipcountry")||"",2).toUpperCase();
 const s1=`${code||"demo"}.${subid}`;
 const{configured,offers}=await fetchOffers(db,{country,device:deviceOf(req),ip:req.headers.get("cf-connecting-ip")||"",ua:req.headers.get("user-agent")||"",s1});
 const cards=[];const cats=new Set();
 for(const o of offers){const clickId=(await sha256hex(o.link+"|"+s1)).slice(0,24);
  await db.prepare(`INSERT INTO clicks(id,link,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET link=excluded.link`).bind(clickId,o.link,Date.now()).run();
  const coins=Math.floor(o.payout*500*(100-cut)/100);cats.add(o.category||"Offer");
  cards.push(`<article class="offer" data-cat="${esc(o.category||"Offer")}" data-name="${esc(o.name.toLowerCase())}">${o.image?`<img src="${esc(o.image)}" alt="" loading="lazy">`:`<div class="oicon">${esc(o.name.slice(0,1).toUpperCase())}</div>`}
   <div><div class="name">${esc(o.name)}</div>${o.desc?`<div class="desc">${esc(o.desc)}</div>`:""}
   <div class="meta"><span class="coins">${I.coin} ${coins} coins</span><span class="badge blue">${esc(o.category||"Offer")}</span><span class="avail"><i></i>Available Now</span></div></div>
   <div class="side2"><a class="btn" href="/go/${clickId}?s1=${encodeURIComponent(s1)}" rel="nofollow noopener">Start Now →</a></div></article>`);}
 const chips=[...cats].map(c=>`<button class="chip" type="button" data-chip="${esc(c)}">${esc(c)}</button>`).join("");
 return html(layout("BulletWall — Earn Coins",`${topbar()}
 <section class="wall-head"><div class="wrap"><span class="eyebrow">BulletWall Offerwall</span>
 <h1>Complete offers, earn coins</h1>
 <p>Pick any offer below and follow the steps exactly. Coins are credited after the advertiser confirms your completion — most confirm within minutes.</p></div></section>
 <div class="wrap" style="padding-bottom:56px">
 ${cards.length?`<div class="wall-tools"><div class="search">${I.search}<input id="wallSearch" type="search" placeholder="Search offers..."></div>
 <div class="chips"><button class="chip on" type="button" data-chip="">All Offers</button>${chips}</div></div>
 <div id="offerList">${cards.join("")}</div>
 <div class="empty" id="noMatch" style="display:none;margin-top:14px"><b>No offers match.</b><br>Try a different search or category.</div>
 <script>let cat='';const q=document.getElementById('wallSearch');const apply=()=>{const s=q.value.trim().toLowerCase();let vis=0;document.querySelectorAll('#offerList .offer').forEach(el=>{const ok=(!cat||el.dataset.cat===cat)&&(!s||el.dataset.name.includes(s));el.style.display=ok?'':'none';if(ok)vis++});document.getElementById('noMatch').style.display=vis?'none':''};q.addEventListener('input',apply);document.querySelectorAll('[data-chip]').forEach(b=>b.addEventListener('click',()=>{cat=b.dataset.chip;document.querySelectorAll('[data-chip]').forEach(x=>x.classList.toggle('on',x===b));apply()}));</script>`
 :!configured?`<div class="empty" style="margin-top:26px"><b>Offers are being set up.</b><br>Please check back soon.</div>`
 :`<div class="empty" style="margin-top:26px"><b>No offers available right now</b> for your country and device.<br>Please check back later — new offers arrive daily.</div>`}
 <p class="hint" style="text-align:center;margin-top:26px">Complete each offer honestly and only once. Duplicate or fraudulent completions are not rewarded.</p>
 </div>${footer}`));}

async function goRedirect(req,env,id){const db=env.DB;const row=await db.prepare(`SELECT link FROM clicks WHERE id=?`).bind(cap(id,64)).first();
 if(!row||!/^https:\/\//i.test(row.link))return html(layout("Not found",`${topbar()}<div class="wrap" style="padding:44px 20px"><div class="empty">This offer is no longer available.</div></div>${footer}`),404);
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
 if(!(await getS(db,"admin_password_hash")))return html(layout("BulletWall — Admin Setup",`${topbar()}
  <div class="auth">${authSide}<div class="auth-main"><div class="auth-box"><h1>BulletWall admin setup</h1>
  <p class="sub3">Create your admin password. You will use it to open the admin panel.</p>
  ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
  <form method="post" action="/admin/setup"><label>Admin password (at least 8 characters)</label><input type="password" name="password" required minlength="8" autocomplete="new-password">
  <label>Repeat password</label><input type="password" name="password2" required minlength="8" autocomplete="new-password">
  <button class="btn full" type="submit">Create password</button></form></div></div></div>`));
 if(!(await isAdmin(req,db)))return html(layout("BulletWall — Admin Login",`${topbar()}
  <div class="auth">${authSide}<div class="auth-main"><div class="auth-box"><h1>Admin login</h1>
  <p class="sub3">Enter your admin password to manage publishers, the feed connection and postbacks.</p>
  ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
  <form method="post" action="/admin/login"><label>Password</label><input type="password" name="password" required autocomplete="current-password">
  <button class="btn full" type="submit">Log in</button></form></div></div></div>`));
 const userId=(await getS(db,"adblue_user_id"))||"",savedKey=(await getS(db,"api_key"))||"",botToken=(await getS(db,"bot_token"))||"",chatId=(await getS(db,"chat_id"))||"";
 let secret=await getS(db,"postback_secret");if(!secret){secret=randToken(24);await setS(db,"postback_secret",secret);}
 const origin=new URL(req.url).origin;
 const pbLink=`${origin}/postback?secret=${secret}&lead_id={lead_id}&offer_id={offer_id}&offer_name={offer_name}&payout={payout}&payout_cents={payout_cents}&country_code={country_code}&s1={s1}&s2={s2}&click_id={click_id}&status={status}&unix={unix}`;
 const now=Date.now();
 const agg=async(from,to)=>{const r=await db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(payout),0) pay FROM leads WHERE created_at>=? AND created_at<?`).bind(from,to).first();return r||{c:0,pay:0};};
 const [today,yday,month,all]=await Promise.all([agg(dayStart(0),now+1),agg(dayStart(1),dayStart(0)),agg(dayStart(30),now+1),agg(0,now+1)]);
 const pubCounts=await db.prepare(`SELECT status,COUNT(*) c FROM publishers GROUP BY status`).all();
 const pc={};(pubCounts.results||[]).forEach(r=>pc[r.status]=r.c);
 const pubs=await db.prepare(`SELECT * FROM publishers ORDER BY created_at DESC LIMIT 50`).all();
 const pubRows=(pubs.results||[]).map(p=>`<tr><td><b>${esc(p.name)}</b><br>${esc(p.email)}<br><span class="hint">${esc(p.site||"")}</span></td><td>${esc(p.code)}</td><td>${p.cut}%</td><td>${p.balance_coins}</td>
  <td>${p.status==="approved"?`<span class="badge ok">APPROVED</span>`:p.status==="rejected"?`<span class="badge no">REJECTED</span>`:`<span class="badge wait">PENDING</span>`}</td>
  <td><form method="post" action="/admin/publisher" style="display:flex;gap:6px;flex-wrap:wrap"><input type="hidden" name="id" value="${p.id}">
  <button class="btn small" name="action" value="approve" type="submit">Approve</button>
  <button class="btn danger small" name="action" value="reject" type="submit">Reject</button></form></td></tr>`).join("");
 const leads=await db.prepare(`SELECT * FROM leads ORDER BY created_at DESC LIMIT 20`).all();
 const stBadge=s=>s==="sent"?`<span class="badge ok">sent</span>`:!s||s==="pending"?`<span class="badge wait">${esc(s||"pending")}</span>`:`<span class="badge no">${esc(s)}</span>`;
 const leadRows=(leads.results||[]).map(r=>`<tr><td><b>${esc(r.offer_name||"-")}</b></td><td>${esc(r.publisher_code||"-")}</td><td>${esc(r.subid||"-")}</td><td>${money(r.payout)}</td><td>${r.member_coins}/${r.publisher_coins}</td><td>${esc(r.country||"-")}</td><td>${stBadge(r.forward_status)}</td><td>${stBadge(r.telegram_status)}</td></tr>`).join("");
 const stat=(label,a)=>`<div class="statcard"><small>${label}</small><b class="g">${money(a.pay)}</b><div class="sub2">${a.c} lead${a.c===1?"":"s"}</div></div>`;
 const feedOk=userId&&savedKey,tgOk=botToken&&chatId;
 return html(layout("BulletWall — Admin",`${topbar(`<a class="btn ghost small" href="/wall?pub=demo&subid=demo">Wall Preview</a>`)}
 <div class="app">${sideNav("BulletWall Admin","Owner panel",[["#overview",I.grid,"Overview"],["#connection",I.plug,"Connection"],["#postback",I.send,"Postback"],["#publishers",I.users,"Publishers"],["#leads",I.chart,"Leads"]],"/admin/logout")}
 <main class="main" id="overview"><h1>Admin Overview</h1>
 <p class="crumb">Feed ${feedOk?`<span class="badge ok">CONNECTED</span>`:`<span class="badge wait">NOT CONNECTED</span>`} · Telegram ${tgOk?`<span class="badge ok">CONNECTED</span>`:`<span class="badge wait">NOT CONNECTED</span>`} · Publishers <b>${pc.approved||0}</b> approved, <b>${pc.pending||0}</b> pending</p>
 ${msg?`<div class="msg ${err?"err":""}">${esc(msg)}</div>`:""}
 <div class="statgrid">${stat("Today",today)}${stat("Yesterday",yday)}${stat("Last 30 Days",month)}${stat("All Time",all)}</div>
 <div class="card" id="connection"><h2>Connection</h2><p class="desc">AdBlue feed powers every wall. Telegram receives an alert on every credited lead. Keys are stored server-side only and never sent to browsers.</p>
 <form method="post" action="/admin/save">
 <label>AdBlue User ID ${userId?`<span class="saved">saved ✓ ${esc(userId)}</span>`:`<span class="notset">not set</span>`}</label>
 <input name="adblue_user_id" inputmode="numeric" value="${esc(userId)}" placeholder="e.g. 811786" style="max-width:320px">
 <label>AdBlue Offers API key ${savedKey?`<span class="saved">saved ✓ ${esc(maskKey(savedKey))}</span>`:`<span class="notset">not set</span>`}</label>
 <input type="password" name="api_key" autocomplete="off" placeholder="${savedKey?"•••••••• (leave empty to keep)":"Paste the Offers API key"}">
 <div class="hint">Leave empty to keep the saved key.</div>
 <label>Telegram bot token ${botToken?`<span class="saved">saved ✓ ${esc(maskKey(botToken))}</span>`:`<span class="notset">not set</span>`}</label>
 <input type="password" name="bot_token" autocomplete="off" placeholder="${botToken?"•••••••• (leave empty to keep)":"Paste bot token from BotFather"}">
 <label>Telegram chat ID / channel ID ${chatId?`<span class="saved">saved ✓ ${esc(chatId)}</span>`:`<span class="notset">not set</span>`}</label>
 <input name="chat_id" value="${esc(chatId)}" placeholder="-1001234567890 or @channelname" autocomplete="off" style="max-width:380px">
 <p style="margin-top:20px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" type="submit">Save settings</button>
 <button class="btn ghost" type="submit" formaction="/admin/test-feed">Test feed</button>
 <button class="btn ghost" type="submit" formaction="/admin/test-telegram">Send Telegram test</button></p></form></div>
 <div class="card" id="postback"><h2>Postback</h2><p class="desc">One link for the whole wall — paste it into AdBlue (API → Postback). Every lead then credits the publisher, forwards their postback and alerts Telegram.</p>
 <label>Postback link for AdBlue</label><div class="copyrow"><input id="pbLink" readonly value="${esc(pbLink)}"><button class="btn blue" type="button" data-copy="pbLink">Copy</button></div>
 <p style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap">
 <form method="post" action="/admin/test-postback"><button class="btn small" type="submit">Send test postback</button></form>
 <form method="post" action="/admin/regen-secret"><button class="btn danger small" type="submit">Regenerate secret</button></form></p>
 <div class="hint">Regenerating breaks the old link — update AdBlue right after.</div></div>
 <div class="card" id="publishers"><h2>Publishers</h2><p class="desc">Approve a publisher to activate their wall link. Pending applications wait here.</p>
 ${pubRows?`<div class="tblwrap"><table><tr><th>Publisher</th><th>Code</th><th>Cut</th><th>Balance</th><th>Status</th><th>Action</th></tr>${pubRows}</table></div>`:`<div class="empty"><b>No publishers yet.</b><br>Applications from the landing page will appear here for approval.</div>`}</div>
 <div class="card" id="leads"><h2>Recent Leads</h2><p class="desc">Confirmed completions with publisher forward and Telegram delivery status.</p>
 ${leadRows?`<div class="tblwrap"><table><tr><th>Offer</th><th>Publisher</th><th>Subid</th><th>Payout</th><th>User/Pub Coins</th><th>Country</th><th>Forward</th><th>Telegram</th></tr>${leadRows}</table></div>`:`<div class="empty"><b>No leads yet.</b><br>Confirmed completions will appear here.</div>`}</div>
 </main></div>`));}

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
