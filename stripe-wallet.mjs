import {Problem} from "./catalog.mjs";

const fail = (status, code) => { throw new Problem(status, code); };
const centsToPico = 10_000_000_000n;

export function marginBasisPoints(value) {
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(value ?? "")) fail(503, "wallet_margin_unconfigured");
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export class StripeWallet {
  constructor(env = process.env, fetcher = fetch) {
    this.env = env;
    this.fetcher = fetcher;
  }

  async request(path, {method = "GET", fields, idempotency} = {}) {
    const key = this.env.ATHERIA_STRIPE_WALLET_KEY?.trim();
    if (!key) fail(503, "stripe_wallet_unconfigured");
    const response = await this.fetcher("https://api.stripe.com/v1" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {Authorization: "Bearer " + key, "Stripe-Version": "2026-10-28.endive",
        ...(fields ? {"Content-Type": "application/x-www-form-urlencoded"} : {}),
        ...(idempotency ? {"Idempotency-Key": idempotency} : {})},
      ...(fields ? {body: new URLSearchParams(fields)} : {}),
    });
    if (!response.ok) fail(502, "stripe_wallet_unavailable");
    return response.json();
  }

  async verifiedCustomer(account) {
    const customer = await this.request("/customers/" + encodeURIComponent(account.customer_id));
    if (customer.deleted || customer.livemode !== true || customer.metadata?.platform_account_id !== account.platform_id ||
        !["atheria", "inference-billing"].includes(customer.metadata?.application)) {
      fail(409, "customer_binding_requires_reconciliation");
    }
    return customer;
  }

  async funding(account) {
    if (!/^plink_[a-zA-Z0-9]+$/.test(this.env.STRIPE_PAYMENT_LINK_ID ?? "")) {
      fail(503, "wallet_deposits_unconfigured");
    }
    await this.verifiedCustomer(account);
    let funded = 0n;
    let after;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({customer: account.customer_id, limit: "100",
        "expand[]": "data.payment_intent.latest_charge", ...(after ? {starting_after: after} : {})});
      const result = await this.request("/checkout/sessions?" + query);
      if (!Array.isArray(result.data)) fail(502, "stripe_wallet_unavailable");
      for (const checkout of result.data) {
        if (checkout.payment_link !== this.env.STRIPE_PAYMENT_LINK_ID) continue;
        if (checkout.customer !== account.customer_id || checkout.client_reference_id !== account.platform_id ||
            checkout.livemode !== true || checkout.currency !== "usd") fail(409, "deposit_identity_mismatch");
        if (checkout.status !== "complete" || checkout.payment_status !== "paid") continue;
        const payment = typeof checkout.payment_intent === "string"
          ? await this.request("/payment_intents/" + encodeURIComponent(checkout.payment_intent) + "?expand[]=latest_charge")
          : checkout.payment_intent;
        const charge = payment?.latest_charge;
        if (payment?.status !== "succeeded" || payment.customer !== account.customer_id || payment.currency !== "usd" ||
            payment.livemode !== true || !Number.isSafeInteger(checkout.amount_total) || checkout.amount_total < 100 ||
            payment.amount_received !== checkout.amount_total || charge?.paid !== true ||
            charge.amount !== checkout.amount_total || !Number.isSafeInteger(charge.amount_refunded) ||
            charge.amount_refunded < 0 || charge.amount_refunded > charge.amount || charge.disputed) {
          fail(409, "funding_requires_reconciliation");
        }
        funded += BigInt(checkout.amount_total - charge.amount_refunded);
      }
      if (!result.has_more) return String(funded * centsToPico);
      after = result.data.at(-1)?.id;
      if (!after) fail(502, "stripe_wallet_unavailable");
    }
    fail(409, "funding_history_requires_reconciliation");
  }

  async customerSession(account) {
    await this.verifiedCustomer(account);
    const session = await this.request("/customer_sessions", {method: "POST", fields: {
      customer: account.customer_id, "components[buy_button][enabled]": "true",
    }});
    if (session.customer !== account.customer_id || session.livemode !== true || !session.client_secret ||
        !Number.isSafeInteger(session.expires_at)) fail(502, "stripe_wallet_unavailable");
    return {customer_session_client_secret: session.client_secret, expires_at: session.expires_at,
      buy_button_id: this.env.STRIPE_BUY_BUTTON_ID, publishable_key: this.env.STRIPE_PUBLISHABLE_KEY,
      payment_link_url: this.env.STRIPE_PAYMENT_LINK_URL};
  }
}
