import {activityReport, anagramishWords} from './activity.mjs';
import activityScript from './activity-page.mjs.txt';
import loadingScript from './loading.js.txt';
import {ingestFeedback,feedbackPage} from './feedback.mjs';
import {authorized} from './access.mjs';
import dashboard from './dashboard.html';
import overviewPage from './overview.html';
import triplePage from './triplecross.html';
import {tripleCounts, triplePeriodReport, tripleReport, quietDay} from './triple-cross.mjs';
import shootingPage from './shootingblanks.html';
import garamondRoman from './fonts/garamond-normal.woff2';
import garamondItalic from './fonts/garamond-italic.woff2';
import stylesheet from './analytics.css';
import {shootingReport, shootingFeedback, refreshShootingSummaries} from './shooting-blanks.mjs';
import {cachedReport,refreshSummaries} from './summary-cache.mjs';
import {dailyHistory, overviewEnvironment} from './history.mjs';
import {liveOverview, pastOverview, validOverviewDate} from './overview-day.mjs';
const json=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
const allowedKinds=new Set(['visit','game_start','game_play','game_complete','tutorial_start','tutorial_complete','tutorial_lesson_start','tutorial_lesson_complete','tutorial_exit']);
const fields=['id','kind','player','occurredAt','day','environment','mode','puzzleDate','hard','seconds','mistakes','wordCount','resumed','source','medium','campaign','referrer','landing','country','region','device','experiment','variant'];
const cols=['id','kind','player','occurred_at','day','environment','mode','puzzle_date','hard','seconds','mistakes','word_count','resumed','source','medium','campaign','referrer','landing','country','region','device','experiment','variant'];
async function secureEquals(a,b) {
 const digest=async x=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(x)));
 const [x,y]=await Promise.all([digest(a),digest(b)]);let d=0;for(let i=0;i<x.length;i++)d|=x[i]^y[i];return d===0;
}
function validEvent(e) {
 return e && allowedKinds.has(e.kind) && ((e.experiment==null&&e.variant==null)||(e.kind.startsWith('tutorial_')&&e.experiment==='tutorial-short-v1'&&['control','short'].includes(e.variant))) && typeof e.id==='string' && e.id.length<=160 && /^[a-f0-9-]{36}$/.test(e.player) && ['preview','production'].includes(e.environment) && Number.isSafeInteger(e.occurredAt) && e.occurredAt>0 && e.occurredAt<=Date.now()+60000 && e.day===new Date(e.occurredAt).toISOString().slice(0,10) && fields.every(k=>e[k]===undefined||e[k]===null||typeof e[k]==='number'||(typeof e[k]==='string'&&e[k].length<=200));
}
async function ingest(request,env) {
 if(!env.INGEST_TOKEN||!await secureEquals(request.headers.get('authorization')??'',`Bearer ${env.INGEST_TOKEN}`))return json({error:'Unauthorized'},401);
 const raw=await request.text();if(raw.length>100000)return json({error:'Too large'},413);
 const {events}=JSON.parse(raw);
 if(!Array.isArray(events)||events.length>50||!events.length||!events.every(validEvent))return json({error:'Invalid events'},400);
 await env.DB.batch(events.map(e=>env.DB.prepare(`INSERT OR IGNORE INTO events (${cols.join(',')}) VALUES (${cols.map(()=>'?').join(',')})`).bind(...fields.map(k=>e[k]??(k==='resumed'?0:null)))));
 return json({accepted:events.length});
}
async function report(url,env) {
 const environment=url.searchParams.get('environment')==='production'?'production':'preview';
 const days=[7,28,90].includes(Number(url.searchParams.get('days')))?Number(url.searchParams.get('days')):28;
 const data=await cachedReport(env,environment,days);
 return json(data,data.pending?202:200);
}

function asset(body, type = 'text/html') {
 return new Response(body, {headers:{
  'Content-Type': type+'; charset=utf-8', 'Cache-Control':'no-store',
  'X-Robots-Tag':'noindex, nofollow', 'X-Content-Type-Options':'nosniff'
 }});
}

async function overviewCounts(db, first, last) {
 if (!db) return null;
 try { return await tripleCounts(db, first, last); }
 catch (error) { console.error('Triple Cross overview unavailable', error.message); return null; }
}

async function overview(url,env) {
 const now=Date.now();
 const today=new Date(now).toISOString().slice(0,10);
 const dates=url.searchParams.getAll('date');
 const date=dates[0]??today;
 if(dates.length>1||!validOverviewDate(date,today))return json({error:'Choose a valid UTC date on or before today.'},400);
 const [base, counts] = await Promise.all([
  date===today ? liveOverview(env,now) : pastOverview(env,date,now),
  overviewCounts(env.TRIPLECROSS_DB, date, date)
 ]);
 return json({...base, triplecross: counts ? counts.get(date) ?? quietDay : null});
}

