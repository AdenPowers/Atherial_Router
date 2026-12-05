const model = 'atheria-capacity-probe';
const expected = 'Atheria synthetic capacity check';
const limit = 2;
const table = 'atheria_litellm_capacity_probe';
const claimDuration = 150_000;
const rateWindow = 65_000;

export async function readCapacityProbe(env) {
 const row = await env.DB.prepare(
  `SELECT available_ms,result FROM ${table} WHERE singleton=1`,
 ).first();
 return {
  configured: typeof env.LITELLM_CAPACITY_PROBE_KEY === 'string' && env.LITELLM_CAPACITY_PROBE_KEY.length > 16,
  limit,
  retry_after: Math.max(0,Math.ceil(((row?.available_ms??0)-Date.now())/1000)),
  last_test: row?.result ? JSON.parse(row.result) : null,
 };
}

export async function runCapacityProbe(env, send) {
 if (typeof env.LITELLM_CAPACITY_PROBE_KEY !== 'string' || env.LITELLM_CAPACITY_PROBE_KEY.length <= 16) {
  return {status:503,error:'capacity_probe_not_configured'};
 }
 const claim = crypto.randomUUID();
 const now = Date.now();
 const lock = await env.DB.prepare(`
  INSERT INTO ${table} (singleton,claim,available_ms) VALUES (1,?,?)
  ON CONFLICT(singleton) DO UPDATE SET claim=excluded.claim,available_ms=excluded.available_ms
  WHERE available_ms<=?
 `).bind(claim,now+claimDuration,now).run();
 if (lock.meta.changes !== 1) return {status:429,error:'capacity_probe_cooling_down'};

 const samples = [];
 const started = Date.now();
 const body = JSON.stringify({model,messages:[{role:'user',content:'Capacity check'}],max_tokens:8,stream:false});
 try {
  for (let attempt=0;attempt<=limit;attempt++) {
   const begin=Date.now();
   let response;
   try {response=await send(body,env.LITELLM_CAPACITY_PROBE_KEY);}
   catch {samples.push({status:0,latency_ms:Date.now()-begin});break;}
   const value=await response.json().catch(()=>null);
   const synthetic=response.ok&&value?.choices?.[0]?.message?.content===expected;
   const throttled=response.status===429&&/rate_limit|throttling/i.test(value?.error?.type??'');
   samples.push({status:response.status,latency_ms:Date.now()-begin,synthetic,throttled});
   if (attempt<limit&&!synthetic) break;
  }
 } finally {
  const completed=Date.now();
  const accepted=samples.filter(sample=>sample.synthetic).length;
  const throttled=samples.filter(sample=>sample.throttled).length;
  const result={completed_at:new Date(completed).toISOString(),duration_ms:completed-started,
   accepted,throttled,passed:accepted===limit&&throttled===1,samples};
  await env.DB.prepare(`UPDATE ${table} SET claim='',available_ms=?,result=? WHERE singleton=1 AND claim=?`)
   .bind(completed+rateWindow,JSON.stringify(result),claim).run();
 }
 return {status:200};
}
