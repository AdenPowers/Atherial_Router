import {createPublicKey, verify} from "node:crypto";

const issuer = new Set(["https://accounts.google.com", "accounts.google.com"]);
const keysURL = "https://www.googleapis.com/oauth2/v3/certs";
let googleKeys = {keys: new Map(), expires: 0};
let keysPending;

async function signingKey(id) {
  if (Date.now() >= googleKeys.expires || !googleKeys.keys.has(id)) {
    keysPending ??= (async () => {
      const response = await fetch(keysURL, {redirect: "error", signal: AbortSignal.timeout(5000)});
      if (!response.ok) throw new Error("Google signing keys unavailable");
      const {keys} = await response.json();
      const age = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] ?? 60);
      googleKeys = {
        expires: Date.now() + Math.min(3600, age) * 1000,
        keys: new Map(keys.filter(key => key.alg === "RS256" && key.use === "sig")
          .map(key => [key.kid, createPublicKey({key, format: "jwk"})])),
      };
    })().finally(() => { keysPending = undefined; });
    await keysPending;
  }
  return googleKeys.keys.get(id);
}

export async function cashOperator(authorization) {
  const audience = process.env.FINANCE_OPERATOR_AUDIENCE;
  const subject = process.env.FINANCE_OPERATOR_SUBJECT;
  if (!audience || !subject || typeof authorization !== "string" || authorization.length > 8192) return false;
  const jwt = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization);
  if (!jwt) return false;
  try {
    const [, encodedHeader, payload, signature] = jwt;
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url"));
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== "RS256" || !issuer.has(claims.iss) || claims.aud !== audience ||
        claims.sub !== subject || claims.email_verified !== true ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now) return false;
    const key = await signingKey(header.kid);
    return !!key && verify("RSA-SHA256", Buffer.from(encodedHeader + "." + payload), key,
                           Buffer.from(signature, "base64url"));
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
