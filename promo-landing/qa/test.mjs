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

// Mock AdBlue feed
const feed = http.createServer((req,res)=>{
  if (req.headers.authorization !== 'Bearer TESTKEY123') { res.writeHead(401); return res.end('{}'); }
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({ offers: [
    { id:'f0J6oYa2', name:'Cool Survey — US', payout:1.25, link:'https://example.com/offer1?s1=SUBID1HERE', description:'Answer a short survey and confirm your email.', category:'Survey', countries:['US','GB'] },
    { id:'x2', name:'Play & Earn Game', payout:2.40, link:'https://example.com/offer2', description:'Install the game and reach level 5.', category:'Games', countries:['US'] },
    { id:'x3', name:'BD Only Offer', payout:0.30, link:'https://example.com/offer3', category:'CPA', countries:['BD'] },
    { id:'bad', name:'<script>alert(1)</script>', payout:9, link:'javascript:alert(1)' },
  ]}));
});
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

// 3. Save feed + key, key never returned
r=await call('/admin/save',{method:'POST',headers:{cookie:session},body:new URLSearchParams({
  feed_url:'http://127.0.0.1:8797/feed?country={country}&device={device}',
  api_key:'TESTKEY123', auth_mode:'bearer', reward_share:'50'})});
t=await r.text();
check('http feed rejected (https only)', t.includes('must start with https')) ;
check('api key not in admin page', !t.includes('TESTKEY123'));
const pbMatch=t.match(/\/postback\?secret=([A-Za-z0-9_-]+)/);
check('postback link created', !!pbMatch);
const secret=pbMatch[1];

// http feed URL rejected by https check? Our mock is http — save should have rejected.
// Re-save with https check bypass: directly set via db for test only.
if (!t.includes('Settings saved')) console.log('NOTE feed save rejected (https rule) — seeding directly for mock');
db.prepare("INSERT INTO settings(k,v) VALUES('feed_url',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
  .run('http://127.0.0.1:8797/feed?country={country}&device={device}');
db.prepare("INSERT INTO settings(k,v) VALUES('api_key','TESTKEY123') ON CONFLICT(k) DO UPDATE SET v=excluded.v").run();
db.prepare("DELETE FROM offer_cache").run();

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
check('BD offer filtered for US', !t.includes('BD Only Offer'));
check('reward 50% of 1.25 = 0.63', t.includes('$0.63'));
check('javascript link dropped', !t.includes('javascript:'));
check('api key not in offers page', !t.includes('TESTKEY123'));
const goMatch=t.match(/\/go\/([a-f0-9]{24})/);
check('click token present', !!goMatch);

// 5. Click redirect carries s1=vid, replaces SUBID1HERE
r=await call('/go/'+goMatch[1],{headers:{cookie:vidCookie}});
const loc=r.headers.get('location')||'';
check('redirect 302 to offer', r.status===302 && loc.startsWith('https://example.com/offer1'));
check('s1 is visitor id', loc.includes('s1='+vidCookie.slice(4)));
check('no SUBID1HERE left', !loc.includes('SUBID1HERE'));
r=await call('/go/deadbeefdeadbeefdeadbeef');
check('unknown click 404', r.status===404);

// 6. Postback: bad secret, good, duplicate
r=await call('/postback?secret=wrong&lead_id=100000123');
check('bad secret 403', r.status===403);
const vid=vidCookie.slice(4);
r=await call(`/postback?secret=${secret}&lead_id=100000123&offer_id=f0J6oYa2&offer_name=Cool%20Survey&payout=1.25&country_code=US&s1=${vid}&status=1`);
check('postback ok', r.status===200 && (await r.json()).ok===true);
r=await call(`/postback?secret=${secret}&lead_id=100000123&offer_name=Cool%20Survey&payout=1.25&s1=${vid}`);
const dup=await r.json();
check('duplicate ignored', dup.duplicate===true);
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
check('test button visible in admin', t.includes('Send test postback'));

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
