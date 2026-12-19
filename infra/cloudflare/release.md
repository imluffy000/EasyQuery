# EasyQuery deployment record

Reviewed base `a7716be21c406c39b81a8c7de439d85c457175b0` on `cloudflare-migration`.
The Python service stays separate. Only the Pages demo build is in scope.

| Check | Result |
| --- | --- |
| First Pages preview | 259c321, 3f10e031-5ac5-4ce2-9013-3579297ec720, health 200, chat disabled 503 |
| Production | [EasyQuery gallery](https://easyquery-synthetic.pages.dev), 2026-12-19 UTC, 62911de0630a8139a0f77e2de51ebb073f14a3b1, 35174037-6564-42a9-962e-827e799b5498 |
| D1 migration 0001 | Staging only. Export restored in memory with integrity check OK. |
| Supabase schema v1 | Dedicated easyquery-synthetic project, Data API disabled, RLS enabled. 18,000 orders, 13,982 completed, INR 111,533,485 completed revenue. Reader SELECT true, writes false. No password provisioned for reader. |
| Public access | Precomputed gallery only. No live data, OAuth or AI bindings. Health returned gallery, POST chat returned 503. Verified examples, SQL disclosure and refresh in a fresh browser tab. |
| Staging rehearsal | Deep link refresh passed. Re-uploaded prior identical gallery 29ba190 as 37722831, restored 62911de as 85d5acb7. Both health checks returned gallery. |
| Daily usage | D1 staging import reported 13 reads, 26 writes. No live model or Hyperdrive requests. Account-wide daily totals and CPU not measured. Ten live workflow measurements deferred while live queries are disabled. |
| CI | [GitHub run 50510410542](https://github.com/imluffy000/EasyQuery/actions/runs/50510410542). 35 frontend and Worker tests passed. |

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
