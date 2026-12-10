import {createHash} from "node:crypto";
import {Problem} from "./catalog.mjs";

const CHAT_TASKS = new Set(["chat", "text", "text generation", "text-generation"]);
const CHAT_SETTINGS = new Set(["max_tokens", "temperature", "top_p", "seed",
  "frequency_penalty", "presence_penalty", "repetition_penalty", "top_k", "min_p"]);
const USD_PICO = 1_000_000_000_000n;
const RESPONSE_TOKEN_LIMIT = 4096;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const text = value => typeof value === "string";
const object = value => value && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const int = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const fail = (status, code) => { throw new Problem(status, code); };

function invocation(body, release) {
  if (!only(body, ["request_id", "model", "operation", "input", "settings"]) ||
      !uuid.test(body.request_id ?? "") || !text(body.model) || !text(body.operation) ||
      !object(body.input) || !object(body.settings ?? {})) fail(400, "invalid_invocation");
  const model = release.models.get(body.model);
  if (!model) fail(404, "unknown_model");
  const alias = release.routes.get(model.id);
  if (!alias) fail(422, "model_route_unavailable");
  if (body.operation !== "chat" || !model.tasks?.some(task => CHAT_TASKS.has(task.toLowerCase()))) {
    fail(422, "operation_unavailable");
  }
  if (!only(body.input, ["messages"]) || !Array.isArray(body.input.messages) ||
      !int(body.input.messages.length, 100) || body.input.messages.at(-1)?.role !== "user") {
    fail(400, "text_messages_required");
  }
  for (const message of body.input.messages) {
    if (!only(message, ["role", "content"]) || !["system", "user", "assistant"].includes(message.role) ||
        !text(message.content) || !message.content.trim()) fail(422, "text_messages_required");
  }
  const values = body.settings ?? {};
  const limits = model.settings_schema?.properties ?? {};
  for (const [name, value] of Object.entries(values)) {
    const field = Object.hasOwn(limits, name) ? limits[name] : null;
    if (!CHAT_SETTINGS.has(name) || !field || !Number.isFinite(value) ||
        (field.type === "integer" && !Number.isSafeInteger(value)) ||
        (Array.isArray(field.enum) && !field.enum.includes(value)) ||
        value < field.minimum || value > field.maximum) fail(422, "unsupported_setting");
  }
  return {model, alias, values, messages: body.input.messages};
}

function usdPico(value, divide = 0) {
  const match = /^(\d{1,8})(?:\.(\d{1,18}))?(?:e([+-]?\d{1,2}))?$/i.exec(String(value));
  if (!match || Math.abs(Number(match[3] ?? 0)) > 24) return null;
  const fraction = match[2] ?? "";
  const digits = BigInt(match[1] + fraction);
  const scale = 12 + Number(match[3] ?? 0) - fraction.length - divide;
  if (scale >= 0) return digits * 10n ** BigInt(scale);
  const divisor = 10n ** BigInt(-scale);
  return (digits + divisor - 1n) / divisor;
}

function oneRate(entries, pattern) {
  const entry = Object.entries(entries ?? {}).find(([key]) => pattern.test(key));
  return entry ? usdPico(String(entry[1]).replace(/^\$/, ""), 6) : null;
}

function prices(model) {
  if (model.supplier === "OpenRouter") {
    const prompt = model.prices?.prompt;
    const completion = model.prices?.completion;
    if (prompt?.unit !== "USD/token" || completion?.unit !== "USD/token") return null;
    const input = usdPico(prompt.amount);
    const output = usdPico(completion.amount);
    const extra = Object.entries(model.prices).filter(([key]) =>
      /^(input_cache_(?:read|write)(?:_\w+)?|internal_reasoning)$/.test(key));
    if (extra.some(([, rate]) => rate.unit !== "USD/token" || usdPico(rate.amount) === null)) return null;
    const supplement = extra.reduce((sum, [, rate]) => sum + usdPico(rate.amount), 0n);
    return input === null || output === null ? null : {input, output, supplement};
  }
  if (model.supplier === "Cloudflare") {
    const display = model.prices?.advertised?.display ?? "";
    const input = display.match(/(?:^|·)\s*Input\s*\(per 1M tokens\):\s*\$(\d+(?:\.\d+)?)(?=\s*(?:·|$))/i);
    const output = display.match(/(?:^|·)\s*Output\s*\(per 1M tokens\):\s*\$(\d+(?:\.\d+)?)(?=\s*(?:·|$))/i);
    return input && output ? {input: usdPico(input[1], 6), output: usdPico(output[1], 6)} : null;
  }
  if (model.supplier === "GCP") {
    const rows = model.prices?.advertised?.rates;
    if (!Array.isArray(rows) || model.contract?.profile?.location !== "global") return null;
    const input = rows.find(row => row.context?.Region === "Global" && /^Input \(text[,)]/i.test(row.context.Type ?? ""));
    const output = rows.find(row => row.context?.Region === "Global" && /^Text output\b/i.test(row.context.Type ?? ""));
    const low = /^Price \(\/1M tokens\) <= 200K input tokens$/;
    const high = /^Price \(\/1M tokens\) > 200K input tokens$/;
    const bands = [low, high].map(pattern => ({input: oneRate(input?.rates, pattern), output: oneRate(output?.rates, pattern)}));
    if (bands.some(band => band.input === null || band.output === null)) return null;
    const cached = [
      oneRate(input.rates, /^Price \(\/1M tokens\) <= 200K cached input tokens$/),
      oneRate(input.rates, /^Price \(\/1M tokens\) > 200K cached input tokens$/),
    ];
    return {...bands[1], bands, cached,
      input: bands.reduce((max, rate) => rate.input > max ? rate.input : max, 0n),
      output: bands.reduce((max, rate) => rate.output > max ? rate.output : max, 0n)};
  }
  return null;
}

