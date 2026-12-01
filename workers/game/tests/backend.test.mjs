import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {difficultyFromSolutions} from '../../../puzzle-difficulty.mjs';
import {setup} from '../scripts/local.mjs';
let app,cookie,id;
before(async()=>{app=await setup();const r=await app.game.dispatchFetch('https://game.test/api/config');cookie=r.headers.get('set-cookie').split(';')[0];assert.ok((await r.json()).pairCount>100000);});
after(async()=>{await app?.dispose()});
async function request(path,body,c=cookie){return app.game.dispatchFetch('https://game.test'+path,{method:body?'POST':'GET',headers:{cookie:c,'Content-Type':'application/json',origin:'https://game.test'},body:body?JSON.stringify(body):undefined})}
test('daily selection matches the shipped date algorithm, including historic dates',async()=>{
 const pairs=(await readFile('data/pairs.txt','utf8')).split('\n');
 for(const [date,solutionCount,difficulty] of [['2026-03-02',2236,3],['2026-09-01',22167,2],['2026-10-06',5135,3]]) {
  const s=new Date(date).valueOf()/1000,r=s*(Math.PI-3)-Math.floor(s*(Math.PI-3)),i=Math.floor(pairs.length*r);
  const response=await request('/api/puzzle?date='+date);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{pair:pairs[i].split(',').slice(0,2),puzzleNumber:i,solutionCount,difficulty});
 }
});
test('raw dictionary and pair lists are not downloadable',async()=>{for(const p of ['/dictionary.txt','/pairs.txt','/data/pairs.txt','/server/index.js'])assert.equal((await request(p)).status,404)});
test('game start is idempotent and isolated to its browser',async()=>{
 id=crypto.randomUUID();const data={id,mode:'practice',hard:false,savedPair:['caulk','horse'],attribution:{source:'newsletter',campaign:'launch',referrer:'https://example.org/private?secret=1'}};
 const expected={id,pair:['caulk','horse'],puzzleNumber:null,solutionCount:53770,difficulty:1};
 const r=await request('/api/start',data);assert.equal(r.status,200);
 const {guessToken,...started}=await r.json();
 assert.equal(typeof guessToken,'string');assert.deepEqual(started,expected);
 assert.deepEqual(await (await request('/api/start',data)).json(),{...expected,guessToken});
 assert.equal((await request('/api/start',data,'anagramish_player='+crypto.randomUUID())).status,403);
 assert.equal((await app.gameDb.prepare('SELECT COUNT(*) n FROM sessions').first()).n,1);
});
test('validates dictionary, letter transitions, and full completion on the server',async()=>{
 let r=await request('/api/guess',{id,words:['zzzzz']});assert.equal((await r.json()).valid,false);
 r=await request('/api/guess',{id,words:['horse']});assert.equal((await r.json()).valid,false);
 const words=['lacks','hacks','shake','share'];
 r=await request('/api/guess',{id,words});assert.deepEqual(await r.json(),{valid:true});
 r=await request('/api/complete',{id,words:['lacks'],seconds:30,mistakes:0});assert.equal((await r.json()).valid,false);
 for(let i=0;i<2;i++){r=await request('/api/complete',{id,words,seconds:30,mistakes:1});assert.equal((await r.json()).saved,true)}
 assert.equal((await app.gameDb.prepare('SELECT COUNT(*) n FROM sessions WHERE completed_at IS NOT NULL').first()).n,1);
});
test('hard mode enforces progress and four intermediate words',async()=>{
 const hardId=crypto.randomUUID();await request('/api/start',{id:hardId,mode:'practice',hard:true,savedPair:['caulk','horse']});
 const r=await request('/api/guess',{id:hardId,words:['lacks','hacks']});assert.equal((await r.json()).valid,true);
 const invalid=await request('/api/guess',{id:hardId,words:['lacks','slack']});assert.equal((await invalid.json()).valid,false);
});
test('cross-origin posts are rejected',async()=>{const r=await app.game.dispatchFetch('https://game.test/api/visit',{method:'POST',headers:{origin:'https://evil.test','Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID()})});assert.equal(r.status,403)});
test('analytics intake and reports require separate server credentials and owner identity',async()=>{
 assert.equal((await app.analytics.dispatchFetch('https://analytics.test/ingest',{method:'POST',body:'{}'})).status,401);
 assert.equal((await app.analytics.dispatchFetch('https://analytics.test/api/report')).status,403);
 assert.equal((await app.analytics.dispatchFetch('https://analytics.test/',{headers:{'oai-authenticated-user-email':'other@example.test'}})).status,403);
 for (const path of ['/anagramish','/shootingblanks','/triplecross','/api/triplecross','/api/overview','/api/shootingblanks','/api/shootingblanks/feedback']) {
  assert.equal((await app.analytics.dispatchFetch('https://analytics.test'+path)).status,403,path);
 }
});
test('the owner can navigate both reports when only one database is available',async()=>{
 const headers={'oai-authenticated-user-email':'owner@example.test'};
 const get=path=>app.analytics.dispatchFetch('https://analytics.test'+path,{headers});
 const home=await get('/');
 assert.equal(home.status,200);
 const html=await home.text();
 for (const path of ['/anagramish','/shootingblanks','/triplecross']) {
  assert.ok(html.includes('href="'+path+'"'));
  assert.equal((await get(path)).status,200);
 }
 assert.match((await get('/assets/analytics.css')).headers.get('content-type'),/text\/css/);
 const overview=await (await get('/api/overview')).json();
 assert.equal(overview.today,new Date().toISOString().slice(0,10));
 assert.ok(Number.isInteger(overview.anagramish.visitors));
 assert.equal(overview.shootingblanks,null);
 assert.equal(overview.triplecross,null);
 assert.equal((await get('/api/triplecross?date=invalid')).status,400);
 assert.equal((await get('/api/triplecross')).status,503);
 assert.equal((await get('/api/shootingblanks?days=2')).status,400);
 assert.equal((await get('/api/shootingblanks')).status,503);
});
test('analytics deduplicates retries, keeps preview separate, strips referrer paths',async()=>{
 const payload={id:'start:fixture',kind:'game_play',player:crypto.randomUUID(),occurredAt:Date.now(),day:new Date().toISOString().slice(0,10),environment:'preview',mode:'daily',resumed:0};
 for(let i=0;i<2;i++){const r=await app.analytics.dispatchFetch('https://analytics.test/ingest',{method:'POST',headers:{Authorization:'Bearer local-intake-token','Content-Type':'application/json'},body:JSON.stringify({events:[payload]})});assert.equal(r.status,200)}
 const headers={'oai-authenticated-user-email':'owner@example.test'};
 const report=await (await app.analytics.dispatchFetch('https://analytics.test/api/report?environment=preview',{headers})).json();assert.ok(report.summary.players>=1);
 const production=await (await app.analytics.dispatchFetch('https://analytics.test/api/report?environment=production',{headers})).json();assert.equal(production.summary.players,0);
 assert.equal((await app.analyticsDb.prepare('SELECT COUNT(*) n FROM events WHERE id=?').bind(payload.id).first()).n,1);
 for(let tries=0;tries<20;tries++){if(await app.analyticsDb.prepare('SELECT id FROM events WHERE id=?').bind('start:'+id).first())break;await new Promise(r=>setTimeout(r,100));}
 const e=await app.analyticsDb.prepare('SELECT referrer FROM events WHERE id=?').bind('start:'+id).first();assert.equal(e.referrer,'example.org');
});
test('tutorial events are deduplicated and excluded from game sessions and player counts',async()=>{
 const beforeSessions=(await app.gameDb.prepare('SELECT COUNT(*) n FROM sessions').first()).n;
 const tutorialId=crypto.randomUUID();
 const r=await app.game.dispatchFetch('https://game.test/api/config');const otherCookie=r.headers.get('set-cookie').split(';')[0];
 for(const action of ['start','start','complete','complete']) {
  const response=await request('/api/tutorial',{id:tutorialId,action},otherCookie);assert.equal(response.status,200);
 }
 const headers={'oai-authenticated-user-email':'owner@example.test'};
 for(let i=0;i<25;i++){
  const response=await app.analytics.dispatchFetch('https://analytics.test/api/report?environment=preview',{headers});
  const report=await response.json();
  if(report.summary.tutorial_completions===1){assert.equal(report.summary.tutorial_starts,1);break;}
  await new Promise(r=>setTimeout(r,100));
 }
 const summary=(await (await app.analytics.dispatchFetch('https://analytics.test/api/report?environment=preview',{headers})).json()).summary;
 assert.equal(summary.tutorial_starts,1);assert.equal(summary.tutorial_completions,1);
 assert.equal((await app.gameDb.prepare('SELECT COUNT(*) n FROM sessions').first()).n,beforeSessions);
 assert.equal((await request('/api/tutorial',{id:tutorialId,action:'bogus'})).status,400);
});
test('preview crawling is blocked while word-list downloads remain unavailable',async()=>{
 const home=await request('/');assert.equal(home.status,200);assert.match(home.headers.get('x-robots-tag'),/noindex/);
 const robots=await request('/robots.txt');assert.equal(robots.status,200);assert.match(await robots.text(),/Disallow: \//);
 assert.equal((await request('/dictionary.txt')).status,404);
 assert.equal((await request('/how-to-play.html')).status,200);
});
test('organic finishers join their completed game to its original acquisition source',async()=>{
 const r=await app.game.dispatchFetch('https://game.test/api/config');const organicCookie=r.headers.get('set-cookie').split(';')[0];
 const organicId=crypto.randomUUID();const attribution={source:'google',medium:'organic',landing:'/how-to-play.html'};
 await request('/api/visit',{id:crypto.randomUUID(),attribution},organicCookie);
 await request('/api/start',{id:organicId,mode:'practice',hard:false,savedPair:['caulk','horse'],attribution},organicCookie);
 await request('/api/complete',{id:organicId,words:['lacks','hacks','shake','share'],seconds:40,mistakes:0},organicCookie);
 let organic;
 for(let i=0;i<25;i++) {
  const response=await app.analytics.dispatchFetch('https://analytics.test/api/report?environment=preview',{headers:{'oai-authenticated-user-email':'owner@example.test'}});
  organic=(await response.json()).organic;
  if(organic.finishers===1)break;
  await new Promise(r=>setTimeout(r,100));
 }
 assert.deepEqual(organic,{visitors:1,players:1,finishers:1});
});
test('daily and random practice starts keep their difficulty when resumed',async()=>{
 const date='2026-03-02';
 const daily=await (await request('/api/puzzle?date='+date)).json();
 for(const mode of ['daily','practice']) {
  const data={id:crypto.randomUUID(),mode,date,hard:true};
  const first=await (await request('/api/start',data)).json();
  assert.equal(typeof first.guessToken,'string');
  if(mode==='daily') assert.deepEqual(first,{id:data.id,...daily,guessToken:first.guessToken});
  else {
   assert.equal(first.puzzleNumber,null);
   assert.ok(Number.isInteger(first.solutionCount) && first.solutionCount > 0);
   assert.equal(first.difficulty,difficultyFromSolutions(first.solutionCount));
  }
  assert.deepEqual(await (await request('/api/start',data)).json(),first);
 }
});
test('a resumed session rates its saved words even if its catalog number differs',async()=>{
 const data={id:crypto.randomUUID(),mode:'daily',date:'2026-03-02',hard:false};
 const started=await (await request('/api/start',data)).json();
 const pair=['caulk','horse'];
 await app.gameDb.prepare('UPDATE sessions SET pair=? WHERE id=?').bind(JSON.stringify(pair),data.id).run();
 const resumed=await (await request('/api/start',data)).json();
 assert.notEqual(resumed.guessToken,started.guessToken);
 assert.deepEqual(resumed,{...started,pair,solutionCount:53770,difficulty:1,guessToken:resumed.guessToken});
});
