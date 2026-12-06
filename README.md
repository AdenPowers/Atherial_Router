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
| `BILLING_ORIGIN` | Existing account, wallet and Google billing service HTTPS origin |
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
