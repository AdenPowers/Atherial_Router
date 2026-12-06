import {supplierQuotas,refreshOtherQuotas} from './supplier-quotas.js';
import {payoutTrace} from './stripe-payout-trace.js';
import {readGoogleQuotas,refreshGoogleQuotas} from './google-quotas.js';
import {reportPeriod,groupCash,checkoutReview,supplierBudgets,recordRefill} from './finance-detail.js';
import {readCapacityProbe,runCapacityProbe} from './capacity-probe.js';
import {cloudRunBackend} from './cloud-run-backend.js';
import {isLiteLLMPath,forwardLiteLLM,liteLLMPrefix} from './webview-bridge.js';
// Operator reporting and the hosted catalog. Refill edits record operator settings;
// it never invokes inference, delivers usage, changes balances or creates payments.
import {financeHTML,financeJS,financeCSS} from './finance-assets.js';
import {manifestByteLimit, manifestSummary, publishManifest, publishPath, validateManifest} from './supplier-manifest.js';
import {metronomeRequest} from './metronome.js';
import {limitedGoogleBody} from './google-api.js';
import {publishCatalog, readInference, validateCatalog, writeRefill} from './inference-catalog.js';
const COOKIE='__Host-atheria_finance',AGE=8*3600,UNITS=['usd','input_tokens','cached_input_tokens','text_output_tokens','image_output_tokens'];
const encoder=new TextEncoder();
const cache=new Map();
class ReportError extends Error{constructor(status,code){super(code);this.status=status;}}
const stop=(status,code)=>{throw new ReportError(status,code);};
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",'Strict-Transport-Security':'max-age=31536000'};
const json=(value,status=200,extra={})=>Response.json(value,{status,headers:{...headers,...extra}});
const b64=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const unb64=text=>Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
function liteLLMBackend(env) {
 return env.LITELLM_SERVICE || cloudRunBackend(env);
}
function liteLLMSettings(env) {
 return liteLLMBackend(env) ? {url:liteLLMPrefix+'/ui/',embedded:true} : {url:null,embedded:false};
}
function financePage(env) {
 const policy=headers['Content-Security-Policy']+(liteLLMBackend(env)?"; frame-src 'self'":'');
 return new Response(financeHTML,{headers:{...headers,'Content-Security-Policy':policy,'Content-Type':'text/html; charset=utf-8'}});
}
function configured(env){if(typeof env.FINANCE_CONTROL_KEY!=='string'||env.FINANCE_CONTROL_KEY.length<16)stop(503,'operator_login_not_configured');}
async function signingKey(env){return crypto.subtle.importKey('raw',encoder.encode(env.FINANCE_CONTROL_KEY),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);}
async function sameSecret(left,right){const a=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(left))),b=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(right)));let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;}
export async function issueSession(env,origin,now=Date.now()){
 const payload=b64(encoder.encode(JSON.stringify({aud:origin,exp:Math.floor(now/1000)+AGE,nonce:b64(crypto.getRandomValues(new Uint8Array(16)))})));
 return payload+'.'+b64(await crypto.subtle.sign('HMAC',await signingKey(env),encoder.encode(payload)));
}
export async function authorized(request,env,now=Date.now()){
 const cookie=request.headers.get('Cookie')||'';const token=cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
 if(!token||token.length>1024)return false;
 try{const parts=token.split('.');if(parts.length!==2)return false;
  if(!await crypto.subtle.verify('HMAC',await signingKey(env),unb64(parts[1]),encoder.encode(parts[0])))return false;
  const claims=JSON.parse(new TextDecoder().decode(unb64(parts[0]))),nowSec=Math.floor(now/1000);
  return claims.aud===new URL(request.url).origin&&Number.isInteger(claims.exp)&&claims.exp>nowSec&&claims.exp<=nowSec+AGE;
 }catch{return false;}
}
function sameOrigin(request){if(request.headers.get('Origin')!==new URL(request.url).origin)stop(403,'same_origin_required');}
async function bodyJSON(request){
 if(!request.headers.get('Content-Type')?.startsWith('application/json'))stop(415,'json_required');
 let raw;try{raw=await limitedGoogleBody(request,2048);}catch{stop(413,'login_too_large');}
 try{return JSON.parse(raw);}catch{stop(400,'invalid_json');}
}
export async function cached(key,loader,ttl=60000,now=Date.now(),errorTtl=30000){
 let entry=cache.get(key);
 if(entry?.pending)return structuredClone(await entry.pending);
 if(entry&&now<entry.next)return structuredClone(entry.snapshot);
 if(!entry){entry={};cache.set(key,entry);if(cache.size>100)cache.delete(cache.keys().next().value);}
 entry.pending=(async()=>{
  try{const value=await loader();entry.snapshot={value,checked_at:new Date().toISOString(),stale:false,error:null};entry.next=Date.now()+ttl;}
  catch(error){entry.snapshot={value:entry.snapshot?.value??null,checked_at:entry.snapshot?.checked_at??null,stale:true,error:{status:error.status||null,code:error instanceof ReportError?error.message:'source_read_failed'}};entry.next=Date.now()+errorTtl;}
  return entry.snapshot;
 })();try{return structuredClone(await entry.pending);}finally{delete entry.pending;}
}
async function stripe(env,path,fetcher){
 if(!env.STRIPE_SECRET_KEY)stop(503,'stripe_not_configured');
 let response;try{response=await fetcher('https://api.stripe.com'+path,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+env.STRIPE_SECRET_KEY,'Stripe-Version':'2026-10-28.endive'}});}catch{stop(502,'stripe_unavailable');}
 if(!response.ok)stop(response.status,'stripe_read_failed');
 let value;try{value=JSON.parse(await limitedGoogleBody(response,2*1024*1024));}catch{stop(502,'invalid_stripe_response');}
 if(value.error)stop(502,'invalid_stripe_response');return value;
}
async function stripeList(env,path,params,fetcher){
 const result=[],seen=new Set();let cursor;
 for(let page=0;page<20;page++){
  const q=new URLSearchParams({...params,limit:'100',...(cursor?{starting_after:cursor}:{})});const value=await stripe(env,path+'?'+q,fetcher);
  if(!Array.isArray(value.data))stop(502,'invalid_stripe_list');result.push(...value.data);
  if(!value.has_more)return result;
  cursor=value.data.at(-1)?.id;if(!cursor||seen.has(cursor))stop(502,'invalid_stripe_cursor');seen.add(cursor);
 }
 // Do not turn a bounded subset into a purported account total.
 stop(503,'report_range_too_large_choose_shorter_period');
}
export function fixed(value,scale=12){
 const match=/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
 if(!match||String(value).length>60||Math.abs(Number(match[4]||0))>50)throw new ReportError(502,'invalid_decimal');
 const raw=BigInt(match[2]+(match[3]||'')),shift=scale+Number(match[4]||0)-(match[3]||'').length;
 const n=shift>=0?raw*10n**BigInt(shift):raw/10n**BigInt(-shift);return match[1]?-n:n;
}
function cents(value){if(!Number.isSafeInteger(value))stop(502,'invalid_cash_amount');return BigInt(value);}
function groupedBalance(values){
 const result={};for(const row of values||[]){if(!/^[a-z]{3}$/.test(row.currency))stop(502,'invalid_currency');result[row.currency]=String(BigInt(result[row.currency]||0)+cents(row.amount));}return result;
}
export function cashReport(transactions){
 const totals={},days={};
 for(const t of transactions){
  if(!/^[a-z]{3}$/.test(t.currency)||!Number.isSafeInteger(t.created))stop(502,'invalid_transaction');
  const c=t.currency;totals[c]??={collected:0n,refunds:0n,fees:0n,net_movement:0n};const total=totals[c],amount=cents(t.amount),fee=cents(t.fee),net=cents(t.net);
  const day=new Date(t.created*1000).toISOString().slice(0,10),key=day+':'+c;days[key]??={date:day,currency:c,collected:0n,refunds:0n,fees:0n};
  if(['charge','payment'].includes(t.type)){total.collected+=amount;days[key].collected+=amount;}
  if(['refund','payment_refund'].includes(t.type)){total.refunds-=amount;days[key].refunds-=amount;}
  const fees=fee+(['stripe_fee','stripe_fx_fee','tax_fee'].includes(t.type)?-amount:0n);total.fees+=fees;days[key].fees+=fees;total.net_movement+=net;
 }
 const stringify=(row)=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,typeof v==='bigint'?String(v):v]));
 return {currencies:Object.fromEntries(Object.entries(totals).map(([c,t])=>[c,stringify(t)])),days:Object.values(days).sort((a,b)=>a.date.localeCompare(b.date)).map(stringify),transaction_count:transactions.length,
  transactions:transactions.slice(0,40).map(t=>({id:t.id,type:t.type,currency:t.currency,amount:t.amount,fee:t.fee,net:t.net,created:t.created,status:t.status}))};
}
async function rows(env,sql,params=[]){if(!/^SELECT\b/.test(sql))throw Error('reporting_is_read_only');const value=await env.DB.prepare(sql).bind(...params).all();return value.results||[];}
async function config(env,name){const result=await rows(env,'SELECT value FROM atheria_metronome_setup WHERE name=?',[name]);if(!result.length)return null;return JSON.parse(result[0].value);}
async function readOperations(env){
 const tables=new Set((await rows(env,"SELECT name FROM sqlite_schema WHERE type='table'")).map(t=>t.name));
 const count=async table=>tables.has(table)?Number((await rows(env,'SELECT COUNT(*) AS count FROM '+table))[0]?.count||0):0;
 const [accounts,delivery,handoff,trials]=await Promise.all([count('atheria_accounts'),tables.has('atheria_stripe_usage_delivery')?rows(env,'SELECT state,COUNT(*) AS count FROM atheria_stripe_usage_delivery GROUP BY state'):[],tables.has('atheria_request_handoff')?rows(env,'SELECT state,COUNT(*) AS count FROM atheria_request_handoff GROUP BY state'):[],tables.has('atheria_owner_trials')?rows(env,'SELECT state,COUNT(*) AS count FROM atheria_owner_trials GROUP BY state'):[]]);
 const meter=tables.has('atheria_metronome_setup')?await config(env,'stripe-usage-meters-v1'):null;
 return {accounts,stripe_delivery:delivery,active_handoffs:handoff,owner_trials:trials,stripe_meters_configured:meter?.state==='ready',google_oauth_configured:!!env.GOOGLE_SERVICE_ACCOUNT_JSON,legacy_openrouter_configured:!!env.OPENROUTER_MANAGEMENT_KEY,legacy_markup_percent:env.MARKUP_PERCENT??null};
}
async function merchant(env,fetcher){const value=await stripe(env,'/v1/account',fetcher);if(value.id!==env.STRIPE_ACCOUNT_ID)stop(403,'stripe_account_mismatch');return {id:value.id,charges_enabled:value.charges_enabled===true,payouts_enabled:value.payouts_enabled===true};}
async function accountSnapshot(env,days,fetcher){
 const scope=env.STRIPE_ACCOUNT_ID||'unconfigured';
 const identity=await cached(scope+':identity',()=>merchant(env,fetcher),300000);
 if(!identity.value||identity.error)stop(identity.error?.status||503,identity.error?.code||'merchant_not_verified');
 const end=Math.floor(Date.now()/60000)*60,start=end-days*86400;
 const sources=Object.fromEntries(await Promise.all([
  ['cash_balance',()=>stripe(env,'/v1/balance',fetcher).then(v=>{if(v.livemode!==true)stop(403,'live_stripe_balance_required');return {available:groupedBalance(v.available),pending:groupedBalance(v.pending),livemode:true};})],
  ['cash_activity',async()=>({...cashReport(await stripeList(env,'/v1/balance_transactions',{'created[gte]':String(start),'created[lt]':String(end)},fetcher)),period:{days,start,end}})],
  ['payouts',async()=>{const values=await stripeList(env,'/v1/payouts',{'created[gte]':String(start),'created[lt]':String(end)},fetcher);const totals={};for(const p of values)if(p.status==='paid')totals[p.currency]=String(BigInt(totals[p.currency]||0)+cents(p.amount));return {paid_by_currency:totals,recent:values.slice(0,20).map(p=>({id:p.id,amount:p.amount,currency:p.currency,status:p.status,arrival_date:p.arrival_date}))};}],
  ['operations',()=>readOperations(env)],
 ].map(async([name,loader])=>[name,await cached(scope+':'+name+':'+days,loader,60000)])));
 return {generated_at:new Date().toISOString(),read_only:true,period:sources.cash_activity.value?.period||{days,start,end},identity,sources};
}
async function customers(env,after){
 const params=after?[after]:[];
 const values=await rows(env,'SELECT customer_id,platform_id FROM atheria_accounts '+(after?'WHERE customer_id>? ':'')+'ORDER BY customer_id LIMIT 51',params);
 const page=values.slice(0,50);return {customers:page,next:values.length>50?page.at(-1).customer_id:null};
}
async function customerSnapshot(env,id,days,fetcher){
 const binding=(await rows(env,'SELECT customer_id,platform_id FROM atheria_accounts WHERE customer_id=?',[id]))[0];if(!binding)stop(404,'atheria_customer_not_found');
 const scope=env.STRIPE_ACCOUNT_ID||'unconfigured';const end=Math.floor(Date.now()/60000)*60,start=end-days*86400;
 const result=await cached(scope+':customer:'+id+':'+days,async()=>{
  await merchant(env,fetcher);
  const [person,meter,wallet]=await Promise.all([stripe(env,'/v1/customers/'+id,fetcher),config(env,'stripe-usage-meters-v1'),config(env,'customer:'+binding.platform_id)]);
  if(person.id!==id||person.livemode!==true||person.deleted||person.metadata?.platform_account_id!==binding.platform_id)stop(403,'customer_identity_mismatch');
  const usage=await Promise.all(UNITS.map(async unit=>{
   if(meter?.state!=='ready'||!/^mtr_[A-Za-z0-9_]+$/.test(meter.meterIds?.[unit]||''))return [unit,{value:null,error:'meter_not_configured'}];
   try{const sums=await stripeList(env,'/v1/billing/meters/'+meter.meterIds[unit]+'/event_summaries',{customer:id,start_time:String(start),end_time:String(end)},fetcher);
    for(const s of sums)if(s.livemode!==true||s.meter!==meter.meterIds[unit])stop(502,'meter_identity_mismatch');
    return [unit,{value:String(sums.reduce((n,s)=>n+fixed(s.aggregated_value,unit==='usd'?12:0),0n)),scale:unit==='usd'?12:0,error:null}];
   }catch(error){return [unit,{value:null,error:'meter_read_failed',status:error.status||null}];}
  }));
  let credit={value:null,unit:null,error:'wallet_not_configured'};
  if(wallet?.state==='ready'&&wallet.metronome_customer_id&&wallet.credit_type_id){
   try{
    const types=await cached(scope+':credit_types',()=>metronomeRequest(env,'/v1/credit-types/list',undefined,{method:'GET',fetcher}),300000);
    const type=types.value?.data?.find(t=>t.id===wallet.credit_type_id);
    if(!type||types.error)throw Error('credit_unit_unverified');
    const balance=await metronomeRequest(env,'/v1/contracts/customerBalances/getNetBalance',{customer_id:wallet.metronome_customer_id,credit_type_id:wallet.credit_type_id},{fetcher});
    if(balance.data?.credit_type_id!==wallet.credit_type_id||!/^[-]?\d+(?:\.\d+)?$/.test(String(balance.data.balance)))throw Error('credit_response_invalid');
    credit={value:String(balance.data.balance),unit:type.name,usd_pico:type.name==='USD (cents)'?String(fixed(balance.data.balance,10)):null,error:null};
   }catch(error){credit={value:null,unit:null,error:'credit_read_failed',status:error.status||null};}
  }
  return {customer_id:id,platform_id:binding.platform_id,name:person.name||null,email:person.email||null,usage:Object.fromEntries(usage),credit,period:{days,start,end},eventual_consistency:true};
 },60000);
 return result;
}
export async function handleFinance(request,env,fetcher=fetch){
 try{
  const url=new URL(request.url),path=url.pathname;
  if(url.protocol!=='https:'){if(request.method!=='GET')stop(403,'https_required');url.protocol='https:';return new Response(null,{status:308,headers:{...headers,Location:url.href}});}
  if(request.method==='GET'&&(path==='/finance'||path==='/finance/'||path==='/finance/inference'||path==='/finance/cash'||path==='/finance/customers'))return financePage(env);
  if(request.method==='GET'&&path==='/finance/assets/app.js')return new Response(financeJS,{headers:{...headers,'Content-Type':'application/javascript; charset=utf-8'}});
  if(request.method==='GET'&&path==='/finance/assets/style.css')return new Response(financeCSS,{headers:{...headers,'Content-Type':'text/css; charset=utf-8'}});
  if(path===publishPath){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});
   const token=env.MODEL_CATALOG_PUBLISH_TOKEN;
   if(typeof token!=='string'||token.length<32)stop(503,'catalog_publish_not_configured');
   const auth=request.headers.get('Authorization')||'';
   if(auth.length>1024||!await sameSecret(auth,'Bearer '+token))stop(401,'catalog_publish_authentication_required');
   if(!request.headers.get('Content-Type')?.startsWith('application/json'))stop(415,'json_required');
   let raw, value;
   try{raw=await limitedGoogleBody(request,manifestByteLimit);}catch{stop(413,'catalog_too_large');}
   try{value=JSON.parse(raw);}catch{stop(400,'invalid_json');}
   const summary=validateManifest(value);
   if(!summary)stop(422,'invalid_supplier_manifest');
   const status=await publishManifest(env.DB,raw,summary);
   if(status==='too_large')stop(413,'catalog_too_large');
   if(status==='superseded')stop(409,'catalog_is_older_than_current_snapshot');
   return json({published:true,run_id:summary.run_id,model_count:summary.model_count});
  }
  if(path==='/finance/inference/api/publish'){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});
   const token=env.MODEL_CATALOG_PUBLISH_TOKEN;
   if(typeof token!=='string'||token.length<32)stop(503,'catalog_publish_not_configured');
   const auth=request.headers.get('Authorization')||'';
   if(auth.length>1024||!await sameSecret(auth,'Bearer '+token))stop(401,'catalog_publish_authentication_required');
   if(!request.headers.get('Content-Type')?.startsWith('application/json'))stop(415,'json_required');
   let raw, value;
   try{raw=await limitedGoogleBody(request,512*1024);}catch{stop(413,'catalog_too_large');}
   try{value=JSON.parse(raw);}catch{stop(400,'invalid_json');}
   const catalog=validateCatalog(value);
   if(!catalog)stop(422,'invalid_catalog');
   if(!await publishCatalog(env.DB,catalog))stop(409,'catalog_is_older_than_current_snapshot');
   return json({published:true,run_id:catalog.run_id});
  }
  configured(env);
  if(path==='/finance/api/login'){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});sameOrigin(request);
   const body=await bodyJSON(request);
   if(!body||Object.keys(body).join(',')!=='key'||typeof body.key!=='string'||body.key.length>1024||!await sameSecret(body.key,env.FINANCE_CONTROL_KEY))stop(401,'invalid_control_key');
   const token=await issueSession(env,url.origin);return json({authenticated:true,expires_in:AGE},200,{'Set-Cookie':`${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${AGE}`});
  }
  const uiDocument=request.method==='GET'&&isLiteLLMPath(path)&&
   (path===liteLLMPrefix+'/ui'||path.startsWith(liteLLMPrefix+'/ui/'))&&request.headers.get('Accept')?.includes('text/html');
  const frameMessage=(text,login,status)=>new Response('<!doctype html><html lang="en"><meta charset="utf-8"><link rel="stylesheet" href="/finance/assets/style.css"><main class="panel iframe-message"><h1>LiteLLM</h1><p>'+text+'</p>'+(login?'<a href="/finance/inference" target="_top">Open Finance sign-in</a>':'<a href="/finance/inference" target="_top">Return to Inference</a>')+'</main></html>',{
   status,headers:{...headers,'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'SAMEORIGIN',
    'Content-Security-Policy':headers['Content-Security-Policy'].replace("frame-ancestors 'none'","frame-ancestors 'self'")},});
  if(!await authorized(request,env)){
   if(uiDocument)return frameMessage('Your Finance session expired. Sign in to continue.',true,401);
   stop(401,'operator_login_required');
  }
  if(isLiteLLMPath(path)){
   const forwarded=await forwardLiteLLM(request,liteLLMBackend(env));
   if(uiDocument&&forwarded.status>=500)return frameMessage('LiteLLM is temporarily unavailable. Try again from Finance.',false,503);
   return forwarded;
  }
  if(path==='/finance/inference/api/litellm/readiness'&&request.method==='GET'){
   const health=await cached(url.origin+':litellm:ready',async()=>{
    const service=liteLLMBackend(env);
    if(!service)stop(503,'litellm_unavailable');
    const upstream=await forwardLiteLLM(new Request(url.origin+liteLLMPrefix+'/health/readiness',{signal:AbortSignal.timeout(45000)}),service);
    const value=await upstream.json().catch(()=>null);
    if(!upstream.ok||value?.db!=='connected')stop(503,'litellm_unavailable');
    return true;
   },12000,Date.now(),1200);
   return health.error?json({error:'litellm_unavailable'},503):json({ready:true});
  }
  if(path==='/finance/inference/api/capacity-probe'){
   if(request.method==='GET')return json(await readCapacityProbe(env));
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'GET, POST'});
   sameOrigin(request);
   const result=await runCapacityProbe(env,(body,key)=>forwardLiteLLM(new Request(
    url.origin+liteLLMPrefix+'/v1/chat/completions',{method:'POST',
     headers:{Origin:url.origin,Authorization:'Bearer '+key,'Content-Type':'application/json'},body},
   ),liteLLMBackend(env)));
   return result.error?json({error:result.error},result.status):json(await readCapacityProbe(env));
  }
  if(path==='/finance/api/logout'){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});sameOrigin(request);
   return json({authenticated:false},200,{'Set-Cookie':`${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`});
  }
  if(path==='/finance/inference/api/refill-receipts'){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});
   sameOrigin(request);
   const status=await recordRefill(env.DB,await bodyJSON(request));
   return status==='saved'?json({saved:true}):json({error:'refill_receipt_'+status},status==='conflict'?409:422);
  }
  if(path==='/finance/inference/api/refills'){
   if(request.method!=='POST')return json({error:'method_not_allowed'},405,{Allow:'POST'});
   sameOrigin(request);
   if(!await writeRefill(env.DB,await bodyJSON(request)))stop(422,'invalid_refill_settings');
   return json({saved:true});
  }
  if(request.method!=='GET')return json({error:'read_only_endpoint'},405,{Allow:'GET'});
  if(path==='/finance/inference/api/litellm')return json(liteLLMSettings(env));
  if(path==='/finance/inference/api/quotas'){
   let [google, others]=await Promise.all([readGoogleQuotas(env.DB),supplierQuotas(env.DB)]);
   if(others.length<3||others.some(source=>Date.now()-source.observed_ms>=300000)){
    const refresh=await cached('other-supplier-quotas',()=>refreshOtherQuotas(env,Date.now(),fetcher),60000);
    if(!refresh.error)others=refresh.value;
   }
   if(!google||Date.now()-google.observed_ms>=300000){
    const refreshed=await cached('google-quota-feed',async()=>{
     try{return await refreshGoogleQuotas(env,Date.now(),fetcher,'request');}
     catch(error){stop(503,/^google_quota_docs_[a-z0-9_]+$/.test(error.message)?error.message:'google_quota_refresh_failed');}
    },60000);
    if(!refreshed.error)google=refreshed.value;
   }
   return json({google,suppliers:others});
  }
  if(path==='/finance/inference/api/catalog'){
   const result=await readInference(env.DB);
   const balance=await cached((env.STRIPE_ACCOUNT_ID||'unconfigured')+':supplier-budget',async()=>{
    await merchant(env,fetcher);
    const source=await stripe(env,'/v1/balance',fetcher);
    if(source.livemode!==true)stop(403,'live_stripe_balance_required');
    return Number(groupedBalance(source.available).usd||'0');
   },60000);
   const budgets=await supplierBudgets(env.DB,result.refills,balance.error?null:balance.value);
   const manifest=env.READ_HOSTED_MANIFEST ? await env.READ_HOSTED_MANIFEST() : await manifestSummary(env.DB);
   return json({...result,catalog:manifest??result.catalog,budgets});
  }
  if(path==='/finance/api/cash'){
   const range=reportPeriod(url.searchParams);
   if(!range)stop(422,'invalid_cash_period');
   const activity=await cached((env.STRIPE_ACCOUNT_ID||'unconfigured')+':cash:'+range.start+':'+range.end+':'+range.group,async()=>{
    await merchant(env,fetcher);
    const transactions=await stripeList(env,'/v1/balance_transactions',{'created[gte]':String(range.from),'created[lt]':String(range.until)},fetcher);
    return groupCash(cashReport(transactions),range);
   });
   return json(activity);
  }
  if(path==='/finance/api/payout-trace'){
   const days=Number(url.searchParams.get('days')||30);
   if(![7,30,90].includes(days))stop(400,'invalid_report_period');
   const end=Math.floor(Date.now()/60_000)*60;
   return json(await cached((env.STRIPE_ACCOUNT_ID||'unconfigured')+':payout-trace:'+days,()=>payoutTrace(
    path=>stripe(env,path,fetcher),(path,params)=>stripeList(env,path,params,fetcher),
    {link:env.STRIPE_PAYMENT_LINK_ID,account:env.STRIPE_ACCOUNT_ID,start:end-days*86400,end},
   ),60000));
  }
  if(path==='/finance/api/earnings'){
   const checkout=await cached((env.STRIPE_ACCOUNT_ID||'unconfigured')+':checkout-review',async()=>{
    await merchant(env,fetcher);
    return await checkoutReview(path=>stripe(env,path,fetcher),(path,params)=>stripeList(env,path,params,fetcher),env.STRIPE_PAYMENT_LINK_ID);
   },300000);
   return json({checkout});
  }
  const days=Number(url.searchParams.get('days')||30);if(![7,30,90].includes(days))stop(400,'invalid_report_period');
  if(path==='/finance/api/snapshot')return json(await accountSnapshot(env,days,fetcher));
  if(path==='/finance/api/customers'){
   const after=url.searchParams.get('after')||'';if(after&&!/^cus_[A-Za-z0-9_]{1,80}$/.test(after))stop(400,'invalid_customer_cursor');
   return json(await customers(env,after));
  }
  if(path==='/finance/api/customer'){
   const id=url.searchParams.get('id')||'';if(!/^cus_[A-Za-z0-9_]{1,80}$/.test(id))stop(400,'invalid_customer_id');
   return json(await customerSnapshot(env,id,days,fetcher));
  }
  return json({error:'not_found'},404);
 }catch(error){return json({error:error instanceof ReportError?error.message:'report_temporarily_unavailable'},error instanceof ReportError?error.status:503);}
}
