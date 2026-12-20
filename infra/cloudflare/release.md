# EasyQuery on Cloudflare

The Pages project is `easyquery`. Production is https://easyquery.pages.dev
on branch `cloudflare-migration`. The staging alias is https://staging.easyquery.pages.dev.
Use one Wrangler deployment path from frontend. No Render, OpenRouter, Redis,
Hyperdrive or centrally hosted analytics database is required.

## Build and release

Set VITE_CLOUDFLARE=1 and VITE_API_URL=/api/v1. Run npm ci, npm test,
npx tsc -p tsconfig.worker.json and npm run build. Check dist/_routes.json
only includes /api/*. Run npx wrangler pages deploy dist --project-name easyquery
--branch staging. Check registration, logout, login, an empty dashboard, and
Workers AI before deploying the same build with --branch cloudflare-migration.
Use a prior known-good main application build for rollback. Never restore the
old gallery or its data bindings.

## Data boundaries

Only accounts, login sessions and rate-limit counters use D1. For a fresh
database the complete schema is in frontend/migrations/0001_demo.sql.
Preview and production DB bindings are separate. Keep GITHUB_CLIENT_ID and
GITHUB_CLIENT_SECRET in production Pages secrets only. The production GitHub
callback is https://easyquery.pages.dev/api/v1/auth/oauth/github/callback.

Use a TLS PostgreSQL endpoint on Neon, Supabase or Render, port 5432 or 6543,
with a dedicated non-admin role granted USAGE on approved schemas and SELECT
on the intended tables only. Credentials stay in tab memory and travel via
HTTPS to the Worker on requests requiring a database. Reload to disconnect.
The Worker uses verified TLS, read-only transactions and statement timeouts.
It sends the question, optional clarification, glossary and schema identifiers
and types to Workers AI. Result rows and connection credentials are excluded.
Saved SQL stays in local browser storage. Query history and analytics cover
the current tab. Do not save sensitive SQL on shared devices.

Queries use constrained plans for a single table with optional grouping and a
single filter. There is no unrestricted SQL execution. The default ceilings are
100 rows, 128 KiB, five seconds per statement, 20 model attempts per account
per UTC day and 90 attempts per deployment per UTC day in production.
Free plan quotas may exhaust earlier. There is no paid fallback.

## Supabase

Supabase signs its PostgreSQL certificates with its own CA. The Workers
runtime rejects them (`invalid peer certificate: UnknownIssuer`) and cannot be
given another CA, so a Supabase host typed into the form is never dialled
directly. It goes through one Hyperdrive config that trusts Supabase's CA:

1. Download the CA from Supabase: Project Settings, Database, SSL
   Configuration, Download certificate (`prod-ca-2021.crt`).
2. `npx wrangler cert upload certificate-authority --ca-cert prod-ca-2021.crt --name supabase-root-2021`
3. Create the config with the read-only login, session pooler port 5432,
   `--sslmode verify-full`, the CA id from step 2 and `--caching-disabled`.
4. Put its id in the `hyperdrive` binding in `wrangler.jsonc`, keep
   `SUPABASE_HOST` equal to the session pooler host and `SUPABASE_USER` equal
   to the origin login including the project suffix. Use port 5432 and the
   `postgres` database. Keep caching disabled. Store the same login's
   password with `npx wrangler pages secret put SUPABASE_PASSWORD --project-name easyquery`.

The form must then match that host, port, database, username and password exactly.
Hyperdrive supplies separate proxy credentials. The Worker checks the actual
PostgreSQL role and database before accessing the schema. To rotate a temporary
login, update Hyperdrive and the Pages secret together, update SUPABASE_USER
if the role changed, then redeploy. Reloading clears the form session only.
Any other Supabase database is refused. Neon and Render connect directly
with verified TLS as before. Preview deployments have no Supabase binding.

## Verification

2026-12-19. Staging sign-up, login, logout and a live Workers AI count plan
passed. Verified empty workspace and D1 schema. Both synthetic orders D1
databases were removed. The earlier Supabase seed is disconnected. A real
user-managed PostgreSQL role is needed to verify the full query round trip.
