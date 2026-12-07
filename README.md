# Atherial Routing

The Cloud Run service runs Routing and LiteLLM together. Routing serves the original Finance app and proxies its same-origin Admin UI to LiteLLM on localhost. Finance uses its CtrlHub sign-in before it presents reports or starts a LiteLLM browser session. The embedded LiteLLM container mounts the existing startup secret and uses the existing private PostgreSQL VM for its registry.

Configuration

| Variable | Purpose |
| --- | --- |
| `CATALOG_BUCKET` | Aggregation's existing Cloud Storage bucket |
| `CATALOG_PREFIX` | Prefix containing the staged `pending.json` and active `client.json` |
| `ROUTING_PUBLIC_ORIGIN` | Canonical HTTPS origin for Finance and Google ID-token audiences |
| `CATALOG_PUBLISHER_SUBJECT` | Google service-account subject permitted to acknowledge catalog releases |
| `CATALOG_SCHEDULER_SUBJECT` | Google service-account subject permitted to start collections |
| `CATALOG_AGGREGATION_ORIGIN` | Existing Atherial Aggregation Cloud Run origin |
| `LITELLM_ORIGIN` | Local LiteLLM URL including its app prefix |
| `LITELLM_BROWSER_USERNAME` | LiteLLM Admin UI username |
| `FINANCE_CONTROL_KEY` | Secret Manager binding shared with the LiteLLM Admin UI password |
| `FINANCE_STATE_OBJECT` | Finance SQLite state object, stored in the configured bucket |
| `FINANCE_STRIPE_KEY` | Secret Manager reference used for live Stripe balance reads |
| `FINANCE_OPERATOR_SUBJECT` and `FINANCE_OPERATOR_AUDIENCE` | Google ID-token claims permitted to read internal LiteLLM checks |
| `LITELLM_ROUTER_KEY` | Secret Manager reference to a LiteLLM key limited to `GET /v1/models` |

The Aggregation job stages the full supplier manifest and calls `POST /internal/catalog/reconcile` in batches. Routing verifies the publisher’s signed Google ID token, audience and service identity. LiteLLM stores each model under the exact catalog ID in PostgreSQL and retains its original supplier record. The Aggregation job audits the complete registry before it publishes the same manifest for desktop clients. It then tells Routing to refresh its cache. Cloud Scheduler calls `POST /internal/catalog/collect` with an OIDC token to start a run.

`GET /internal/litellm/readiness` checks the database connection. `GET /internal/litellm/models` counts registered LiteLLM aliases in the current release using the discovery key.

The Monitor Finance tab opens the same `/finance` page as the browser. Sign in once with the CtrlHub key, then open Inference and select LiteLLM. Routing opens a LiteLLM browser session using the Secret Manager binding after it verifies the Finance session. Routing’s runtime needs read access to the catalog and write access to the isolated Finance state object. The LiteLLM container reaches PostgreSQL through the existing VPC.

Cloud Run service callers authenticate in `X-Serverless-Authorization`. The Google invocation and poll endpoints forward the user's established account bearer in `Authorization` to Wallet using fixed paths. A user-facing gateway must validate the desktop identity before issuing its own service-to-service request. Never distribute the service identity or supplier credentials with the desktop app.

`POST /app/inference/plan` accepts the catalog ID, a UUID request ID, the operation as listed in the catalog tasks, an input object and settings. The response identifies the supplier, the catalog release, and the matching LiteLLM alias when available. The plan does not invoke a model. Enabled non-Google operations need wallet reservation, request deduplication, provider-usage settlement, and an output contract before they can be submitted.

## GCP accounts and wallet migration

The native app sends its HTTPS requests to Google Cloud API Gateway. Only the
routes in `native-gateway.openapi.json` are exposed there. The gateway presents
a service account token to IAP and forwards the original user credential to
Routing, which verifies the Identity Platform ID token or the legacy Hugging
Face session. Routing calls the embedded wallet over loopback. The wallet uses
the existing PostgreSQL connection with certificate verification and stores
account bindings and receipts in the `atheria_wallet` schema.

The router takes these account settings from its Cloud Run configuration:

- `ATHERIA_IDENTITY_PROJECT` and `ATHERIA_IDENTITY_PUBLIC_API_KEY`. Restrict the
  client API key to Identity Toolkit and Secure Token.
- `ATHERIA_STRIPE_WALLET_KEY` from Secret Manager. Funding checks need customer,
  Checkout Session, Payment Intent, and charge reads. New account and embedded
  checkout enrollment need customer and Customer Session writes. Scope the restricted key to those operations.
- `STRIPE_PAYMENT_LINK_ID`, `STRIPE_PAYMENT_LINK_URL`, `STRIPE_BUY_BUTTON_ID`,
  `STRIPE_PUBLISHABLE_KEY`, and the existing `MARKUP_PERCENT`.
- If the database uses a private CA, mount its public trust certificate into the
  LiteLLM container and point `ATHERIA_POSTGRES_CA_FILE` at that mount.

For a no-traffic revision, `ATHERIA_WALLET_STARTUP_SMOKE=1` logs a fixture test
for account linking, a blocked reservation, settlement, and replay. It rolls
back the fixture. `ATHERIA_FREE_SUPPLIER_PROBE=1` requests only the explicit
zero-price OpenRouter model. Disable both startup checks for live revisions.

The operator-only `/internal/wallet/import` accepts a verified opening debit
in USD pico-units and imports the existing Stripe customer and identity. Imported
accounts are initially held for the cutover. Verify historical supplier usage,
undelivered receipts, pending operations, payment refunds, and the final account
balance before using the operator-only `/internal/wallet/activate`. Retire direct
supplier keys before activation so there is only one spending authority. Link
a replacement sign-in using both valid account sessions. The link keeps the
existing Stripe customer and account ID.

Set `ROUTING_ORIGIN` in the API specification to the targeted Cloud Run HTTPS
origin and `IAP_CLIENT_ID` to that service's OAuth client ID. Use the gateway's
dedicated service account and restrict its IAP binding to the approved native
paths. Finance and catalog publishing use the Cloud Run service directly.

Cloud Scheduler uses the IAP OAuth client ID as the audience of its invocation
token. Set `ROUTING_IAP_ASSERTION_AUDIENCE` to the exact Cloud Run IAP resource
audience and `CATALOG_SCHEDULER_EMAIL` to the scheduler service account email.
Routing verifies the signed IAP assertion before starting an aggregation job.
The catalog publisher supplies its IAP token and its existing application
identity token separately.
