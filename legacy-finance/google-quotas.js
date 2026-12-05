// The Google quota feed has its own storage and lifecycle. The model manifest is read-only here.
import {googleAuthHeaders,limitedGoogleBody} from './google-api.js';

export const googleQuotaSchedule='*/5 * * * *';
export const docsURL='https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/quotas.md.txt';
const paygoURL='https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/standard-paygo';
const quotaHost='https://cloudquotas.googleapis.com';
const metricFields=new Map([
 ['global_embed_content_requests_per_minute_per_base_model','rpm'],
 ['global_embed_content_input_tokens_per_minute_per_base_model','input_tpm'],
 ['global_generate_content_requests_per_minute_per_project_per_base_model','rpm'],
 ['global_generate_content_input_tokens_per_minute_per_project_per_base_model','input_tpm'],
]);
const dimensions=new Set(['base_model','base_model_id','location','region']);
const mode='global';

function integer(raw) {
 if(!/^\d+$/.test(String(raw)))return null;
 const value=Number(raw);
 return Number.isSafeInteger(value)?value:null;
}

export function parseGoogleQuotaDoc(text){
 const found=new Map();
 for(const match of text.matchAll(/^\|\s*base_model:\s*([\w.-]+)\s*\|\s*([\d,]+)\s*\|\s*`aiplatform.googleapis.com\/(global_embed_content_[\w]+)`\s*\|/gm)){
  const [,model,value,metric]=match;
  const key=metricFields.get(metric), limit=integer(value.replaceAll(',',''));
  if(!key||limit===null)continue;
  const current=found.get(model)??{};
  current[key]=limit;
  found.set(model,current);
 }
 return found;
}

export function accountQuotaRows(items){
 const found=new Map();
 for(const item of items){
  const unit=metricFields.get(item.metric?.split('/').at(-1));
  if(!unit)continue;
  for(const entry of item.dimensionsInfos??[]){
   const tags=entry.dimensions??{};
   const model=tags.base_model??tags.base_model_id;
   const limit=integer(entry.details?.value);
   if(typeof model!=='string'||!/^[-\w.]{1,150}$/.test(model)||limit===null||
     (tags.location??tags.region??mode)!==mode||Object.keys(tags).some(tag=>!dimensions.has(tag)))continue;
   const current=found.get(model)??{};
   current[unit]=Math.min(current[unit]??limit,limit);
   found.set(model,current);
  }
 }
 return found;
}

async function fetchAccount(env,fetcher){
 const project=env.GOOGLE_QUOTA_PROJECT_NUMBER;
 if(!/^\d{5,20}$/.test(project??''))return {status:'unconfigured',values:new Map(),source:null};
 const source=quotaHost+'/v1/projects/'+project+'/locations/global/services/aiplatform.googleapis.com/quotaInfos';
 try{
  const headers=await googleAuthHeaders(env,{fetcher,requireOAuth:true});
  const items=[];
  let pageToken;
  do{
   const url=new URL(source);
   url.searchParams.set('pageSize','100');
   if(pageToken)url.searchParams.set('pageToken',pageToken);
   const response=await fetcher(url,{headers,redirect:'error',signal:AbortSignal.timeout(9000)});
   if(!response.ok)return {status:'http_'+response.status,values:new Map(),source};
   const payload=JSON.parse(await limitedGoogleBody(response,1024*1024));
   if(!Array.isArray(payload.quotaInfos)&&payload.quotaInfos!==undefined)throw new Error('Malformed quotas');
   items.push(...(payload.quotaInfos??[]));
   if(items.length>1000)throw new Error('Quota response exceeded the snapshot limit');
   if(payload.nextPageToken&&payload.nextPageToken===pageToken)throw new Error('Repeated quota page');
   pageToken=payload.nextPageToken;
  }while(pageToken);
  return {status:'read',values:accountQuotaRows(items),source};
 }catch{
  return {status:'unavailable',values:new Map(),source};
 }
}

export function buildGoogleQuotaSnapshot(buckets,account,doc,observed){
 const byModel=Object.create(null);
 for(const bucket of buckets){
  for(const route of bucket.suppliers.Google){
   const model=route.request_model_id;
   const base=model==='gemini-embedding-001'?'gemini-embedding':model;
   const actual=account.values.get(model)??account.values.get(base);
   const documented=doc.get(base);
   if(actual||documented){
    const rpm=actual?.rpm??documented?.rpm;
    const input_tpm=actual?.input_tpm??documented?.input_tpm;
    byModel[model]={kind:'fixed',scope:'project_model',location:mode,
     ...(rpm===undefined?{}:{rpm,rpm_source:actual?.rpm!==undefined?account.source:docsURL}),
     ...(input_tpm===undefined?{}:{input_tpm,input_tpm_source:actual?.input_tpm!==undefined?account.source:docsURL})};
   }else if(route.upstream==='google'&&/^gemini-[\d.]+-(?:pro|flash|flash-lite)(?:-preview)?$/.test(model)){
    byModel[model]={kind:'dynamic_standard_paygo',location:mode,source:paygoURL};
   }else{
    byModel[model]={kind:'unknown',location:mode};
   }
  }
 }
 return {observed_ms:observed,supplier:'Google',project_number:account.source?.split('/')[5]??null,account_status:account.status,by_model:byModel};
}

export async function refreshGoogleQuotas(env,scheduledTime,fetcher=fetch,trigger='scheduled'){
 const row=await env.DB.prepare('SELECT catalog_json FROM atheria_inference_catalog WHERE singleton=1').first();
 if(!row)throw new Error('Google quota poll needs a published model roster');
 const buckets=JSON.parse(row.catalog_json);
 if(!Array.isArray(buckets))throw new Error('Google quota poll requires the original manifest format');
 const [documentation,account]=await Promise.all([
  (async()=>{
   try{
    const response=await fetcher(docsURL,{headers:{Accept:'text/markdown', 'User-Agent':'AtheriaQuotaPoll/1.0'},redirect:'follow',signal:AbortSignal.timeout(12000)});
    if(!response.ok)return {doc:new Map(),status:'http_'+response.status};
    if(response.url&&!['docs.cloud.google.com','cloud.google.com'].includes(new URL(response.url).hostname))
     return {doc:new Map(),status:'unexpected_host'};
    const doc=parseGoogleQuotaDoc(await limitedGoogleBody(response,256*1024));
    return {doc,status:doc.size?'read':'unrecognized_markdown'};
   }catch{return {doc:new Map(),status:'transport_failed'};}
  })(),
  fetchAccount(env,fetcher),
 ]);
 if(!documentation.doc.size&&!account.values.size)
  throw new Error('google_quota_docs_'+documentation.status+'_account_'+account.status);
 const doc=documentation.doc;
 const snapshot={...buildGoogleQuotaSnapshot(buckets,account,doc,scheduledTime),trigger};
 await env.DB.prepare(`INSERT INTO atheria_supplier_quotas(supplier,observed_ms,payload) VALUES('Google',?,?)
  ON CONFLICT(supplier) DO UPDATE SET observed_ms=excluded.observed_ms,payload=excluded.payload
  WHERE excluded.observed_ms>atheria_supplier_quotas.observed_ms`).bind(scheduledTime,JSON.stringify(snapshot)).run();
 return snapshot;
}

export async function readGoogleQuotas(db){
 const row=await db.prepare("SELECT payload FROM atheria_supplier_quotas WHERE supplier='Google'").first();
 return row?JSON.parse(row.payload):null;
}
