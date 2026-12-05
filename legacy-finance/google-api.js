import {googleAccessToken} from './google-auth.js';
// Google model API transport. Project and credentials are server configuration.
// Financial admission is enforced by google-gateway.js before any inference.
// Production OAuth may be supplied through a named server-only credential.
const PUBLISHERS = new Set(['google','anthropic','mistralai','meta','xai','openai','deepseek-ai','zai-org','ai21']);
const METHODS = new Set(['countTokens','generateContent','predict','predictLongRunning','rawPredict','fetchPredictOperation']);

export function googleEndpoint(env, route) {
  const project=env.GOOGLE_CLOUD_PROJECT, location=route.location || env.GOOGLE_CLOUD_LOCATION || 'global';
  if (!/^[a-z][a-z0-9-]{3,62}$/.test(project || '')) throw new Error('google_project_required');
  if (location!=='global' && !/^[a-z]+-[a-z]+[0-9]$/.test(location)) throw new Error('invalid_google_location');
  const match=/^publishers\/([a-z0-9-]+)\/models\/([A-Za-z0-9._-]+)(?:@([A-Za-z0-9._-]+))?$/.exec(route.resource || '');
  if (!match || !PUBLISHERS.has(match[1]) || !METHODS.has(route.method)) throw new Error('invalid_google_route');
  const host=location==='global'?'aiplatform.googleapis.com':location+'-aiplatform.googleapis.com';
  return `https://${host}/v1/projects/${project}/locations/${location}/${route.resource}:${route.method}`;
}


export async function googleAuthHeaders(env,{fetcher=fetch,requireOAuth=false}={}) {
  const binding=env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const credential=typeof binding==='string'?binding:binding&&typeof binding.get==='function'?await binding.get():null;
  if(credential)return {Authorization:'Bearer '+await googleAccessToken(credential,{fetcher})};
  if(requireOAuth)throw new Error('production_google_identity_required');
  const keyBinding=env.GOOGLE_API_KEY;
  const key=typeof keyBinding==='string'?keyBinding:keyBinding&&typeof keyBinding.get==='function'?await keyBinding.get():null;
  if(typeof key!=='string'||!/^\S{10,8192}$/.test(key))throw new Error('google_secret_required');
  return {'x-goog-api-key':key};
}
export async function limitedGoogleBody(response,limit=32*1024*1024){
  const reader=response.body?.getReader();if(!reader)throw new Error('invalid_google_response');
  const chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
    if(size>limit)throw new Error('google_output_too_large');chunks.push(value);}}
  catch(error){await reader.cancel();throw error;}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

export async function googleApiCall(env, route, payload, fetcher=fetch) {
  const url=googleEndpoint(env,route);
  const auth=await googleAuthHeaders(env,{fetcher});
  if (!payload || typeof payload!=='object' || Array.isArray(payload)) throw new Error('google_payload_required');
  const body=JSON.stringify(payload);
  if (new TextEncoder().encode(body).byteLength>8*1024*1024) throw new Error('google_payload_too_large');
  const response=await fetcher(url,{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(120000),
    headers:{...auth,'Content-Type':'application/json'},body,
  });
  if (!response.ok) {
    const error=new Error('google_request_failed');
    error.status=response.status;
    // A failed/ambiguous inference request must not be retried automatically.
    error.retryInference=false;
    throw error;
  }
  const raw=await limitedGoogleBody(response);
  let data;try {data=JSON.parse(raw);} catch {throw new Error('invalid_google_response');}
  if (!data || typeof data!=='object' || data.error) throw new Error('invalid_google_response');
  return data;
}

export async function googleConnectionStatus(env, fetcher=fetch) {
  const value=await googleApiCall(env,{resource:'publishers/google/models/gemini-3.8-flash',method:'countTokens'},
    {contents:[{role:'user',parts:[{text:'Atheria connection verification'}]}]},fetcher);
  if (!Number.isSafeInteger(value.totalTokens) || value.totalTokens<0) throw new Error('invalid_google_response');
  return {connected:true,project:env.GOOGLE_CLOUD_PROJECT,location:env.GOOGLE_CLOUD_LOCATION || 'global',
    verification:'uncharged_count_tokens',total_tokens:value.totalTokens,paid_inference_called:false,
    checked_at:new Date().toISOString()};
}
