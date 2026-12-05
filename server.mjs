import {createServer} from "node:http";
import {cashBalance, cashOperator} from "./cash.mjs";
import {financePage} from "./finance.mjs";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {Catalog, Problem, readJson} from "./catalog.mjs";
import {liteLLMModels, liteLLMReady, managedGoogle, routePlan} from "./routing.mjs";

const catalog = new Catalog({
  bucket: process.env.CATALOG_BUCKET ?? "",
  prefix: process.env.CATALOG_PREFIX ?? "Models/HostedCatalog",
});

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

async function handle(request, response) {
  const {url, method} = request;
  const address = new URL(url, "http://routing.internal");
  if (method === "GET" && ["/finance", "/finance/"].includes(address.pathname)) {
    const query = (address.searchParams.get("q") ?? "").slice(0, 100);
    const operator = await cashOperator(request.headers["x-atheria-operator-identity"]);
    const html = await financePage({catalog, liteLLMReady, liteLLMModels,
                                    cash: operator ? cashBalance : undefined}, query);
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    response.end(html);
    return;
  }
  if (method === "GET" && ["/health", "/healthz"].includes(url)) {
    return json(response, 200, {service: "atherial-routing", status: "running"});
  }
  if (method === "GET" && url === "/internal/litellm/readiness") {
    const ready = await liteLLMReady();
    return json(response, ready ? 200 : 503, {status: ready ? "ready" : "unavailable"});
  }
  if (method === "GET" && url === "/internal/litellm/models") {
    const [release, deployed] = await Promise.all([catalog.current(), liteLLMModels()]);
    const aliases = new Set(deployed);
    const count = [...release.routes.values()].filter(alias => aliases.has(alias)).length;
    return json(response, 200, {run_id: release.client.run_id, registered: count, expected: release.routes.size});
  }
  if (method === "GET" && url === "/app/models/on-demand/current") {
    return json(response, 200, (await catalog.current()).client);
  }
  if (method === "POST" && url === "/internal/catalog/refresh") {
    const {run_id} = await body(request, 4096);
    if (typeof run_id !== "string" || !run_id) throw new Problem(400, "run_id_required");
    const {client, routes} = await catalog.current(true);
    if (run_id !== client.run_id) throw new Problem(409, "catalog_run_changed");
    return json(response, 200, {run_id, model_count: client.model_count, litellm_routes: routes.size});
  }
  if (method === "POST" && url === "/app/inference/plan") {
    const input = await body(request, 1024 * 1024);
    return json(response, 200, routePlan(input, await catalog.current()));
  }
  if (method === "POST" && ["/app/google/invoke", "/app/google/poll"].includes(url)) {
    const input = await body(request, url.endsWith("/poll") ? 4096 : 8 * 1024 * 1024);
    const upstream = await managedGoogle(url, request, input);
    response.writeHead(upstream.status, {"Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
                                        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"});
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
    return;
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
server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
