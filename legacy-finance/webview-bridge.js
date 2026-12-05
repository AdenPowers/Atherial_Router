export const liteLLMPrefix = '/finance/inference/litellm';

export function isLiteLLMPath(path) {
 return path === liteLLMPrefix || path.startsWith(liteLLMPrefix+'/');
}

export async function forwardLiteLLM(request, backend) {
 const url = new URL(request.url);
 if (!isLiteLLMPath(url.pathname) || /%(?:2f|5c|25)|\\/i.test(url.pathname)) {
  return Response.json({error:'invalid_litellm_path'},{status:400});
 }
 if (!['GET','HEAD'].includes(request.method) && request.headers.get('Origin') !== url.origin) {
  return Response.json({error:'same_origin_required'},{status:403});
 }
 if (!backend) return Response.json({error:'litellm_host_not_configured'},{status:503});

 const outgoing = new Headers(request.headers);
 for (const name of ['CF-Access-Jwt-Assertion','Proxy-Authorization','Forwarded','X-Forwarded-Host','X-Forwarded-Proto']) {
  outgoing.delete(name);
 }
 const cookies = (outgoing.get('Cookie')||'').split(';').map(cookie=>cookie.trim());
 const uiCookies = cookies.filter(cookie=>cookie.startsWith('token=')||cookie.startsWith('litellm_'));
 if (uiCookies.length) outgoing.set('Cookie',uiCookies.join('; '));
 else outgoing.delete('Cookie');
 outgoing.set('X-Forwarded-Host',url.host);
 outgoing.set('X-Forwarded-Proto','https');
 const response = await backend.fetch(new Request(request,{headers:outgoing,redirect:'manual'}));
 const headers = new Headers(response.headers);
 const location = headers.get('Location');
 if (location) {
  const target = new URL(location,url);
  if (target.origin !== url.origin || !isLiteLLMPath(target.pathname)) {
   return Response.json({error:'unexpected_litellm_redirect'},{status:502});
  }
 }
 const setCookies = typeof headers.getSetCookie === 'function'
  ? headers.getSetCookie()
  : headers.getAll('Set-Cookie');
 headers.delete('Set-Cookie');
 for (const cookie of setCookies) {
  const [nameValue,...attributes] = cookie.split(';');
  if (!nameValue.startsWith('token=')&&!nameValue.startsWith('litellm_')) continue;
  const kept=attributes.map(attr=>attr.trim()).filter(attr=>!/^(?:path=|domain=|secure$)/i.test(attr));
  headers.append('Set-Cookie',[nameValue,...kept,'Path='+liteLLMPrefix+'/', 'Secure'].join('; '));
 }
 headers.set('Cache-Control','no-store');
 if (headers.get('Content-Type')?.includes('text/html') &&
     (url.pathname===liteLLMPrefix+'/ui'||url.pathname.startsWith(liteLLMPrefix+'/ui/'))) {
  const oldPolicy = headers.get('Content-Security-Policy')||'';
  const directives = oldPolicy.split(';').map(directive=>directive.trim())
   .filter(directive=>directive&&!/^frame-ancestors\b/i.test(directive));
  headers.set('Content-Security-Policy',[...directives,"frame-ancestors 'self'"].join('; '));
  headers.set('X-Frame-Options','SAMEORIGIN');
 }
 return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
