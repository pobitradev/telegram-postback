import { DatabaseSync } from 'node:sqlite';
import worker from '../_worker.js';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire('/home/hatch/workspace/shorts/package.json');
const { chromium } = require('playwright');
const db = new DatabaseSync(':memory:');
function stmt(sql, params=[]) { return { bind(...p){return stmt(sql,p)},
  async first(){return db.prepare(sql).get(...params)??null},
  async all(){return{results:db.prepare(sql).all(...params)}},
  async run(){const r=db.prepare(sql).run(...params);return{meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}}}}; }
const env = { DB: { prepare:s=>stmt(s), async batch(ss){const o=[];for(const s of ss)o.push(await s.run());return o} } };
const realFetch=globalThis.fetch;
globalThis.fetch=async(url,opts)=>{ if(String(url).includes('feed.php'))
  return new Response(JSON.stringify({offers:[
   {id:'a1',name:'Cool Survey — US',payout:1.25,url:'https://example.com/o1',conversion:'Answer a short survey and confirm your email.',category:'Survey'},
   {id:'a2',name:'Play & Earn Game',payout:2.40,url:'https://example.com/o2',conversion:'Install the game and reach level 5.',category:'Games'},
   {id:'a3',name:'Cashback Signup',payout:0.80,url:'https://example.com/o3',conversion:'Sign up with email and verify.',category:'CPA'}]}),{headers:{'content-type':'application/json'}});
  return realFetch(url,opts); };
const server=http.createServer(async(req,res)=>{const chunks=[];for await(const c of req)chunks.push(c);
 const request=new Request('http://127.0.0.1:8899'+req.url,{method:req.method,headers:{...req.headers,'cf-ipcountry':'US'},body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(chunks),redirect:'manual'});
 const resp=await worker.fetch(request,env);res.writeHead(resp.status,Object.fromEntries(resp.headers));res.end(Buffer.from(await resp.arrayBuffer()));});
await new Promise(r=>server.listen(8899,r));
// seed settings + approved demo publisher via direct DB after init
await worker.fetch(new Request('http://x/health'),env);
db.prepare("INSERT INTO settings(k,v) VALUES('adblue_user_id','811786'),('api_key','TESTKEY')").run();
const browser=await chromium.launch({executablePath:'/home/hatch/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell'});
const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
const overflow=async n=>{const m=await page.evaluate(()=>({sw:document.documentElement.scrollWidth,iw:window.innerWidth}));console.log(n,JSON.stringify(m),m.sw<=m.iw?'NO-OVERFLOW':'OVERFLOW!');};
await page.goto('http://127.0.0.1:8899/',{waitUntil:'networkidle'});await overflow('landing');
await page.screenshot({path:'qa/bulletwall-mobile.png',fullPage:true});
await page.goto('http://127.0.0.1:8899/wall?pub=demo&subid=demo',{waitUntil:'networkidle'});await overflow('wall');
await page.screenshot({path:'qa/bulletwall-wall-mobile.png',fullPage:true});
const pc=await browser.newPage({viewport:{width:1280,height:800}});
await pc.goto('http://127.0.0.1:8899/',{waitUntil:'networkidle'});
await pc.screenshot({path:'qa/bulletwall-pc.png'});
await browser.close();server.close();console.log('done');
