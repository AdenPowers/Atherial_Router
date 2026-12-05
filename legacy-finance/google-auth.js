// Server-only service-account authentication for Google's managed model APIs.
// https://developers.google.com/identity/protocols/oauth2/service-account
const tokenCache = new Map();
const encoder = new TextEncoder();
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function jsonPart(value) { return base64url(encoder.encode(JSON.stringify(value))); }

export async function googleAccessToken(serviceAccountJSON, {fetcher = fetch, now = Date.now()} = {}) {
  if (typeof serviceAccountJSON !== 'string' || serviceAccountJSON.length > 32768) {
    throw new Error('google_server_credential_required');
  }
  let account;
  try { account = JSON.parse(serviceAccountJSON); } catch { throw new Error('google_server_credential_required'); }
  if (account.type !== 'service_account' ||
      !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com$/.test(account.client_email || '') ||
      typeof account.private_key !== 'string' ||
      !account.private_key.startsWith('-----BEGIN PRIVATE KEY-----')) {
    throw new Error('google_server_credential_required');
  }
  const fingerprint = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(serviceAccountJSON))));
  const saved = tokenCache.get(fingerprint);
  if (saved && saved.expiresAt > now + 60000) return saved.token;
  const issuedAt = Math.floor(now / 1000);
  const signingInput = jsonPart({alg:'RS256', typ:'JWT'}) + '.' + jsonPart({
    iss:account.client_email,
    scope:'https://www.googleapis.com/auth/cloud-platform',
    aud:TOKEN_URL,
    iat:issuedAt,
    exp:issuedAt + 3600,
  });
  const pem = account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  let key;
  try {
    key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
      {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['sign']);
  } catch { throw new Error('google_server_credential_required'); }
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(signingInput));
  const assertion = signingInput + '.' + base64url(new Uint8Array(signature));
  const response = await fetcher(TOKEN_URL, {
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion}).toString(),
  });
  if (!response.ok) throw new Error('google_authentication_failed');
  let value;
  try { value = await response.json(); } catch { throw new Error('google_authentication_failed'); }
  if (value.token_type !== 'Bearer' || typeof value.access_token !== 'string' ||
      !/^\S{10,4096}$/.test(value.access_token) || !Number.isSafeInteger(value.expires_in) ||
      value.expires_in <= 60 || value.expires_in > 3600) throw new Error('google_authentication_failed');
  for (const [id, entry] of tokenCache) if (entry.expiresAt <= now) tokenCache.delete(id);
  tokenCache.set(fingerprint, {token:value.access_token, expiresAt:now + value.expires_in * 1000});
  return value.access_token;
}
