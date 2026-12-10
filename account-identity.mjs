import {createPublicKey, createHash, verify} from "node:crypto";
import {Problem} from "./catalog.mjs";

const hug = "https://huggingface.co";
const certs = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
let cachedKeys;
let loading;

const fail = (status, code) => { throw new Problem(status, code); };
const publicName = /^[a-zA-Z0-9_-]{1,64}$/;
const project = () => process.env.ATHERIA_IDENTITY_PROJECT;
const projectIssuer = () => "https://securetoken.google.com/" + project();

function tokenValue(header) {
  const token = /^Bearer ([^\s]{10,8192})$/.exec(header ?? "")?.[1];
  if (!token) fail(401, "account_login_required");
  return token;
}

async function googleKey(keyId, fetcher, now) {
  if (!cachedKeys || cachedKeys.until <= now) {
    loading ??= (async () => {
      const result = await fetcher(certs, {redirect: "error", signal: AbortSignal.timeout(5000)});
      if (!result.ok) fail(503, "identity_verification_unavailable");
      const maxAge = Number(result.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] ?? 60);
      cachedKeys = {until: now + Math.min(86400, maxAge), values: await result.json()};
    })().finally(() => { loading = undefined; });
    await loading;
  }
  return Object.hasOwn(cachedKeys.values, keyId) ? cachedKeys.values[keyId] : undefined;
}

async function identityPlatform(token, fetcher, now) {
  if (!project()) fail(503, "identity_platform_unconfigured");
  const chunks = token.split(".");
  const [head, payload, signature] = chunks;
  let header, claims;
  try {
    if (chunks.length !== 3 || !chunks.every(part => /^[\w-]+$/.test(part))) throw Error();
    header = JSON.parse(Buffer.from(head, "base64url"));
    claims = JSON.parse(Buffer.from(payload, "base64url"));
  } catch {
    fail(401, "invalid_account_identity");
  }
  if (!header || !claims || header.alg !== "RS256" || !/^[a-f0-9]{1,128}$/i.test(header.kid ?? "") ||
      claims.iss !== projectIssuer() || claims.aud !== project() || typeof claims.sub !== "string" ||
      !claims.sub || claims.sub.length > 128 || !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
      !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
      !Number.isSafeInteger(claims.auth_time) || claims.auth_time > now + 30 ||
      claims.firebase?.sign_in_provider === "anonymous") fail(401, "invalid_account_identity");
  const certificate = await googleKey(header.kid, fetcher, now);
  if (!certificate || !verify("RSA-SHA256", Buffer.from(head + "." + payload), createPublicKey(certificate),
    Buffer.from(signature, "base64url"))) fail(401, "invalid_account_identity");
  if (claims.firebase?.sign_in_provider === "password" && claims.email_verified !== true) {
    fail(403, "verified_email_required");
  }
  return {issuer: claims.iss, subject: claims.sub,
    verifiedEmail: claims.email_verified === true && typeof claims.email === "string" ? claims.email : undefined};
}

export async function accountIdentity(header, {fetcher = fetch, now = Math.floor(Date.now() / 1000)} = {}) {
  const token = tokenValue(header);
  // Hugging Face bearer tokens are opaque. Their documented prefix identifies
  // the userinfo flow even if the access token contains a period.
  if (!token.startsWith("hf_")) {
    if (token.includes(".")) return identityPlatform(token, fetcher, now);
    fail(401, "invalid_account_identity");
  }
  const response = await fetcher(hug + "/oauth/userinfo", {
    headers: {Authorization: "Bearer " + token}, redirect: "error", signal: AbortSignal.timeout(6000),
  });
  if ([400, 401, 403, 404].includes(response.status)) fail(401, "hugging_face_authentication_failed");
  if (!response.ok) fail(503, "identity_verification_unavailable");
  const profile = await response.json();
  if (typeof profile.sub !== "string" || !profile.sub || profile.sub.length > 256) {
    fail(401, "hugging_face_identity_required");
  }
  return {issuer: hug, subject: profile.sub,
    name: publicName.test(profile.preferred_username ?? "") ? profile.preferred_username : undefined,
    verifiedEmail: profile.email_verified === true && typeof profile.email === "string" ? profile.email : undefined};
}

export function platformAccountId(identity) {
  return createHash("sha256").update(identity.issuer + "\0" + identity.subject).digest("hex");
}
