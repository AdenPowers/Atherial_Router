import {createServer} from "node:http";
import {originalFinance} from "./finance-runtime.mjs";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {Catalog, Problem, readJson} from "./catalog.mjs";
import {googleIdentity, iapServiceIdentity} from "./cash.mjs";
import {Accounts, walletStore} from "./accounts.mjs";
import {meteredChat, probeFreeChat} from "./metered-chat.mjs";
import {reconcileRegistry} from "./registry.mjs";
import {liteLLMModels, liteLLMReady, routePlan} from "./routing.mjs";

const catalog = new Catalog({
  bucket: process.env.CATALOG_BUCKET ?? "",
  prefix: process.env.CATALOG_PREFIX ?? "Models/HostedCatalog",
});
const finance = originalFinance(catalog);
const accounts = new Accounts();
const accountRoutes = new Map([
  ["/app/account", "GET"], ["/app/wallet", "GET"], ["/app/session", "POST"],
  ["/app/customer-session", "POST"], ["/app/account/link", "POST"], ["/app/account/open", "POST"],
]);

function customerAuthorization(request) {
  // API Gateway supplies its own Authorization token to IAP. The account
  // handlers still verify the original customer's credential independently.
  return request.headers["x-forwarded-authorization"] ?? request.headers.authorization;
}

function json(response, code, value) {
  response.writeHead(code, {"Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"});
  response.end(JSON.stringify(value));
}

async function body(request, limit) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new Problem(415, "json_required");
  }
  return readJson(request, limit);
}

async function requireInternalIdentity(request, subjects) {
  const authorization = request.headers["x-atheria-internal-identity"] ?? request.headers.authorization;
  if (await googleIdentity(authorization, {
    audience: process.env.ROUTING_PUBLIC_ORIGIN,
    subject: subjects[0],
  })) return;
  if (subjects[1] && await googleIdentity(authorization, {
    audience: process.env.FINANCE_OPERATOR_AUDIENCE,
    subject: subjects[1],
    verifiedEmail: true,
  })) return;
  throw new Problem(401, "internal_identity_required");
}

