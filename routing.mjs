import {Problem, serviceIdentity} from "./catalog.mjs";

const record = value => typeof value === "object" && value !== null && !Array.isArray(value);
const requestId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function routePlan(body, release) {
  if (!record(body) || typeof body.request_id !== "string" || !requestId.test(body.request_id) ||
      typeof body.model !== "string" || typeof body.operation !== "string" || !record(body.input) ||
      !record(body.settings ?? {}) || Object.keys(body).some(key => !["request_id", "model", "operation", "input", "settings"].includes(key))) {
    throw new Problem(400, "invalid_invocation");
  }
  const model = release.models.get(body.model);
  if (!model) throw new Problem(404, "unknown_model");
  if (!model.tasks?.includes(body.operation)) throw new Problem(422, "unsupported_operation");
  let schema = model.settings_schema ?? {};
  if (schema.$ref_schema) schema = release.client.operation_settings?.[schema.$ref_schema] ?? {};
  for (const [key, value] of Object.entries(body.settings ?? {})) {
    const field = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : null;
    if (!field || !validSetting(value, field)) throw new Problem(422, "unsupported_setting");
  }
  return {
    model: model.id, supplier: model.supplier, operation: body.operation,
    litellm_model: release.routes.get(model.id) ?? null,
    catalog_run: release.client.run_id,
  };
}

function validSetting(value, field) {
  if (field.enum && !field.enum.includes(value)) return false;
  if (field.type === "integer" && !Number.isSafeInteger(value)) return false;
  if (field.type === "number" && !Number.isFinite(value)) return false;
  if (field.type === "boolean" && typeof value !== "boolean") return false;
  if (field.type === "string" && typeof value !== "string") return false;
  return !(value < field.minimum || value > field.maximum);
}

export async function managedGoogle(path, request, body, origin = process.env.BILLING_ORIGIN) {
  if (!origin) throw new Problem(503, "billing_bridge_unconfigured");
  const token = request.headers.authorization;
  if (!token || !/^Bearer [^\s]{10,4096}$/.test(token)) throw new Problem(401, "account_login_required");
  const billing = new URL(origin);
  if (billing.protocol !== "https:") throw new Error("Billing transport must use HTTPS");
  return fetch(new URL(path, billing), {
    method: "POST", redirect: "error",
    headers: {Authorization: token, "Content-Type": "application/json"},
    body: JSON.stringify(body), signal: AbortSignal.timeout(65000),
  });
}

export async function liteLLMReady() {
  const service = process.env.LITELLM_ORIGIN;
  if (!service) throw new Problem(503, "litellm_unconfigured");
  const base = new URL(service);
  if (base.protocol !== "https:") throw new Error("LiteLLM transport must use HTTPS");
  const identity = await serviceIdentity(base.origin);
  const prefix = base.pathname.replace(/\/$/, "");
  const url = new URL(prefix + "/health/readiness", base);
  const headers = {"X-Serverless-Authorization": "Bearer " + identity};
  if (process.env.LITELLM_ROUTER_KEY) headers.Authorization = "Bearer " + process.env.LITELLM_ROUTER_KEY;
  const response = await fetch(url, {headers, redirect: "error", signal: AbortSignal.timeout(7000)});
  await response.body?.cancel();
  return response.ok;
}
