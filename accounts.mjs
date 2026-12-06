import {Problem} from "./catalog.mjs";
import {accountIdentity, platformAccountId} from "./account-identity.mjs";
import {marginBasisPoints, StripeWallet} from "./stripe-wallet.mjs";

const fail = (status, code) => { throw new Problem(status, code); };
const loopback = "http://127.0.0.1:4001/wallet";

export async function walletStore(payload) {
  const response = await fetch(loopback, {method: "POST", redirect: "error",
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000)});
  const result = await response.json();
  if (!response.ok) fail(response.status, result.error ?? "wallet_database_unavailable");
  return result;
}

export class Accounts {
  constructor({store = walletStore, stripe = new StripeWallet(), verifyIdentity = accountIdentity,
    env = process.env} = {}) {
    this.store = store;
    this.stripe = stripe;
    this.verifyIdentity = verifyIdentity;
    this.env = env;
  }

  lookup(identity) {
    return this.store({action: "lookup", issuer: identity.issuer, subject: identity.subject});
  }

  async authenticated(authorization) {
    const identity = await this.verifyIdentity(authorization);
    const {account} = await this.lookup(identity);
    if (!account) fail(404, "wallet_account_not_found");
    return {identity, account};
  }

  async snapshot(account) {
    const funding_checked_at = Date.now();
    const funded_usd_pico = await this.stripe.funding(account);
    return {funding_checked_at, funded_usd_pico};
  }

  async meter(authorization) {
    const {identity, account} = await this.authenticated(authorization);
    const margin_bps = marginBasisPoints(this.env.MARKUP_PERCENT);
    return async payload => {
      if (payload.action === "claim") {
        const snapshot = await this.snapshot(account);
        return this.store({...payload, ...snapshot, platform_id: account.platform_id,
          vendor_user: identity.name ?? account.platform_id, margin_bps});
      }
      return this.store({...payload, platform_id: account.platform_id});
    };
  }

  async link(authorization, legacyAuthorization) {
    const [current, legacy] = await Promise.all([this.verifyIdentity(authorization),
      this.verifyIdentity(legacyAuthorization)]);
    if (!current.issuer.startsWith("https://securetoken.google.com/") || legacy.issuer !== "https://huggingface.co") {
      fail(400, "both_account_sign_ins_required");
    }
    const {account} = await this.lookup(legacy);
    if (!account) fail(404, "legacy_wallet_not_imported");
    return this.store({action: "link", platform_id: account.platform_id, issuer: current.issuer, subject: current.subject});
  }

  async open(authorization) {
    const identity = await this.verifyIdentity(authorization);
    if (!identity.issuer.startsWith("https://securetoken.google.com/")) fail(403, "identity_platform_login_required");
    const {account} = await this.lookup(identity);
    if (account) return account;
    // Opening a new wallet is explicit. Existing customers can instead prove their legacy sign-in and link it.
    const platform_id = platformAccountId(identity);
    const result = await this.stripe.request("/customers/search?" + new URLSearchParams({
      query: `metadata['platform_account_id']:'${platform_id}'`, limit: "2",
    }));
    if (!Array.isArray(result.data) || result.has_more || result.data.length > 1) {
      fail(409, "customer_binding_requires_reconciliation");
    }
    const customer = result.data[0] ?? await this.stripe.request("/customers", {
      method: "POST", idempotency: "atheria:customer:" + platform_id, fields: {
        "metadata[platform_account_id]": platform_id, "metadata[application]": "atheria",
        ...(identity.verifiedEmail ? {email: identity.verifiedEmail} : {}),
      },
    });
    if (customer.livemode !== true || customer.metadata?.platform_account_id !== platform_id) {
      fail(409, "customer_binding_requires_reconciliation");
    }
    return this.store({action: "open", platform_id, customer_id: customer.id, issuer: identity.issuer,
      subject: identity.subject, historical_debit_usd_pico: "0"});
  }

  async handle(path, authorization, payload) {
    if (path === "/app/account/link") return this.link(authorization, payload?.legacy_authorization);
    if (path === "/app/account/open") return this.open(authorization);
    const {account} = await this.authenticated(authorization);
    const result = {status: "connected", platform_account_id: account.platform_id,
      stripe_customer_id: account.customer_id, is_operator: account.platform_id === this.env.OPERATOR_PLATFORM_ID,
      markup_percent: this.env.MARKUP_PERCENT, livemode: true, deposit_available: true, portal_available: false};
    if (path === "/app/account") return result;
    if (path === "/app/customer-session") return {...result, ...await this.stripe.customerSession(account)};
    const balance = await this.store({action: "balance", platform_id: account.platform_id,
      ...await this.snapshot(account)});
    if (path === "/app/wallet") return {...result, ...balance};
    return {...result, ...balance, transport: "managed_gateway", is_management_key: false,
      session_id: account.platform_id, expires_at: new Date(Date.now() + 3600000).toISOString(),
      payment_status: BigInt(balance.available_usd_pico) > 0n ? "authorized" : "unfunded"};
  }
}