async function handle(request, response) {
  const {url, method} = request;
  const address = new URL(url, process.env.ROUTING_PUBLIC_ORIGIN || "https://routing.internal");
  if (address.pathname === "/finance" || address.pathname.startsWith("/finance/")) {
    const incoming = new Request(address, {method, headers: new Headers(request.headers),
      ...(!["GET", "HEAD"].includes(method) ? {body: Readable.toWeb(request), duplex: "half"} : {}),
    });
    const page = await finance(incoming);
    const headers = Object.fromEntries(page.headers);
    const cookies = page.headers.getSetCookie();
    if (cookies.length) headers["set-cookie"] = cookies;
    response.writeHead(page.status, headers);
    if (page.body && method !== "HEAD") await pipeline(Readable.fromWeb(page.body), response);
    else response.end();
    return;
  }
  if (method === "GET" && ["/health", "/healthz"].includes(url)) {
    return json(response, 200, {service: "atherial-routing", status: "running"});
  }
  if (method === "GET" && url === "/internal/litellm/readiness") {
    await requireInternalIdentity(request, [process.env.CATALOG_PUBLISHER_SUBJECT, process.env.FINANCE_OPERATOR_SUBJECT]);
    const ready = await liteLLMReady();
    return json(response, ready ? 200 : 503, {status: ready ? "ready" : "unavailable"});
  }
  if (method === "GET" && url === "/internal/litellm/models") {
    await requireInternalIdentity(request, [process.env.CATALOG_PUBLISHER_SUBJECT, process.env.FINANCE_OPERATOR_SUBJECT]);
    const [release, deployed] = await Promise.all([catalog.current(), liteLLMModels()]);
    const aliases = new Set(deployed);
    const count = [...release.routes.values()].filter(alias => aliases.has(alias)).length;
    return json(response, 200, {run_id: release.client.run_id, registered: count, expected: release.routes.size});
  }
  if (method === "GET" && url === "/app/models/on-demand/current") {
    return json(response, 200, (await catalog.current()).client);
  }
  if (method === "POST" && url === "/internal/catalog/refresh") {
    await requireInternalIdentity(request, [process.env.CATALOG_PUBLISHER_SUBJECT]);
    const {run_id} = await body(request, 4096);
    if (typeof run_id !== "string" || !run_id) throw new Problem(400, "run_id_required");
    const {client, routes} = await catalog.current(true);
    if (run_id !== client.run_id) throw new Problem(409, "catalog_run_changed");
    return json(response, 200, {run_id, model_count: client.model_count, litellm_routes: routes.size});
  }
  if (method === "POST" && url === "/internal/catalog/reconcile") {
    await requireInternalIdentity(request, [process.env.CATALOG_PUBLISHER_SUBJECT]);
    const {run_id, offset, audit} = await body(request, 4096);
    return json(response, 200, await reconcileRegistry(await catalog.pending(run_id), offset, audit === true));
  }
  if (method === "POST" && url === "/internal/catalog/collect") {
    const scheduler = await iapServiceIdentity(request.headers["x-goog-iap-jwt-assertion"], {
      audience: process.env.ROUTING_IAP_ASSERTION_AUDIENCE,
      email: process.env.CATALOG_SCHEDULER_EMAIL,
    });
    if (!scheduler) await requireInternalIdentity(request, [process.env.CATALOG_SCHEDULER_SUBJECT]);
    const origin = process.env.CATALOG_AGGREGATION_ORIGIN;
    const key = process.env.FINANCE_CONTROL_KEY?.trim();
    if (!origin || !key) throw new Problem(503, "catalog_dispatch_unconfigured");
    const target = new URL("/models/catalog/start", origin);
    if (target.protocol !== "https:" || !target.hostname.endsWith(".run.app")) {
      throw new Problem(503, "catalog_dispatch_unconfigured");
    }
    const started = await fetch(target, {
      method: "POST", headers: {"X-CtrlHub-Secret": key},
      redirect: "error", signal: AbortSignal.timeout(25_000),
    });
    const status = started.status;
    const result = await started.json().catch(() => ({}));
    if (status === 409) return json(response, 200, {state: "collection_already_active"});
    if (!started.ok) throw new Problem(502, "aggregation_start_failed");
    return json(response, 200, {state: "collection_accepted", run_id: result.run_id ?? null});
  }
  if (url === "/app/auth/config" && method === "GET") {
    const apiKey = process.env.ATHERIA_IDENTITY_PUBLIC_API_KEY;
    if (!/^AIza[A-Za-z0-9_-]{20,80}$/.test(apiKey ?? "")) throw new Problem(503, "identity_platform_unconfigured");
    return json(response, 200, {project_id: process.env.ATHERIA_IDENTITY_PROJECT, api_key: apiKey});
  }
  if (url === "/.well-known/oauth-cimd" && method === "GET") {
    const origin = process.env.ROUTING_PUBLIC_ORIGIN;
    return json(response, 200, {client_id: origin + url, client_name: "Atheria", client_uri: origin,
      redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none"});
  }
  if (accountRoutes.has(url)) {
    if (method !== accountRoutes.get(url)) throw new Problem(405, "method_not_allowed");
    const input = method === "POST" ? await body(request, 12000) : undefined;
    return json(response, 200, await accounts.handle(url, customerAuthorization(request), input));
  }
  if (url === "/internal/wallet/readiness" && method === "GET") {
    await requireInternalIdentity(request, [process.env.CATALOG_PUBLISHER_SUBJECT, process.env.FINANCE_OPERATOR_SUBJECT]);
    return json(response, 200, await walletStore({action: "health"}));
  }
  if (["/internal/wallet/import", "/internal/wallet/activate"].includes(url) && method === "POST") {
    await requireInternalIdentity(request, [null, process.env.FINANCE_OPERATOR_SUBJECT]);
    const input = await body(request, 16000);
    return json(response, 200, await walletStore({...input, action: url.split("/").at(-1)}));
  }
  if (method === "POST" && url === "/app/inference") {
    const input = await body(request, 64 * 1024);
    const walletCall = await accounts.meter(customerAuthorization(request));
    return json(response, 200, await meteredChat(input, await catalog.current(), {walletCall}));
  }
  if (method === "POST" && url === "/app/inference/plan") {
    const input = await body(request, 1024 * 1024);
    return json(response, 200, routePlan(input, await catalog.current()));
  }
  return json(response, 404, {error: "not_found"});
}

const server = createServer(async (request, response) => {
  try {
    await handle(request, response);
  } catch (error) {
    if (response.headersSent) return response.destroy();
    if (error instanceof Problem) return json(response, error.status, {error: error.message});
    console.error(error.name, error.message);
    json(response, 503, {error: "routing_dependency_unavailable"});
  }
});
server.requestTimeout = 70000;
async function checkStartup() {
  if (process.env.ATHERIA_WALLET_STARTUP_SMOKE !== "1" &&
      process.env.ATHERIA_FREE_SUPPLIER_PROBE !== "1") return;

  async function waitFor(check, limit = 100_000) {
    const deadline = Date.now() + limit;
    while (true) {
      try {
        return await check();
      } catch (error) {
        const warmup = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(error.cause?.code) ||
          (error instanceof Problem && error.message === "litellm_unavailable");
        if (!warmup || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }

  const diagnostic = error => error instanceof Problem ? error.message : error.cause?.code ?? error.name;
  await Promise.all([
    (async () => {
      if (process.env.ATHERIA_WALLET_STARTUP_SMOKE !== "1") return;
      try {
        const result = await waitFor(() => walletStore({action: "smoke"}));
        console.log("Wallet startup check:", result.synthetic_wallet);
      } catch (error) {
        console.warn("Wallet startup check failed:", diagnostic(error));
      }
    })(),
    (async () => {
      if (process.env.ATHERIA_FREE_SUPPLIER_PROBE !== "1") return;
      try {
        await waitFor(async () => {
          if (!await liteLLMReady()) throw new Problem(503, "litellm_unavailable");
        });
        const result = await probeFreeChat();
        console.log("Free supplier check:", result.wholesale_usd_pico, result.meter.provider_response_id,
          result.output.trim().toLowerCase().startsWith("ready"));
      } catch (error) {
        console.warn("Free supplier check failed:", diagnostic(error));
      }
    })(),
  ]);
}
await checkStartup();
server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
