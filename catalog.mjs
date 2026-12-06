const metadata = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
const metadataHeaders = {"Metadata-Flavor": "Google"};
const sizeLimit = 12 * 1024 * 1024;

export async function readJson(stream, limit = sizeLimit) {
  const chunks = [];
  let bytes = 0;
  // Use the buffered iterator for incoming HTTP requests so a rejected body can still receive a response.
  const source = stream.iterator ? stream.iterator({destroyOnReturn: false}) : stream;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > limit) throw new Problem(413, "body_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Problem(400, "invalid_json");
  }
}

export class Problem extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export async function storageToken() {
  const answer = await fetch(metadata + "/token", {headers: metadataHeaders, signal: AbortSignal.timeout(3000)});
  if (!answer.ok) throw new Error("Storage identity unavailable");
  return (await answer.json()).access_token;
}

export async function serviceIdentity(audience) {
  const endpoint = new URL(metadata + "/identity");
  endpoint.searchParams.set("audience", audience);
  const answer = await fetch(endpoint, {headers: metadataHeaders, signal: AbortSignal.timeout(3000)});
  if (!answer.ok) throw new Error("Service identity unavailable");
  return answer.text();
}

export class Catalog {
  constructor({bucket, prefix, ttl = 30000}) {
    this.bucket = bucket;
    this.prefix = prefix.replace(/\/$/, "");
    this.ttl = ttl;
    this.validUntil = 0;
  }

  async read(name, token) {
    const object = encodeURIComponent(this.prefix + "/" + name);
    const url = "https://storage.googleapis.com/storage/v1/b/" + encodeURIComponent(this.bucket) + "/o/" + object + "?alt=media";
    const response = await fetch(url, {headers: {Authorization: "Bearer " + token}, signal: AbortSignal.timeout(7000)});
    if (!response.ok) throw new Error("Catalog storage returned " + response.status);
    return readJson(response.body);
  }

  async refresh() {
    const token = await storageToken();
    const client = await this.read("client.json", token);
    const litellm = client.registry_run_id === client.run_id ? null : await this.read("litellm.json", token);
    this.value = indexRelease(client, litellm);
    this.validUntil = Date.now() + this.ttl;
    return this.value;
  }

  current(force = false) {
    if (!force && Date.now() < this.validUntil) return Promise.resolve(this.value);
    this.loading ??= this.refresh().finally(() => { this.loading = null; });
    return this.loading;
  }

  async pending(runId) {
    if (typeof runId !== "string" || !/^[0-9a-f]{32}$/i.test(runId)) {
      throw new Problem(400, "invalid_catalog_run");
    }
    const staged = await this.read("pending.json", await storageToken());
    if (staged.run_id !== runId) throw new Problem(409, "catalog_run_changed");
    return indexRelease(staged).client;
  }
}

export function indexRelease(client, litellm) {
  if (client?.schema !== "atheria.on-demand-models.v2" || !client.run_id ||
      !Array.isArray(client.models) || client.models.length !== client.model_count) {
    throw new Error("Invalid catalog release");
  }
  const models = new Map(client.models.map(row => [row.id, row]));
  if (models.size !== client.model_count) throw new Error("Duplicate catalog model");
  if (client.registry_run_id === client.run_id) {
    return {client, models, routes: new Map(client.models.map(row => [row.id, row.id]))};
  }
  if (litellm?.run_id !== client.run_id || !Array.isArray(litellm.model_list)) {
    throw new Error("Catalog projections do not match");
  }
  const routes = new Map();
  for (const entry of litellm.model_list) {
    const key = entry.model_info?.atheria_catalog_id;
    if (!models.has(key) || routes.has(key) || typeof entry.model_name !== "string") {
      throw new Error("Invalid LiteLLM route");
    }
    routes.set(key, entry.model_name);
  }
  return {client, models, routes};
}
