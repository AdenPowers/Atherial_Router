import {serviceIdentity} from "./catalog.mjs";
import {setTimeout as delay} from "node:timers/promises";

export function isEmbeddedLiteLLM(base) {
  return base.protocol === "http:" && base.hostname === "127.0.0.1" && base.port === "4000";
}

export async function liteLLMTransportHeaders(base, headers = new Headers()) {
  if (isEmbeddedLiteLLM(base)) return headers;
  if (base.protocol !== "https:") throw new Error("Invalid LiteLLM transport");
  const audience = process.env.LITELLM_IAM_AUDIENCE || base.origin;
  headers.set("X-Serverless-Authorization", "Bearer " + await serviceIdentity(audience));
  return headers;
}

export async function waitForEmbeddedLiteLLM(base, timeout = 42_000) {
  const path = base.pathname.replace(/\/$/, "") + "/health/readiness";
  const deadline = Date.now() + timeout;
  do {
    const response = await fetch(new URL(path, base), {
      redirect: "error", signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    if (response?.ok && (await response.json().catch(() => null))?.db === "connected") return true;
    if (response && !response.bodyUsed) await response.body?.cancel();
    await delay(1200);
  } while (Date.now() < deadline);
  return false;
}
