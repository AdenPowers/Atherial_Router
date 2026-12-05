import {isLiteLLMPath} from './webview-bridge.js';

const encoder = new TextEncoder();
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const tokenCache = new Map();

function encode64(value) {
 return btoa(String.fromCharCode(...value)).replace(/=+$/,'').replaceAll('+','-').replaceAll('/','_');
}

function tokenPayload(value) {
 const encoded = value.split('.')[1];
 if (!encoded) throw new Error('cloud_run_invalid_token');
 const base64 = encoded.replaceAll('-','+').replaceAll('_','/');
 try {return JSON.parse(atob(base64.padEnd(Math.ceil(base64.length/4)*4,'=')));}
 catch {throw new Error('cloud_run_token_decode_failed');}
}

async function issueIdToken(origin, raw, fetcher, now) {
 let account;
 try {account=JSON.parse(raw);}
 catch {throw new Error('cloud_run_invoker_json_invalid');}
 if(account.type!=='service_account'||!account.client_email?.startsWith('atherial-litellm-invoker@')||!account.private_key) throw new Error('cloud_run_invoker_required');
 const cacheKey=origin+':'+account.private_key_id;
 const saved=tokenCache.get(cacheKey);
 if(saved&&saved.expiresAt>now+60000) return saved.token;
 const issuedAt=Math.floor(now/1000);
 const header={alg:'RS256',typ:'JWT',kid:account.private_key_id};
 const payload={iss:account.client_email,aud:tokenEndpoint,iat:issuedAt,exp:issuedAt+3600,target_audience:origin};
 const signing=[header,payload].map(value=>encode64(encoder.encode(JSON.stringify(value)))).join('.');
 let signature;
 try {
  const pem=account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,'');
  const key=await crypto.subtle.importKey('pkcs8',Uint8Array.from(atob(pem),c=>c.charCodeAt(0)),
   {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
  signature=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,encoder.encode(signing));
 } catch {throw new Error('cloud_run_invoker_key_unusable');}
 let response;
 try {
  response=await fetcher(tokenEndpoint,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(12000),
   headers:{'Content-Type':'application/x-www-form-urlencoded'},
   body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion:signing+'.'+encode64(new Uint8Array(signature))}).toString(),
  });
 } catch {throw new Error('cloud_run_token_endpoint_unreachable');}
 if(!response.ok) throw new Error('cloud_run_authentication_failed');
 let token;
 try {({id_token:token}=await response.json());}
 catch {throw new Error('cloud_run_oauth_response_invalid');}
 if(typeof token!=='string') throw new Error('cloud_run_invalid_token');
 const claims=tokenPayload(token);
 if(claims.aud!==origin||!Number.isSafeInteger(claims.exp)||claims.exp<=issuedAt+60) throw new Error('cloud_run_invalid_token');
 tokenCache.clear();
 tokenCache.set(cacheKey,{token,expiresAt:claims.exp*1000});
 return token;
}

export function cloudRunBackend(env,fetcher=fetch) {
 const origin=env.LITELLM_CLOUD_RUN_ORIGIN;
 const secret=env.LITELLM_CLOUD_RUN_CREDENTIALS;
 if(typeof secret!=='string'||!/^https:\/\/atherial-litellm-[a-z0-9.-]+\.run\.app$/.test(origin??'')) return null;
 return {async fetch(request){
  const original=new URL(request.url);
  if(!isLiteLLMPath(original.pathname)) return new Response(null,{status:404});
  const headers=new Headers(request.headers);
  headers.delete('Host');
  try {
   headers.set('X-Serverless-Authorization','Bearer '+await issueIdToken(origin,secret,fetcher,Date.now()));
  } catch(error) {
   return Response.json({error:/^cloud_run_[a-z_]+$/.test(error?.message)?error.message:'cloud_run_identity_unavailable'},{status:503});
  }
  const target=origin+original.pathname+original.search;
  let result;
  try {result=await fetcher(target,{method:request.method,headers,body:request.body??undefined,redirect:'manual'});}
  catch {return Response.json({error:'cloud_run_backend_unavailable'},{status:503});}
  const location=result.headers.get('Location');
  if(!location) return result;
  const redirect=new URL(location,target);
  if(redirect.origin!==origin||!isLiteLLMPath(redirect.pathname)) return result;
  const updated=new Headers(result.headers);
  updated.set('Location',original.origin+redirect.pathname+redirect.search+redirect.hash);
  return new Response(result.body,{status:result.status,statusText:result.statusText,headers:updated});
 }};
}
