import {createHash} from "node:crypto";
import {Problem} from "./catalog.mjs";
import {isEmbeddedLiteLLM, waitForEmbeddedLiteLLM} from "./litellm-transport.mjs";

const suppliers = {
  OpenRouter: {provider: "openrouter", credentials: {api_key: "os.environ/OPENROUTER_API_KEY"}},
  Cloudflare: {provider: "cloudflare", credentials: {
    api_key: "os.environ/CLOUDFLARE_API_TOKEN",
    api_base: "os.environ/CLOUDFLARE_WORKERS_AI_BASE",
  }},
  GCP: {provider: "vertex_ai", credentials: {}},
};
const batchSize = 32;
const sha256 = input => createHash("sha256").update(input).digest("hex");

export function registryDeployment(row, settings) {
  const supplier = Object.hasOwn(suppliers, row.supplier) ? suppliers[row.supplier] : null;
  const {id, request_model_id: sourceId} = row;
  if (!supplier || typeof sourceId !== "string" || !sourceId ||
      id !== row.supplier.toLowerCase() + ":" + sourceId) {
    throw new Problem(422, "invalid_supplier_model");
  }
  // LiteLLM needs its provider prefix and, for Vertex, the model portion of the resource.
  // The source ID and complete catalog row are retained separately.
  const providerModel = row.supplier === "GCP"
    ? sourceId.replace(/^publishers\/[^/]+\/models\//, "").replace(/@default$/, "")
    : sourceId;
  const parent = supplier.provider + "/";
  const configured = row.router?.model;
  const model = configured?.startsWith(parent) ? configured : parent + providerModel;
  const resolvedSettings = row.settings_schema?.$ref_schema
    ? settings[row.settings_schema.$ref_schema] : row.settings_schema;
  const definition = {
    model_name: id,
    litellm_params: {model, ...supplier.credentials},
    model_info: {
      ...row.router?.model_info,
      id: sha256(id).slice(0, 32),
      mode: row.router?.mode,
      atheria_catalog_id: id,
      atheria_supplier: row.supplier,
      atheria_source_model: row,
      atheria_settings_schema: resolvedSettings,
      atheria_invocation_verified: row.contract?.execution_confirmed === true,
    },
  };
  definition.model_info.atheria_definition_sha256 = sha256(JSON.stringify(definition));
  return definition;
}

async function manage(operation, payload, count, runId, offset) {
  const start = Date.now();
  const base = new URL(process.env.LITELLM_ORIGIN);
  if (!isEmbeddedLiteLLM(base) || !await waitForEmbeddedLiteLLM(base)) {
    throw new Problem(503, "litellm_not_ready_for_registry");
  }
  const response = await fetch("http://127.0.0.1:4001/" + operation, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(55_000 - (Date.now() - start)),
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || result.confirmed !== count) {
    console.error("LiteLLM registry check failed", operation, runId, offset, result.error, result.failures);
    throw new Problem(503, "litellm_registry_incomplete");
  }
}

export async function reconcileRegistry(manifest, offset, audit = false) {
  const settings = manifest.operation_settings ?? {};
  if (audit) {
    const expected = manifest.models.map(row => {
      const entry = registryDeployment(row, settings);
      return [entry.model_name, entry.model_info.atheria_definition_sha256];
    });
    await manage("audit", expected, manifest.model_count, manifest.run_id, null);
    return {run_id: manifest.run_id, confirmed: manifest.model_count};
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > manifest.model_count || offset % batchSize !== 0) {
    throw new Problem(400, "invalid_registry_offset");
  }
  const batch = manifest.models.slice(offset, offset + batchSize)
    .map(row => registryDeployment(row, settings));
  await manage("reconcile", batch, batch.length, manifest.run_id, offset);
  const next = offset + batch.length;
  return {
    run_id: manifest.run_id, confirmed: batch.length, total: manifest.model_count,
    next: next < manifest.model_count ? next : null,
  };
}
