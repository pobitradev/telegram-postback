import { DatabaseSync } from 'node:sqlite';
import worker from '../_worker.js';
const db = new DatabaseSync(':memory:');
function stmt(sql, params=[]) { return { bind(...p){return stmt(sql,p)},
  async first(){return db.prepare(sql).get(...params)??null},
  async all(){return{results:db.prepare(sql).all(...params)}},
  async run(){const r=db.prepare(sql).run(...params);return{meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}}}}; }
const env = { DB: { prepare:s=>stmt(s), async batch(ss){const o=[];for(const s of ss)o.push(await s.run());return o} } };
let pass=0, fail=0;
const check=(name,cond)=>{ if(cond){pass++;console.log('PASS',name)} else {fail++;console.log('FAIL',name)} };
const req=(path,opts={})=>worker.fetch(new Request('http://x'+path,{redirect:'manual',...opts}),env);
const form=(obj)=>({method:'POST',body:new URLSearchParams(obj)});
// mock feed + telegram via global fetch override
const realFetch=globalThis.fetch; let tgCalls=0, forwardCalls=[];
globalThis.fetch=async(url,opts)=>{ const u=String(url);
  if(u.includes('feed.php')){ check('feed has user_id+api_key+s1', u.includes('user_id=811786')&&u.includes('api_key=TESTKEY')&&u.includes('s1=')); 
    return new Response(JSON.stringify({offers:[{id:'a1',name:'Cool Survey',payout:0.40,url:'https://example.com/o1?s1=SUBID1HERE',conversion:'Answer a short survey'}]}),{headers:{'content-type':'application/json'}}); }
  if(u.includes('api.telegram.org')){ tgCalls++; return new Response('{"ok":true}'); }
  if(u.includes('publisher.example')){ forwardCalls.push(u); return new Response('ok'); }
  return realFetch(url,opts); };

let r=await req('/health'); check('health', r.status===200);
r=await req('/'); let t=await r.text(); check('landing BulletWall', t.includes('Bullet')&&t.includes('Become a Publisher'));
// admin setup
r=await req('/admin'); t=await r.text(); check('admin setup state', t.includes('admin setup'));
r=await req('/admin/setup',form({password:'secret123',password2:'secret123'}));
const adminCookie=(r.headers.get('set-cookie')||'').split(';')[0]; check('admin session cookie', adminCookie.startsWith('bw_session='));
const AH={headers:{cookie:adminCookie}};
// save settings
r=await req('/admin/save',{...form({adblue_user_id:'811786',api_key:'TESTKEY',bot_token:'123:abc',chat_id:'-1001'}),...AH});
t=await r.text(); check('settings saved masked', t.includes('saved ✓')&&!t.includes('TESTKEY')&&!t.includes('123:abc'));
// publisher apply
r=await req('/apply',form({name:'Test Pub',email:'pub@example.com',site:'https://mysite.example',password:'pubpass123',cut:'20'}));
const pubCookie=(r.headers.get('set-cookie')||'').split(';')[0]; check('apply -> dashboard redirect', r.status===303);
r=await req('/dashboard',{headers:{cookie:pubCookie}}); t=await r.text();
check('dashboard pending + wall link', t.includes('PENDING APPROVAL')&&t.includes('/wall?pub=bw'));
const code=(t.match(/pub=(bw[a-z0-9]+)/)||[])[1]; check('publisher code', !!code);
// wall before approval blocked
r=await req(`/wall?pub=${code}&subid=user1`); check('wall blocked before approval', r.status===404);
// admin approve
const pubId=db.prepare('SELECT id FROM publishers').get().id;
r=await req('/admin/publisher',{...form({id:String(pubId),action:'approve'}),...AH}); t=await r.text(); check('approved', t.includes('approved'));
// publisher sets postback
r=await req('/dashboard/save',{...form({cut:'20',postback_url:'https://publisher.example/pb?subid={subid}&coins={coins}&lead_id={lead_id}'}),headers:{cookie:pubCookie}});
check('dashboard save', r.status===200);
// wall shows cut price: $0.40=200 coins, cut20 -> 160
r=await req(`/wall?pub=${code}&subid=user1`,{headers:{'cf-ipcountry':'US'}}); t=await r.text();
check('wall offer + 160 coins', t.includes('Cool Survey')&&t.includes('160 coins'));
check('no api key leak on wall', !t.includes('TESTKEY'));
// click redirect carries s1=code.user1
const go=(t.match(/\/go\/([a-f0-9]+)/)||[])[1];
r=await req(`/go/${go}?s1=${code}.user1`); check('click s1 rewrite', (r.headers.get('location')||'').includes(`s1=${code}.user1`));
// postback bad secret
r=await req('/postback?secret=wrong&lead_id=L1'); check('bad secret 403', r.status===403);
// real postback
const secret=db.prepare("SELECT v FROM settings WHERE k='postback_secret'").get().v;
r=await req(`/postback?secret=${secret}&lead_id=L1&offer_name=Cool+Survey&payout=0.40&country_code=US&s1=${code}.user1`);
let d=await r.json(); check('lead split 160/40', d.member_coins===160&&d.publisher_coins===40);
check('telegram sent once', tgCalls===1&&d.telegram==='sent');
check('publisher postback forwarded', forwardCalls.length===1&&forwardCalls[0].includes('subid=user1')&&forwardCalls[0].includes('coins=160'));
r=await req(`/postback?secret=${secret}&lead_id=L1&offer_name=Cool+Survey&payout=0.40&s1=${code}.user1`);
d=await r.json(); check('duplicate ignored, no 2nd telegram', d.duplicate===true&&tgCalls===1);
const bal=db.prepare('SELECT balance_coins FROM publishers').get().balance_coins; check('publisher balance 40', bal===40);
// role escalation: publisher cannot admin
r=await req('/admin',{headers:{cookie:pubCookie}}); t=await r.text(); check('publisher blocked from admin', t.includes('Admin login'));
console.log(`\n${pass} pass, ${fail} fail`); process.exit(fail?1:0);
