import {FinanceStorage} from "./finance-storage.mjs";
import {authorized, handleFinance} from "./legacy-finance/finance.js";
import {validateManifest} from "./legacy-finance/supplier-manifest.js";
import {liteLLMPrefix} from "./legacy-finance/webview-bridge.js";
import {isEmbeddedLiteLLM, liteLLMTransportHeaders, waitForEmbeddedLiteLLM} from "./litellm-transport.mjs";

const origin = () => new URL(process.env.LITELLM_ORIGIN);
const previousOrigin = process.env.LITELLM_PREVIOUS_UI_ORIGIN;

async function upstream(request) {
  const incoming = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of ["host", "connection", "content-length", "transfer-encoding", "x-serverless-authorization"]) {
    headers.delete(name);
  }
  const base = origin();
  if (isEmbeddedLiteLLM(base) && request.method === "GET" && incoming.pathname === liteLLMPrefix + "/health/readiness") {
    const ready = await waitForEmbeddedLiteLLM(base, 58_000);
    return Response.json({db: ready ? "connected" : "unavailable"}, {status: ready ? 200 : 503});
  }
  await liteLLMTransportHeaders(base, headers);
  const method = request.method;
  const target = new URL(incoming.pathname + incoming.search, base);
  const response = await fetch(target, {
    method, headers, redirect: "manual", signal: AbortSignal.timeout(70_000),
    ...(!["GET", "HEAD"].includes(method) ? {body: request.body, duplex: "half"} : {}),
  });
  const output = new Headers(response.headers);
  output.delete("content-encoding");
  output.delete("content-length");
  const location = output.get("Location");
  if (location) {
    const redirect = new URL(location, target);
    if ([base.origin, incoming.origin, previousOrigin].includes(redirect.origin) &&
        (redirect.pathname === liteLLMPrefix || redirect.pathname.startsWith(liteLLMPrefix + "/"))) {
      output.set("Location", incoming.origin + redirect.pathname + redirect.search + redirect.hash);
    }
  }
  if (previousOrigin && output.get("content-type")?.includes("application/json") &&
      (incoming.pathname.includes(".well-known/") || incoming.pathname.endsWith("/get/ui_settings"))) {
    return new Response((await response.text()).replaceAll(previousOrigin, incoming.origin),
                        {status: response.status, headers: output});
  }
  return new Response(response.body, {status: response.status, headers: output});
}

async function uiSession(request) {
  const incoming = new URL(request.url);
  const username = process.env.LITELLM_BROWSER_USERNAME;
  const password = process.env.FINANCE_CONTROL_KEY;
  if (!username || !password) return null;
  const response = await upstream(new Request(incoming.origin + liteLLMPrefix + "/v2/login", {
    method: "POST",
    headers: {"Content-Type": "application/json", Origin: incoming.origin},
    body: JSON.stringify({username, password}),
  }));
  const cookie = response.headers.getSetCookie().find(value => value.startsWith("token="));
  await response.body?.cancel();
  if (!response.ok || !cookie) return null;
  const fields = cookie.split(";").map(item => item.trim())
    .filter(item => !/^(Domain=|Path=|Secure$|SameSite=)/i.test(item));
  return new Response(null, {
    status: 303,
    headers: {
      Location: liteLLMPrefix + "/ui/?login=success",
      "Cache-Control": "no-store",
      "Set-Cookie": [...fields, "Path=" + liteLLMPrefix + "/", "Secure", "SameSite=Strict"].join("; "),
    },
  });
}

const safe = new Set(["POST:/finance/api/logout", "POST:/finance/api/login"]);

export function originalFinance(catalog) {
  const DB = new FinanceStorage(process.env.CATALOG_BUCKET, process.env.FINANCE_STATE_OBJECT);
  const env = {
    ...process.env, DB, STRIPE_SECRET_KEY: process.env.FINANCE_STRIPE_KEY,
    LITELLM_SERVICE: {fetch: upstream},
    READ_HOSTED_MANIFEST: async () => {
      const {client} = await catalog.current();
      const summary = validateManifest(client);
      if (!summary) throw Error("Hosted catalog does not match the Finance schema");
      return {...summary, published_ms: client.started_ms};
    },
  };
  return async request => {
    const url = new URL(request.url);
    const path = url.pathname;
    const ui = path === liteLLMPrefix + "/ui" || path.startsWith(liteLLMPrefix + "/ui/");
    const browser = request.headers.get("Accept")?.includes("text/html");
    const token = /(?:^|;\s*)token=([^;]+)/.test(request.headers.get("Cookie") ?? "");
    const loginPage = /\/ui\/login\/?$/.test(path);
    if (env.LITELLM_BROWSER_USERNAME && ui && browser && request.method === "GET" &&
        (!token || loginPage) && await authorized(request, env)) {
      const started = await uiSession(request).catch(() => null);
      if (started) return started;
      return new Response("LiteLLM couldn’t start its session. Reload the Inference tab to retry.", {
        status: 503, headers: {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"},
      });
    }
    if (!["GET", "HEAD"].includes(request.method) && !safe.has(request.method + ":" + path) &&
        path.startsWith(liteLLMPrefix + "/") && request.headers.get("Origin") !== url.origin) {
      return Response.json({error: "same_origin_required"}, {status: 403});
    }
    const response = await handleFinance(request, env);
    if (path === "/finance/api/logout" && response.ok) {
      response.headers.append("Set-Cookie", "token=; Path=" + liteLLMPrefix + "/; Secure; SameSite=Strict; Max-Age=0");
    }
    return response;
  };
}
