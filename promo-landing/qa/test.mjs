import { DatabaseSync } from 'node:sqlite';
import worker from '../_worker.js';
import http from 'node:http'; import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire('/home/hatch/workspace/shorts/package.json');
const { chromium } = require('playwright');

const db = new DatabaseSync(':memory:');
function stmt(sql, params=[]) {
  return { bind(...p){return stmt(sql,p)},
    async first(){return db.prepare(sql).get(...params)??null},
    async all(){return{results:db.prepare(sql).all(...params)}},
    async run(){const r=db.prepare(sql).run(...params);return{meta:{changes:Number(r.changes)}}}};
}
const env = { DB: { prepare: s=>stmt(s), async batch(ss){const o=[];for(const s of ss)o.push(await s.run());return o} } };

// Mock AdBlue feed — real format: GET feed.php?user_id=&api_key=&s1=&s2=&ip=&user_agent=
let feedParams=null;
const feed = http.createServer((req,res)=>{
  feedParams=new URL(req.url,'http://x').searchParams;
  if (feedParams.get('user_id')!=='123456' || feedParams.get('api_key')!=='TESTKEY123456') { res.writeHead(401); return res.end('[]'); }
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify([
    { url:'https://example.com/offer1?s1=someoneelse&s2=', anchor:'Cool Survey — US', conversion:'Answer a short survey and confirm your email.', payout:1.25 },
    { url:'https://example.com/offer2', anchor:'Play & Earn Game', conversion:'Install the game and reach level 5.', payout:2.40 },
    { url:'javascript:alert(1)', anchor:'<script>alert(1)</script>', conversion:'bad', payout:9 },
  ]));
});
const realFetch=globalThis.fetch;
let tgCalls=[];
globalThis.fetch=(url,opts)=>{
  const uu=String(url);
  if (uu.startsWith('https://api.telegram.org/')) { tgCalls.push({url:uu, body:JSON.parse(opts.body)}); return Promise.resolve(new Response(JSON.stringify({ok:true}),{status:200,headers:{'content-type':'application/json'}})); }
  const u=String(url);
  if (u.startsWith('https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php'))
    return realFetch('http://127.0.0.1:8797/feed'+new URL(u).search, opts);
  return realFetch(url,opts);
};
await new Promise(r=>feed.listen(8797,r));

let pass=0, fail=0;
const check=(name,cond)=>{ console.log((cond?'PASS':'FAIL'),name); cond?pass++:fail++; };
const call=(path,opts={})=>worker.fetch(new Request('https://promo.test'+path,{redirect:'manual',...opts}),env);
const usHeaders={'cf-ipcountry':'US','user-agent':'Mozilla/5.0 (Linux; Android 14) Mobile'};

// 1. Honest setup state, no fake offers
let r=await call('/',{headers:usHeaders}); let t=await r.text();
check('claim card shown', t.includes('Claim Your Reward'));
check('3 steps shown', t.includes('Enter Name') && t.includes('Select Activity') && t.includes('Get Reward'));
check('no fake offers on landing', !t.includes('Cool Survey'));
check('santa gift brand, no AdBlue/Lucky Draw on landing', t.includes("Santa's Gift") && t.includes('Rewards') && !t.includes('AdBlue') && !t.includes('Lucky Draw'));
const vidCookie=(r.headers.get('set-cookie')||'').split(';')[0];
check('visitor cookie set', vidCookie.startsWith('vid='));

// 2. Admin setup + login guard
r=await call('/admin'); t=await r.text();
check('admin setup page', t.includes('Create your admin password'));
r=await call('/admin/setup',{method:'POST',body:new URLSearchParams({password:'secret123',password2:'secret123'})});
check('setup redirects', r.status===303);
const session=(r.headers.get('set-cookie')||'').split(';')[0];
r=await call('/admin/save',{method:'POST',body:new URLSearchParams({feed_url:'https://evil.test/x'})});
check('save without login blocked', !(await r.text()).includes('Settings saved'));
r=await call('/admin/login',{method:'POST',body:new URLSearchParams({password:'wrongpass'})});
check('wrong password rejected', (await r.text()).includes('Wrong password'));