let openRouterModels;
let openRouterFetch;
async function limitsFor(model, alias) {
  if (model.supplier !== "OpenRouter") return sidecar("/chat/limits", {model: alias});
  if (!openRouterModels || openRouterModels.until <= Date.now()) {
    openRouterFetch ??= (async () => {
      const response = await fetch("https://openrouter.ai/api/v1/models", {
        redirect: "error", signal: AbortSignal.timeout(7000),
      });
      if (!response.ok) fail(503, "supplier_catalog_unavailable");
      const {data} = await response.json();
      openRouterModels = {until: Date.now() + 300_000, models: new Map(data.map(row => [row.id, row]))};
    })().finally(() => { openRouterFetch = undefined; });
    await openRouterFetch;
  }
  const row = openRouterModels.models.get(model.request_model_id);
  return {context: row?.context_length, output: row?.top_provider?.max_completion_tokens};
}

function providerMeter(model, profile, limits, cap, answer) {
  const {id, usage, output} = answer;
  const p = usage?.prompt_tokens;
  const c = usage?.completion_tokens;
  if (!text(id) || !/^[!-~]{1,200}$/.test(id) || !text(output) || !output.trim() ||
      !int(p, limits.context) || !p || !int(c, limits.output)) fail(502, "provider_usage_unconfirmed");
  const openRouter = model.supplier === "OpenRouter";
  let wholesale;
  if (openRouter) {
    wholesale = usdPico(usage.cost);
    if (wholesale === null) fail(502, "provider_cost_unconfirmed");
  } else {
    const band = p <= 200_000 ? 0 : 1;
    const rate = profile.bands?.[band] ?? profile;
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    if (!int(cached, p)) fail(502, "provider_usage_unconfirmed");
    wholesale = BigInt(p - cached) * rate.input +
      BigInt(cached) * (profile.cached?.[band] ?? rate.input) + BigInt(c) * rate.output;
  }
  if (wholesale > cap) fail(502, "provider_cost_exceeds_reservation");
  return {output, wholesale_usd_pico: String(wholesale), meter: {
    source: openRouter ? "provider_receipt" : "published_token_rates",
    provider_response_id: id, input_tokens: p, output_tokens: c,
  }};
}

async function sidecar(path, payload) {
  const response = await fetch("http://127.0.0.1:4001" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    if (path === "/chat/limits") fail(422, "model_capacity_unavailable");
    if (problem.status === 429 || response.status === 429) fail(429, "supplier_rate_limited");
    fail(502, "provider_response_unconfirmed");
  }
  return response.json();
}

export async function meteredChat(body, release, {walletCall}) {
  const {model, alias, values, messages} = invocation(body, release);
  const profile = prices(model);
  if (!profile) fail(422, "model_pricing_unavailable");
  let limits = await limitsFor(model, alias);
  if (!int(limits.context, 100_000_000) || !limits.context) fail(422, "model_capacity_unavailable");
  if (!int(limits.output, limits.context) || !limits.output) limits = {...limits, output: limits.context};
  const maxTokens = Math.min(values.max_tokens ?? 256, limits.output, RESPONSE_TOKEN_LIMIT);
  if (!int(maxTokens, RESPONSE_TOKEN_LIMIT) || !maxTokens) fail(422, "unsupported_setting");
  const payload = {model: alias, supplier: model.supplier, messages,
    settings: {...values, max_tokens: maxTokens},
    ...(model.supplier === "GCP" ? {location: model.contract.profile.location} : {}),
    ...(model.supplier === "OpenRouter" ? {price: {
      prompt: Number(profile.input) / Number(USD_PICO / 1_000_000n),
      completion: Number(profile.output) / Number(USD_PICO / 1_000_000n), request: 0,
    }} : {}),
  };
  const outputLimit = model.supplier === "Cloudflare" ? maxTokens : limits.output;
  const cap = BigInt(limits.context) * (profile.input + (profile.supplement ?? 0n)) +
    BigInt(outputLimit) * profile.output;
  const request = {request_id: body.request_id, model: model.id,
    digest: createHash("sha256").update(JSON.stringify({model: model.id, input: body.input, settings: values})).digest("hex")};
  const claim = await walletCall({...request, action: "claim", cap_usd_pico: String(cap)});
  let result = claim;
  if (claim.state !== "settled") {
    if (claim.state !== "send_once" || !/^[a-zA-Z0-9_-]{1,64}$/.test(claim.vendor_user ?? "")) {
      fail(503, "wallet_service_unavailable");
    }
    let answer;
    try {
      answer = await sidecar("/chat", {...payload, request_id: body.request_id, vendor_user: claim.vendor_user});
    } catch (error) {
      if (error instanceof Problem && error.message === "supplier_rate_limited") {
        await walletCall({...request, action: "release_rejected"});
      }
      throw error;
    }
    const settlement = providerMeter(model, profile, limits, cap, answer);
    result = await walletCall({...request, ...settlement, action: "settle"});
  }
  if (result.state !== "settled") fail(503, "settlement_unconfirmed");
  return {request_id: body.request_id, model: model.id, output: result.output,
    receipt: {charged_usd_pico: result.charged_usd_pico, ...result.meter}};
}
