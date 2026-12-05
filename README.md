# Atherial Routing

Private Cloud Run service for the hosted catalog and managed Google invocation. Deploy with IAM invocation enabled. Give the runtime identity read access to the catalog projection prefix and Cloud Run Invoker on the private LiteLLM service.

Configuration

| Variable | Purpose |
| --- | --- |
| `CATALOG_BUCKET` | Aggregation's existing Cloud Storage bucket |
| `CATALOG_PREFIX` | Prefix containing matching `client.json` and `litellm.json` |
| `BILLING_ORIGIN` | Existing account, wallet and Google billing service HTTPS origin |
| `LITELLM_ORIGIN` | Private LiteLLM HTTPS origin including its app prefix, when configured |
| `FINANCE_STRIPE_KEY` | Secret Manager reference used for live Stripe balance reads |
| `FINANCE_OPERATOR_SUBJECT` and `FINANCE_OPERATOR_AUDIENCE` | Google ID-token claims permitted to view cash balances |
| `LITELLM_ROUTER_KEY` | Secret Manager reference to a LiteLLM key limited to `GET /v1/models` |

The Aggregation job can send `POST /internal/catalog/refresh` with `{"run_id":"…"}` after it writes both projections. If the job and router use different service identities, grant the job Cloud Run Invoker on Routing. Routing also reads the latest release on demand with a 30-second cache.

`GET /internal/litellm/readiness` checks the database connection. `GET /internal/litellm/models` counts registered LiteLLM aliases in the current release using the discovery key.

The Monitor Finance tab loads the IAM-protected `GET /finance` page using the local Google Cloud operator session. It shows PostgreSQL readiness and filters the registered LiteLLM directory without an additional LiteLLM login. Monitor also sends the signed Google operator token in `X-Atheria-Operator-Identity` so Routing can verify the operator separately before fetching the Stripe balance. Cloud Run processes the `Authorization` header for service access.

Cloud Run service callers authenticate in `X-Serverless-Authorization`. The Google invocation and poll endpoints forward the user's established account bearer in `Authorization` to Wallet using fixed paths. A user-facing gateway must validate the desktop identity before issuing its own service-to-service request. Never distribute the service identity or supplier credentials with the desktop app.

`POST /app/inference/plan` accepts the catalog ID, a UUID request ID, the operation as listed in the catalog tasks, an input object and settings. The response identifies the supplier, the catalog release, and the matching LiteLLM alias when available. The plan does not invoke a model. Enabled non-Google operations need wallet reservation, request deduplication, provider-usage settlement, and an output contract before they can be submitted.