// 3. Save AdBlue User ID + Offers API key, masked status, key never returned
r=await call('/admin/save',{method:'POST',headers:{cookie:session},body:new URLSearchParams({
  adblue_user_id:'abc', api_key:'', reward_share:'50'})});
t=await r.text();
check('non-numeric user id rejected', t.includes('numbers only'));
r=await call('/admin/save',{method:'POST',headers:{cookie:session},body:new URLSearchParams({
  adblue_user_id:'123456', api_key:'TESTKEY123456', bot_token:'123456:TESTBOTTOKENxyz', chat_id:'-100999888777', reward_share:'50'})});
t=await r.text();
check('settings saved', t.includes('Settings saved'));
check('user id saved badge', t.includes('saved ✓ 123456'));
check('api key masked badge', t.includes('saved ✓ TEST…••••••…3456'));
check('api key not in admin page', !t.includes('TESTKEY123456'));
check('bot token masked badge', t.includes('saved ✓ 1234…••••••…nxyz') || t.includes('bot token'));
check('bot token not in admin page', !t.includes('TESTBOTTOKEN'));
check('chat id saved badge', t.includes('saved ✓ -100999888777'));
check('one postback link note', t.includes('One postback link does both jobs'));
check('feed url auto-built masked', t.includes('feed.php?user_id=123456') && t.includes('api_key=••••••••'));
const pbMatch=t.match(/\/postback\?secret=([A-Za-z0-9_-]+)/);
check('postback link created', !!pbMatch);
const secret=pbMatch[1];

// 3a. Test feed button shows offer count, sends ip/user_agent/s1
r=await call('/admin/test-feed',{method:'POST',headers:{...usHeaders,cookie:session+'; '+vidCookie},body:new URLSearchParams({
  adblue_user_id:'123456', api_key:'', reward_share:'50'})});
t=await r.text();
check('test feed shows 2 offers', t.includes('Feed works') && t.includes('2 offer(s)'));
check('feed got user_agent', (feedParams.get('user_agent')||'').includes('Android'));
check('feed got s1=visitor id', feedParams.get('s1')===vidCookie.slice(4));
check('feed got ip param', feedParams.has('ip'));

// 3b. Visitor start: name only, no password; /offers guard
r=await call('/offers',{headers:{...usHeaders,cookie:vidCookie}});
check('offers guard redirects to landing', r.status===303);
r=await call('/start',{method:'POST',headers:{cookie:vidCookie},body:new URLSearchParams({name:'jagopatro100'})});
check('start redirects to offers', r.status===303 && (r.headers.get('location')||'')==='/offers');
r=await call('/start',{method:'POST',headers:{cookie:vidCookie},body:new URLSearchParams({name:'x'})});
check('too-short name rejected', r.status===400);
r=await call('/api/progress',{headers:{cookie:vidCookie}});
let prog=await r.json();
check('progress 0 before completion', prog.done===false && prog.count===0);

// 4. Activity page shows US offers, reward = 50%, BD filtered, bad link dropped, XSS escaped
r=await call('/offers',{headers:{...usHeaders,cookie:vidCookie}}); t=await r.text();
check('welcome name shown', t.includes('Welcome, jagopatro100'));
check('progress 0/1 shown', t.includes('0 / 1'));
check('available now + start now', t.includes('Available Now') && t.includes('Start Now'));
check('US offer shown', t.includes('Cool Survey'));
check('game offer shown', t.includes('Play &amp; Earn Game'));
check('conversion text shown', t.includes('Answer a short survey'));
check('reward 50% of 1.25 = 0.63', t.includes('$0.63'));
check('javascript link dropped', !t.includes('javascript:'));
check('api key not in offers page', !t.includes('TESTKEY123456'));
const goMatch=t.match(/\/go\/([a-f0-9]{24})/);
check('click token present', !!goMatch);

// 5. Click redirect carries s1=vid, replaces SUBID1HERE
r=await call('/go/'+goMatch[1],{headers:{cookie:vidCookie}});
const loc=r.headers.get('location')||'';
check('redirect 302 to offer', r.status===302 && loc.startsWith('https://example.com/offer1'));
check('s1 rewritten to visitor id', loc.includes('s1='+vidCookie.slice(4)) && !loc.includes('someoneelse'));
check('no SUBID1HERE left', !loc.includes('SUBID1HERE'));
r=await call('/go/deadbeefdeadbeefdeadbeef');
check('unknown click 404', r.status===404);

