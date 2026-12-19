# EasyQuery deployment record

Reviewed base `a7716be21c406c39b81a8c7de439d85c457175b0` on `cloudflare-migration`.
The Python service stays separate. Only the Pages demo build is in scope.

| Check | Result |
| --- | --- |
| First Pages preview | 259c321, 3f10e031-5ac5-4ce2-9013-3579297ec720, health 200, chat disabled 503 |
| D1 migration 0001 and analytics schema v1 | Staging D1 applied, PostgreSQL pending |
| Public access | Gallery only by default |
| Preview smoke test and rollback | Pending |
| Daily usage, CPU and ten representative workflows | Unmeasured |

## Release

Use one Pages project on the free plan. Build in frontend with Node 22,
VITE_EASYQUERY_DEMO=1 and VITE_API_URL=/api/v1. Run npm ci, npm test,
npx tsc -p tsconfig.worker.json and npm run build. Use Wrangler Pages direct
upload from frontend with dist and functions, first on a preview branch.
Do not enable a second deployment workflow. Check /, /examples/orders on
refresh, /api/v1/health, all examples, and denied POSTs before promotion.

Keep DEMO_ENABLED=0 until staging is ready. Set up independent preview
and production bindings in their corresponding Wrangler environments.
Use DB for D1, HYPERDRIVE for an isolated managed PostgreSQL database
and AI for Workers AI. Apply migrations/0001_demo.sql to fresh D1.
Provision analytics.sql only in an empty synthetic project. Use the
easyquery_reader login, TLS with origin verification, no caching and
no unrestricted network access. Check inherited PUBLIC grants, denied
writes, timeout and the three results before enabling queries.

For each environment use its exact stable HTTPS origin as SITE and
register a dedicated GitHub OAuth app at SITE/api/v1/auth/oauth/github/callback.
Store GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in that environment's
secret store. Add dedicated numeric GitHub IDs with separate workspace
IDs and enabled=1 in identities. No customer or production credentials.
Set DEMO_ENABLED=1 only for restricted validation. DAILY_AI_LIMIT=10
allows eight calls before cutoff per UTC day. Keep the public gallery
until ten runs, including retries, show safe CPU and account usage.
Verify approval replay rejection, missing estimates, truncation, cancellation,
session expiry and cross-workspace denial against actual bindings.

Export D1 and the synthetic schema separately and test restoration before
promoting. Record the tested SHA, deployment ID, usage and smoke checks here.
Rehearse rollback by switching to the gallery deployment and checking that
live calls fail closed. Check usage and errors after one day and one week.
