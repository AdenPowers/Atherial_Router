import {createHash} from "node:crypto";
import {Problem} from "./catalog.mjs";

const profiles = new Map([
  ["openrouter:google/gemma-4-31b-it:free", {context: 262144, input: 0, output: 0}],
  ["openrouter:openai/gpt-4.1-mini", {context: 1047576, input: 400000, output: 1600000}],
  ["cloudflare:@cf/meta/llama-3.1-8b-instruct-fp8", {context: 32000, input: 150000, output: 290000}],
  // Use the Vertex global endpoint and standard service tier.
  ["gcp:publishers/google/models/gemini-3.1-flash-lite@default",
    {context: 1048576, input: 250000, cachedInput: 25000, output: 1500000, maxOutput: 65536}],
]);

const text = value => typeof value === "string";
const object = value => value && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const int = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (status, code) => { throw new Problem(status, code); };

function invocation(body, release) {
  if (!only(body, ["request_id", "model", "operation", "input", "settings"]) ||
      !uuid.test(body.request_id ?? "") || !text(body.model) || body.operation !== "chat") {
    fail(400, "invalid_chat_request");
  }
  if (!release.models.has(body.model)) fail(404, "unknown_model");
  const profile = profiles.get(body.model);
  if (!profile || release.routes.get(body.model) !== body.model) fail(422, "metered_chat_unavailable");
  if (!only(body.input, ["messages"]) || !Array.isArray(body.input.messages) ||
      !int(body.input.messages.length, 100) || body.input.messages.at(-1)?.role !== "user") {
    fail(400, "text_messages_required");
  }
  const messages = body.input.messages.map(message => {
    if (!only(message, ["role", "content"]) || !["system", "user", "assistant"].includes(message.role) ||
        !text(message.content) || !message.content.trim()) fail(422, "text_messages_required");
    return {role: message.role, content: message.content};
  });
  const settings = body.settings === undefined ? {} : body.settings;
  if (!only(settings, ["max_tokens", "temperature", "top_p"])) fail(422, "unsupported_setting");
  const {max_tokens = 256, temperature, top_p} = settings;
  if (!int(max_tokens, 2048) || !max_tokens ||
      (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) ||
      (top_p !== undefined && (!Number.isFinite(top_p) || top_p < 0 || top_p > 1))) {
    fail(422, "unsupported_setting");
  }
  return {profile, payload: {model: body.model, messages, max_tokens, temperature, top_p}};
}

function usdPico(value) {
  const match = /^(\d{1,8})(?:\.(\d{1,18}))?(?:e([+-]?\d{1,2}))?$/i.exec(String(value));
  if (!match || Math.abs(Number(match[3] ?? 0)) > 24) fail(502, "provider_cost_unconfirmed");
  const fraction = match[2] ?? "";
  const digits = BigInt(match[1] + fraction);
  const scale = 12 + Number(match[3] ?? 0) - fraction.length;
  if (scale >= 0) return digits * 10n ** BigInt(scale);
  const divisor = 10n ** BigInt(-scale);
  return (digits + divisor / 2n) / divisor;
}

export function providerMeter(model, profile, cap, answer) {
  const {id, usage, output} = answer;
  const p = usage?.prompt_tokens;
  const c = usage?.completion_tokens;
  if (!text(id) || !/^[!-~]{1,200}$/.test(id) || !text(output) || !output.trim() ||
      !int(p, profile.context) || !p || !int(c, profile.maxOutput ?? 2048)) {
    fail(502, "provider_usage_unconfirmed");
  }
  const openRouter = model.startsWith("openrouter:");
  const details = usage?.prompt_tokens_details;
  const cached = profile.cachedInput === undefined ? 0 : details?.cached_tokens ?? 0;
  if (!int(cached, p)) fail(502, "provider_usage_unconfirmed");
  // Vertex's LiteLLM completion count includes thinking tokens.
  const wholesale = openRouter
    ? usdPico(usage.cost)
    : BigInt((p - cached) * profile.input + cached * (profile.cachedInput ?? 0) + c * profile.output);
  if (wholesale > cap) fail(502, "provider_cost_exceeds_reservation");
  return {output, wholesale_usd_pico: String(wholesale), meter: {
    source: openRouter ? "provider_receipt" : "published_token_rates",
    provider_response_id: id, input_tokens: p, output_tokens: c,
  }};
}

async function chat(payload) {
  const response = await fetch("http://127.0.0.1:4001/chat", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(35000),
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
  });
  if (!response.ok) {
    await response.body?.cancel();
    fail(502, "provider_response_unconfirmed");
  }
  return response.json();
}

export async function probeFreeChat() {
  const model = "openrouter:google/gemma-4-31b-it:free";
  const answer = await chat({model, request_id: "89d0b249-bff5-4f93-a681-0c53578c8d87",
    vendor_user: "atheria-free-test", max_tokens: 16,
    messages: [{role: "user", content: "Reply with just the word Ready."}]});
  return providerMeter(model, profiles.get(model), 0n, answer);
}

export async function meteredChat(body, release, {walletCall, supplierChat = chat}) {
  const {profile, payload} = invocation(body, release);
  const cap = BigInt(profile.context * profile.input + (profile.maxOutput ?? payload.max_tokens) * profile.output);
  const request = {request_id: body.request_id, model: payload.model,
    digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex")};
  const claim = await walletCall({...request, action: "claim", cap_usd_pico: String(cap)});
  const result = claim.state === "settled" ? claim : await (async () => {
    if (claim.state !== "send_once" || !/^[a-zA-Z0-9_-]{1,64}$/.test(claim.vendor_user ?? "")) {
      fail(503, "wallet_service_unavailable");
    }
    const answer = await supplierChat({...payload, request_id: body.request_id, vendor_user: claim.vendor_user});
    const settlement = providerMeter(payload.model, profile, cap, answer);
    return walletCall({...request, ...settlement, action: "settle"});
  })();
  if (result.state !== "settled") fail(503, "settlement_unconfirmed");
  return {request_id: body.request_id, model: payload.model, output: result.output,
    receipt: {charged_usd_pico: result.charged_usd_pico, ...result.meter}};
}