export default {
 async scheduled(controller,env,ctx) {
  ctx.waitUntil((async()=>{for(const environment of ['production','preview'])await refreshSummaries(env,environment);})());
  if(env.SHOOTING_DB) ctx.waitUntil(refreshShootingSummaries(env.SHOOTING_DB));
 },
 async fetch(request,env,ctx) {
 const url=new URL(request.url);
 try {
  if(url.pathname==='/ingest'&&request.method==='POST')return await ingest(request,env);
  if(url.pathname==='/ingest-feedback'&&request.method==='POST') {
   if(!env.INGEST_TOKEN||!await secureEquals(request.headers.get('authorization')??'',`Bearer ${env.INGEST_TOKEN}`))return json({error:'Unauthorized'},401);
   return await ingestFeedback(request,env);
  }
  let authCode='access_denied';
  if(!await authorized(request,env,{access:ctx?.access,onDenied:code=>{authCode=code;}}))return json({error:'Owner sign-in required.',code:authCode},403);
  if(url.pathname==='/api/feedback'&&request.method==='GET'){const data=await feedbackPage(url,env);return json(data,data.status??200);}
  if(url.pathname==='/api/report'&&request.method==='GET')return await report(url,env);
  if(request.method==='GET') {
   const path=url.pathname.replace(/\/$/,'')||'/';
   if(path==='/') return asset(overviewPage.replace('__ANALYTICS_ENVIRONMENT__',overviewEnvironment(env)));
   if(path==='/anagramish') return asset(env.AUTH_MODE==='access'
    ? dashboard.replace('<option value="production">','<option value="production" selected>') : dashboard);
   if(path==='/triplecross') return asset(triplePage);
   if(path==='/api/triplecross') {
    const now=Date.now(), today=new Date(now).toISOString().slice(0,10);
    const dates=url.searchParams.getAll('date'), day=dates[0]??today;
    const periods=url.searchParams.getAll('days');
    const days=Number(periods[0]);
    if(dates.length>1||!validOverviewDate(day,today)) return json({error:'Choose a valid UTC date on or before today.'},400);
    if(periods.length>1||(periods.length&&(![1,7,28,90].includes(days)||dates.length)))
     return json({error:'Choose either a date or a report period of 1, 7, 28 or 90 days.'},400);
    if(!env.TRIPLECROSS_DB) return json({error:'Triple Cross data is unavailable.'},503);
    return json(await (periods.length
     ? triplePeriodReport(env.TRIPLECROSS_DB,today,days,now) : tripleReport(env.TRIPLECROSS_DB,day,now)));
   }
   if(path==='/shootingblanks') return asset(shootingPage);
   if(path==='/assets/garamond-normal.woff2'||path==='/assets/garamond-italic.woff2')
    return new Response(path.endsWith('normal.woff2') ? garamondRoman : garamondItalic,
     {headers:{'Content-Type':'font/woff2','Cache-Control':'private, max-age=604800'}});
   if(path==='/assets/analytics.css') return asset(stylesheet,'text/css');
   if(path==='/assets/loading.js') return asset(loadingScript,'text/javascript');
   if(path==='/assets/activity.mjs') return asset(activityScript,'text/javascript');
   if(path==='/api/activity') {
    const today=new Date().toISOString().slice(0,10);
    const dates=url.searchParams.getAll('date'), date=dates[0];
    const days=Number(url.searchParams.get('days')??28);
    if(dates.length>1||(date!==undefined&&!validOverviewDate(date,today))||![7,28,90].includes(days))
     return json({error:'Choose a valid UTC date or a 7-, 28-, or 90-day period.'},400);
    const data=await activityReport(env,{today,date,days});
    return json(data,data.pending?202:200);
   }
   if(path==='/api/anagramish/words') {
    const days=Number(url.searchParams.get('days')??28);
    if(![7,28,90].includes(days)) return json({error:'Choose a 7-, 28-, or 90-day period.'},400);
    if(!env.ANAGRAMISH_GAME_DB) return json({error:'Word pair data is unavailable.'},503);
    return json(await anagramishWords(env.ANAGRAMISH_GAME_DB,new Date().toISOString().slice(0,10),days));
   }
   if(path==='/api/overview') return await overview(url,env);
   if(path==='/api/history') {
    const data=await dailyHistory(env);
    if(data.pending) return json(data,202);
    const counts=await overviewCounts(env.TRIPLECROSS_DB,data.days[0].day,data.through);
    return json({...data, days:data.days.map(row=>({...row,triplecross:counts ? counts.get(row.day) ?? quietDay : null}))});
   }
   if(path==='/api/shootingblanks'||path==='/api/shootingblanks/feedback') {
    const days=Number(url.searchParams.get('days')??1);
    if(![1,7,28,90].includes(days)) return json({error:'Choose a report period of 1, 7, 28 or 90 days.'},400);
    if(!env.SHOOTING_DB) return json({error:'Shooting Blanks data is unavailable.'},503);
    if(path==='/api/shootingblanks') {
     const data=await shootingReport(env.SHOOTING_DB,days);
     return json(data,data.pending?202:200);
    }
    const data=await shootingFeedback(env.SHOOTING_DB,days,Date.now(),url.searchParams.get('cursor'));
    return json(data,data.status??200);
   }
  }
  return json({error:'Not found'},404);
 }catch(error){console.error('Analytics request failed',error.message);return json({error:'Analytics temporarily unavailable. Please retry.'},503);}
}};
