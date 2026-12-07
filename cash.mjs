import {createPublicKey, verify} from "node:crypto";

const issuer = new Set(["https://accounts.google.com", "accounts.google.com"]);
const googleSigningKey = signingKeys("https://www.googleapis.com/oauth2/v3/certs", "RS256");
const iapSigningKey = signingKeys("https://www.gstatic.com/iap/verify/public_key-jwk", "ES256");

function signingKeys(url, algorithm) {
  let cache = {keys: new Map(), expires: 0};
  let pending;
  return async id => {
    if (Date.now() >= cache.expires || !cache.keys.has(id)) {
      pending ??= (async () => {
        const response = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(5000)});
        if (!response.ok) throw new Error("Google signing keys unavailable");
        const {keys} = await response.json();
        const age = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] ?? 60);
        cache = {
          expires: Date.now() + Math.min(3600, age) * 1000,
          keys: new Map(keys.filter(key => key.alg === algorithm && key.use === "sig")
            .map(key => [key.kid, createPublicKey({key, format: "jwk"})])),
        };
      })().finally(() => { pending = undefined; });
      await pending;
    }
    return cache.keys.get(id);
  };
}

export async function googleIdentity(authorization, {audience, subject, verifiedEmail = false}) {
  if (!audience || !subject || typeof authorization !== "string" || authorization.length > 8192) return false;
  const jwt = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization);
  if (!jwt) return false;
  try {
    const [, encodedHeader, payload, signature] = jwt;
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url"));
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== "RS256" || !issuer.has(claims.iss) || claims.aud !== audience ||
        claims.sub !== subject || (verifiedEmail && claims.email_verified !== true) ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now) return false;
    const key = await googleSigningKey(header.kid);
    return !!key && verify("RSA-SHA256", Buffer.from(encodedHeader + "." + payload), key,
                           Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export async function iapServiceIdentity(assertion, {audience, email}) {
  if (!audience || !email || typeof assertion !== "string" || assertion.length > 8192) return false;
  const jwt = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(assertion);
  if (!jwt) return false;
  try {
    const [, encodedHeader, payload, signature] = jwt;
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url"));
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== "ES256" || claims.iss !== "https://cloud.google.com/iap" ||
        claims.aud !== audience || ![email, "serviceAccount:" + email].includes(claims.email) ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp - claims.iat > 660) return false;
    const key = await iapSigningKey(header.kid);
    return !!key && verify("SHA256", Buffer.from(encodedHeader + "." + payload),
                           {key, dsaEncoding: "ieee-p1363"}, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export async function cashBalance() {
  const key = process.env.FINANCE_STRIPE_KEY;
  if (!key) return null;
  const response = await fetch("https://api.stripe.com/v1/balance", {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(7000),
    headers: {Authorization: "Bearer " + key.trim()},
  });
  if (!response.ok) throw new Error("Stripe balance unavailable");
  const balance = await response.json();
  if (balance.object !== "balance" || balance.livemode !== true ||
      !Array.isArray(balance.available) || !Array.isArray(balance.pending)) {
    throw new Error("Stripe did not return a live cash balance");
  }
  return balance;
}
