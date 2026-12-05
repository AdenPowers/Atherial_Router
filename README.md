# Atherial Routing

Cloud Run serves the original Finance application and its same-origin LiteLLM Admin UI. Finance uses its CtrlHub sign-in before it presents reports or starts a LiteLLM browser session. LiteLLM and PostgreSQL retain their private network paths.

Configuration

| Variable | Purpose |
| --- | --- |
| `CATALOG_BUCKET` | Aggregation's existing Cloud Storage bucket |
| `CATALOG_PREFIX` | Prefix containing matching `client.json` and `litellm.json` |
| `ROUTING_PUBLIC_ORIGIN` | Canonical HTTPS origin for Finance and Google ID-token audiences |
| `CATALOG_PUBLISHER_SUBJECT` | Google service-account subject permitted to acknowledge catalog releases |
| `CATALOG_SCHEDULER_SUBJECT` | Google service-account subject permitted to start collections |
| `CATALOG_AGGREGATION_ORIGIN` | Existing Atherial Aggregation Cloud Run origin |
| `BILLING_ORIGIN` | Existing account, wallet and Google billing service HTTPS origin |
| `LITELLM_ORIGIN` | Private LiteLLM HTTPS origin including its app prefix |
| `LITELLM_IAM_AUDIENCE` | Untagged LiteLLM service origin for Cloud Run IAM tokens |
| `LITELLM_BROWSER_USERNAME` | LiteLLM Admin UI username |
| `FINANCE_CONTROL_KEY` | Secret Manager binding shared with the LiteLLM Admin UI password |
| `FINANCE_STATE_OBJECT` | Finance SQLite state object, stored in the configured bucket |
| `FINANCE_STRIPE_KEY` | Secret Manager reference used for live Stripe balance reads |
| `FINANCE_OPERATOR_SUBJECT` and `FINANCE_OPERATOR_AUDIENCE` | Google ID-token claims permitted to read internal LiteLLM checks |
| `LITELLM_ROUTER_KEY` | Secret Manager reference to a LiteLLM key limited to `GET /v1/models` |

The Aggregation job sends `POST /internal/catalog/refresh` with `{"run_id":"…"}` and its Google ID token in `X-Atheria-Internal-Identity` after it writes both projections. Routing verifies the signature, audience and publisher subject. Cloud Scheduler sends a Google OIDC token to `POST /internal/catalog/collect` to start a new Aggregation run. Routing also reads the latest matching release on demand with a 30-second cache.

`GET /internal/litellm/readiness` checks the database connection. `GET /internal/litellm/models` counts registered LiteLLM aliases in the current release using the discovery key.

The Monitor Finance tab opens the same `/finance` page as the browser. Sign in once with the CtrlHub key, then open Inference and select LiteLLM. Routing opens a LiteLLM browser session using the Secret Manager binding after it verifies the Finance session. Routing's runtime needs Cloud Run Invoker on LiteLLM, read access to the catalog, and write access to the isolated Finance state object.

Cloud Run service callers authenticate in `X-Serverless-Authorization`. The Google invocation and poll endpoints forward the user's established account bearer in `Authorization` to Wallet using fixed paths. A user-facing gateway must validate the desktop identity before issuing its own service-to-service request. Never distribute the service identity or supplier credentials with the desktop app.

`POST /app/inference/plan` accepts the catalog ID, a UUID request ID, the operation as listed in the catalog tasks, an input object and settings. The response identifies the supplier, the catalog release, and the matching LiteLLM alias when available. The plan does not invoke a model. Enabled non-Google operations need wallet reservation, request deduplication, provider-usage settlement, and an output contract before they can be submitted.
