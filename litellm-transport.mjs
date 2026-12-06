import {serviceIdentity} from "./catalog.mjs";

export async function liteLLMTransportHeaders(base, headers = new Headers()) {
  if (base.protocol === "http:" && base.hostname === "127.0.0.1" && base.port === "4000") {
    return headers;
  }
  if (base.protocol !== "https:") throw new Error("Invalid LiteLLM transport");
  const audience = process.env.LITELLM_IAM_AUDIENCE || base.origin;
  headers.set("X-Serverless-Authorization", "Bearer " + await serviceIdentity(audience));
  return headers;
}