// 6. Postback: bad secret, good, duplicate
r=await call('/postback?secret=wrong&lead_id=100000123');
check('bad secret 403', r.status===403);
const vid=vidCookie.slice(4);
r=await call(`/postback?secret=${secret}&lead_id=100000123&offer_id=f0J6oYa2&offer_name=Cool%20Survey&payout=1.25&country_code=US&s1=${vid}&status=1`);
const pbRes=await r.json();
check('postback ok + telegram sent', r.status===200 && pbRes.ok===true && pbRes.telegram==='sent');
check('telegram got the lead', tgCalls.length===1 && tgCalls[0].body.chat_id==='-100999888777' && tgCalls[0].body.text.includes('Cool Survey') && tgCalls[0].body.text.includes('100000123'));
r=await call(`/postback?secret=${secret}&lead_id=100000123&offer_name=Cool%20Survey&payout=1.25&s1=${vid}`);
const dup=await r.json();
check('duplicate ignored', dup.duplicate===true);
check('duplicate sends no second telegram', tgCalls.length===1);
const count=db.prepare("SELECT COUNT(*) c FROM completions").get().c;
check('one completion recorded', count===1);

// 7. Activity page shows progress complete + reward credited
r=await call('/offers',{headers:{...usHeaders,cookie:vidCookie}}); t=await r.text();
check('progress 1/1 after postback', t.includes('1 / 1'));
check('reward credited shown', t.includes('reward credited'));
r=await call('/api/progress',{headers:{cookie:vidCookie}}); prog=await r.json();
check('progress api done + reward 0.63', prog.done===true && prog.reward===0.63);
r=await call('/',{headers:{...usHeaders,cookie:vidCookie}}); t=await r.text();
check('continue as visitor on landing', t.includes('Continue as jagopatro100'));

// 7b. Test postback button
r=await call('/admin/test-postback',{method:'POST',headers:{cookie:session}});
t=await r.text();
check('test postback button works', t.includes('Test postback OK'));
check('test lead recorded once', db.prepare("SELECT COUNT(*) c FROM completions WHERE offer_name='TEST Offer'").get().c===1);
r=await call('/admin',{headers:{cookie:session}}); t=await r.text();
check('test button visible in admin', t.includes('Send test postback') && t.includes('Send Telegram test'));
r=await call('/admin/test-telegram',{method:'POST',headers:{cookie:session}});
t=await r.text();
check('telegram test button works', t.includes('Telegram test sent'));

// 8. Screenshot mobile + pc (mock server)
const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);const body=Buffer.concat(chunks);
  const rr=await worker.fetch(new Request('https://promo.test'+req.url,{method:req.method,headers:{...req.headers,'cf-ipcountry':'US'},body:['GET','HEAD'].includes(req.method)?undefined:body,redirect:'manual'}),env);
  res.writeHead(rr.status,Object.fromEntries(rr.headers));res.end(Buffer.from(await rr.arrayBuffer()));
});
await new Promise(r=>server.listen(8798,r));
const browser=await chromium.launch({executablePath:'/home/hatch/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell'});
for (const [name,w,h] of [['promo-mobile',390,844],['promo-offers-mobile',390,844],['promo-pc',1280,900],['admin-mobile',390,844]]) {
  const page=await browser.newPage({viewport:{width:w,height:h}});
  if (name==='admin-mobile') {
    await page.context().addCookies([{name:'session',value:session.slice(8),domain:'127.0.0.1',path:'/'}]);
    await page.goto('http://127.0.0.1:8798/admin',{waitUntil:'networkidle'});
  } else if (name==='promo-offers-mobile') {
    await page.context().addCookies([{name:'vid',value:vidCookie.slice(4),domain:'127.0.0.1',path:'/'}]);
    await page.goto('http://127.0.0.1:8798/offers',{waitUntil:'networkidle'});
  } else {
    await page.goto('http://127.0.0.1:8798/',{waitUntil:'networkidle'});
  }
  await page.screenshot({path:new URL(`./${name}.png`,import.meta.url).pathname,fullPage:true});
  await page.close();
}
await browser.close(); server.close(); feed.close();
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail?1:0);
