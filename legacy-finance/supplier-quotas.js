import {limitedGoogleBody} from './google-api.js';
const cfDocs='https://developers.cloudflare.com/workers-ai/platform/limits/index.md';
const cfPricing='https://developers.cloudflare.com/workers-ai/platform/pricing/index.md';
const cfRoster='https://developers.cloudflare.com/ai/models/index.md';
const cfGateway='https://developers.cloudflare.com/ai-gateway/features/rate-limiting/';
const orDocs='https://openrouter.ai/docs/api_reference/limits.md';
const hfDocs='https://huggingface.co/docs/inference-providers/index';

export function cloudflareLimits(markdown){
 const defaults=new Map(),models=new Map();
 for(const section of markdown.split(/^### /m).slice(1)){
  const name=section.match(/^\[([^\]]+)\]/)?.[1];
  const rpm=section.match(/^- ([\d,]+) requests per minute/m)?.[1];
  if(name&&rpm)defaults.set(name,Number(rpm.replaceAll(',','')));
  for(const row of section.matchAll(/^- \[(@cf\/[^\]]+)\]\([^)]+\) is ([\d,]+) requests per minute/gm)){
   models.set(row[1],Number(row[2].replaceAll(',','')));
  }
 }
 const paid=Object.fromEntries(Array.from(markdown.matchAll(/^\| (Standard Workers AI billing|Prepaid AI Gateway credits) \| ([\d,]+) requests per minute \|/gm),
  row=>[row[1],Number(row[2].replaceAll(',',''))]));
 return {defaults,models,paid};
}

export function cloudflareTasks(markdown, names) {
 const tasks=new Map(),labels=[...names];
 for(const card of markdown.matchAll(/<h3>[^<]+<\/h3>([^\r\n]*?)\]\(https:\/\/developers\.cloudflare\.com\/ai\/models\/(@cf\/[\w.+-]+\/[\w.+-]+)\/\)/g)){
  const best=labels.map(name=>[name,card[1].indexOf(name+' ')]).filter(([,at])=>at>=0&&at<80)
   .sort((a,b)=>a[1]-b[1]||b[0].length-a[0].length)[0];
  if(best)tasks.set(card[2],best[0]);
 }
 return tasks;
}

export function openRouterLimits(markdown){
 const tiers=[...markdown.matchAll(/^\| (Less than \d+|At least \d+) \| ([\d,]+) \| ([\d,]+) \|/gm)];
 if(tiers.length!==2)return null;
 const [lower,higher]=tiers.map(m=>({rpm:Number(m[2].replaceAll(',','')),rpd:Number(m[3].replaceAll(',',''))}));
 if(lower.rpm<=0||higher.rpm!==lower.rpm)return null;
 return {rpm:lower.rpm,rpd_by_tier:{standard:lower.rpd,higher_credit:higher.rpd}};
}

export function otherSupplierSnapshots(buckets,text,prior,now){
 const workers=cloudflareLimits(text.workers);
 const paidLine=text.pricing.split('\n').find(line=>line.includes('models require a paid billing method'));
 const paid=paidLine?new Set(Array.from(paidLine.matchAll(/`(@cf\/[^\s`]+)`/g),m=>m[1])):null;
 const tasks=cloudflareTasks(text.roster,workers.defaults.keys());
 const free=openRouterLimits(text.openrouter);
 const priorByName=Object.fromEntries(prior.map(row=>[row.supplier,row]));
 const snapshots=[];
 for(const supplier of ['Cloudflare','OpenRouter','Hugging Face']){
  const by_model=Object.create(null);
  const hasData=supplier==='Cloudflare'?workers.defaults.size>0&&tasks.size>0&&paid!==null:supplier==='OpenRouter'?!!free:true;
  const previous=priorByName[supplier];
  // Keep the previous valid snapshot if a provider document is temporarily unavailable.
  if(!hasData&&previous)continue;
  for(const bucket of buckets){
   for(const route of bucket.suppliers[supplier]){
    const model=route.request_model_id;
    let limit;
    if(supplier==='Cloudflare'){
     const task=tasks.get(model),defaultRpm=workers.defaults.get(task),modelRpm=workers.models.get(model);
     if(!model.startsWith('@cf/')){
      limit={kind:'gateway_account_or_upstream',scope:'gateway',rpm:null,source:cfGateway};
     }else if(modelRpm){
      limit={kind:'fixed',scope:'model',rpm:modelRpm,source:cfDocs};
     }else if(paid?.has(model)){
      const options={standard:workers.paid['Standard Workers AI billing']??null,unified_gateway:workers.paid['Prepaid AI Gateway credits']??null};
      limit={kind:'account_plan_dependent',scope:'account_model',rpm:null,rpm_by_mode:options,source:cfDocs};
     }else if(defaultRpm&&(task!=='Text Generation'||paid)){
      limit={kind:'documented_default',scope:'task',task,rpm:defaultRpm,source:cfDocs};
     }else limit={kind:'unpublished',scope:'model',rpm:null,source:cfDocs};
    }else if(supplier==='OpenRouter'){
     limit=model.endsWith(':free')&&free?{kind:'shared_free_pool',scope:'account',pool:'openrouter-free',...free,source:orDocs}:
      {kind:model.endsWith(':free')?'unavailable':'upstream_managed',scope:'provider',rpm:null,source:orDocs};
    }else limit={kind:'upstream_managed',scope:'provider',rpm:null,source:hfDocs};
    by_model[model]=limit;
   }
  }
  snapshots.push({supplier,observed_ms:now,source_status:hasData?'documents':'source_unavailable',by_model});
 }
 return snapshots;
}

async function markdown(fetcher,url){
 try{
  const response=await fetcher(url,{headers:{Accept:'text/markdown','User-Agent':'AtheriaQuotaPoll/1.0'},
   redirect:'follow',signal:AbortSignal.timeout(12000)});
  if(!response.ok)return '';
  const hosts=['developers.cloudflare.com','openrouter.ai'];
  if(response.url&&!hosts.includes(new URL(response.url).hostname))return '';
  return await limitedGoogleBody(response,400*1024);
 }catch{return '';}
}

export async function supplierQuotas(db){
 const {results}=await db.prepare("SELECT payload FROM atheria_supplier_quotas WHERE supplier<>'Google'").all();
 return results.map(row=>JSON.parse(row.payload));
}

export async function refreshOtherQuotas(env,now,fetcher=fetch){
 const row=await env.DB.prepare('SELECT catalog_json FROM atheria_inference_catalog WHERE singleton=1').first();
 if(!row)throw Error('No catalog for the supplier quota poll');
 const buckets=JSON.parse(row.catalog_json);
 if(!Array.isArray(buckets))throw Error('Invalid catalog for the supplier quota poll');
 const [workers,pricing,roster,openrouter,prior]=await Promise.all([
  ...[cfDocs,cfPricing,cfRoster,orDocs].map(url=>markdown(fetcher,url)),
  supplierQuotas(env.DB),
 ]);
 const snapshots=otherSupplierSnapshots(buckets,{workers,pricing,roster,openrouter},prior,now);
 for(const snapshot of snapshots){
  await env.DB.prepare(`INSERT INTO atheria_supplier_quotas(supplier,observed_ms,payload) VALUES(?,?,?)
   ON CONFLICT(supplier) DO UPDATE SET observed_ms=excluded.observed_ms,payload=excluded.payload
   WHERE excluded.observed_ms>atheria_supplier_quotas.observed_ms`).bind(snapshot.supplier,now,JSON.stringify(snapshot)).run();
 }
 return await supplierQuotas(env.DB);
}
