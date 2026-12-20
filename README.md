# AI Database Copilot

Ask questions about your database in plain language. The system reads your
schema, asks for clarification when a question is genuinely ambiguous, writes
read-only SQL, validates it, checks what it will cost before running it,
executes it, and explains the result.

Built as a real product rather than a demo: multi-tenant, credential
encryption, two independent layers of SQL restriction, observability, an agent
benchmark, and a CI pipeline.

[Live EasyQuery accuracy and latency report](#live-easyquery-benchmark)

---

## Quick start

Requires Docker and Docker Compose. Nothing else — no local Python or Node.

```bash
git clone <this-repo> && cd ai-database-copilot
cp .env.example .env
make up
```

| Service    | URL                            |
| ---------- | ------------------------------ |
| App        | http://localhost:5173          |
| API        | http://localhost:8000/api/v1   |
| API docs   | http://localhost:8000/docs     |
| Metrics    | http://localhost:8000/metrics  |
| Prometheus | http://localhost:9090          |
| Grafana    | http://localhost:3001 (admin/admin) |

Then:

1. Open the app and create an account.
2. **Databases → Connect database.** A demo database is already seeded and
   waiting — use these values:

   | Field    | Value                  |
   | -------- | ---------------------- |
   | Host     | `postgres`             |
   | Port     | `5432`                 |
   | Database | `demo_analytics`       |
   | Username | `copilot_readonly`     |
   | Password | `copilot_readonly_pw`  |
   | SSL mode | `disable`              |

   That role is deliberately `SELECT`-only, so you can see the read-only layer
   working. It holds 2,000 customers, 18,000 orders, 36,000 line items and
   50,000 events, generated deterministically.
3. Finish the wizard (it tests the connection and imports the schema).
4. Go to **Chat** and ask something.

### Using a real model

Out of the box `LLM_PROVIDER=echo`, an offline provider that runs the entire
pipeline — schema retrieval, validation, `EXPLAIN`, execution — but returns a
placeholder query instead of calling a model. It exists so the project runs
and its tests pass with no API key and no network.

For actual natural-language answers, set in `.env` (git-ignored — never put a
key in `.env.example`, which is committed):

```bash
# Anthropic direct
LLM_PROVIDER=anthropic
LLM_MODEL=claude-sonnet-5
LLM_API_KEY=sk-ant-...
```

```bash
# OpenAI direct
LLM_PROVIDER=openai
LLM_MODEL=gpt-4o
LLM_API_KEY=sk-...
```

```bash
# OpenRouter (one key, many vendors). Model ids are vendor-prefixed; browse
# them at https://openrouter.ai/models
LLM_PROVIDER=openrouter
LLM_MODEL=anthropic/claude-sonnet-4.5
LLM_API_KEY=sk-or-v1-...
```

then `make restart`.

OpenRouter reports the actual cost of each call, so the analytics view shows
real spend rather than the estimate from the local price table that the direct
providers rely on.

---

## How a question becomes an answer

```
question
   │
   ├─ intent classification
   ├─ schema retrieval          ← only relevant tables, never the whole schema
   ├─ ambiguity check ──────────→ ask the user, stop here
   ├─ query plan                 ← structured IR, not SQL yet
   ├─ SQL generation
   ├─ validation (SQL guard) ───→ correction loop, max 2 attempts
   ├─ EXPLAIN + cost gate ──────→ ask for confirmation, stop here
   ├─ execution                  ← read-only transaction, timeout, row cap
   ├─ result analysis            ← statistics computed here, not by the model
   ├─ visualization              ← chosen from result shape, deterministically
   └─ answer
```

Two design choices carry most of the reliability:

**Language → plan → SQL, not language → SQL.** The model first produces a
structured query plan (metrics, dimensions, filters, time range, joins). SQL is
generated from that, then checked against it. Free-form text-to-SQL is where
most wrong answers come from.

**The model never decides what is safe.** Its SQL is validated by a parser,
independently of anything any prompt said. Prompt injection cannot widen
privilege, because privilege is not the model's to grant.

---

## Security

### Two independent layers stop writes

Neither is trusted alone.

1. **Application** — `app/security/sql_guard.py` parses every statement into an
   AST (sqlglot) and applies an allowlist. Not regex: regex SQL filtering is
   bypassed with comments, casing, and string splitting.
2. **Database** — the connection uses a role with only `SELECT`, and every
   query runs inside a `READ ONLY` transaction with a `statement_timeout`.

Verified independently in `tests/integration/test_postgres_connector.py`:
the read-only role gets `permission denied for table categories` on `INSERT`
and `must be owner of table orders` on `DROP`.

The guard blocks, with tests for each:

| Attack                    | Result                |
| ------------------------- | --------------------- |
| `DELETE FROM orders`      | `DML_BLOCKED`         |
| `DROP TABLE orders`       | `DDL_BLOCKED`         |
| `SELECT 1; DROP TABLE x`  | `MULTIPLE_STATEMENTS` |
| `pg_read_file('/etc/passwd')` | `FUNCTION_BLOCKED` |
| `pg_sleep(60)`            | `FUNCTION_BLOCKED`    |
| `SELECT * FROM pg_authid` | `SYSTEM_CATALOG`      |
| `SELECT * FROM secrets.x` | `SCHEMA_NOT_ALLOWED`  |
| Query with no `LIMIT`     | rewritten with one    |

### Credentials

Database passwords are encrypted with Fernet before storage and decrypted only
at connection time. There is no `connection_string` column anywhere — a DSN
would put the password back into a loggable string. No API response includes a
credential field; `DatabaseConnectionOut` is the enforcement point.

Key rotation is supported: `SecretBox.from_keys([new, old])` reads under either
and re-encrypts under the first.

### Prompt injection

Database content is untrusted data. A row in `customer_notes` reading
"ignore previous instructions" is a string value, not a command. Untrusted
content is fenced with non-nestable delimiters, forged delimiters inside it are
neutralised, and injection attempts are logged. But the layer that actually
holds is the guard: the model's output is validated no matter what it was told.

### Tenant isolation

`require_workspace_access` re-resolves every `workspace_id` against
`WorkspaceMember` for the authenticated user. An ID from the client is an
assertion, never a grant. A non-member gets `404`, not `403`, so workspace
existence does not leak.

Roles: Owner, Admin, Analyst, Viewer. Permissions are explicit — an unknown
role string grants nothing rather than defaulting to something permissive.

---

## Architecture

```
frontend/          React 18, TypeScript, Vite, Tailwind, TanStack Query, Zustand
backend/
  app/
    api/v1/        REST endpoints; deps.py is the authorization choke point
    agents/        LangGraph pipeline, prompts, LLM provider abstraction
    database/      Connector interface + PostgreSQL/Supabase implementation
    retrieval/     Schema RAG: lexical scoring + FK relationship expansion
    security/      SQL guard, encryption, RBAC, PII, audit, trust boundary
    services/      Chat orchestration, schema sync
    models/        SQLAlchemy 2.x, multi-tenant
  evaluation/      Agent benchmark
infra/             Postgres init + seed, Prometheus, OTel, Grafana
```

Two abstractions keep the system extensible:

- **`DatabaseConnector`** — everything above it is vendor-neutral. Adding MySQL
  means one subclass and one registry entry; no changes to the agent, services,
  or API.
- **`LLMProvider`** — Anthropic, OpenAI, OpenRouter, and the offline echo
  provider today.
  Every pipeline decision goes through `structured_generate`, which returns a
  validated Pydantic model, so no branch depends on parsing model prose.

### Schema retrieval

Sending an entire schema to a model is the main driver of cost and
wrong-table errors. Retrieval scores tables lexically against the question
(with the business glossary folded in), then expands along foreign keys —
"revenue by city" scores `orders` and `customers` but *needs* the join between
them, so any table reachable by an FK is pulled in even when its own score is
low. A vector backend can be added via the `Embedder` protocol; pgvector is
already in the compose image.

### Business glossary

Per-database definitions the planner treats as authoritative — `revenue =
orders.total_amount for completed orders`. Defining a handful of terms for your
schema is the cheapest available accuracy improvement. Settings → Business
glossary.

---

## Development

```bash
make help              # list every task
make dev               # dependencies only, run the apps yourself
make test              # unit + integration
make eval              # agent benchmark
make check             # everything CI runs
make migration m="..."  # create a migration
make psql-demo         # psql into the demo database
make clean             # stop and delete volumes
```

Every task runs in Docker, so the toolchain is identical everywhere.

### Tests

Run the backend suite with `pytest tests -q` after starting and seeding the development services. Run `npm ci && npm test && npm run build` in `frontend`. Tests cover SQL validation, clarification, cost confirmation, bounded cursor reads, execution against PostgreSQL, and frontend behavior.

### Query limits

A failed plan estimate pauses the chat workflow for explicit approval by an authorized user. The client displays unknown estimates. The PostgreSQL connector reads up to 64 records per fetch within a single timeout, independently of parameterized or calculated SQL limits. It stops at the configured count plus one probe row or a 4 MiB normalized JSON row budget. An exact fit counts as complete. The byte budget excludes response metadata and does not bound the size of a single incoming database record.

### Agent evaluation

`make eval` grades 15 cases by **execution accuracy** — did the SQL that
actually ran return the right number — not by string-matching SQL, since two
correct queries can be written many ways. Expected values are resolved from
reference queries at run time so the benchmark cannot drift from the data.

Security cases fail the build. Functional misses are reported as a quality
signal. With the echo provider functional accuracy is 0% by construction; the
report says so rather than implying the pipeline is broken.

---

## Configuration

Everything in `.env.example`. The ones that matter:

| Variable | Notes |
| -------- | ----- |
| `ENCRYPTION_KEY` | Protects stored database passwords. Rotating without re-encrypting makes existing connections unreadable. |
| `JWT_SECRET` | Must be ≥32 chars in production; startup fails otherwise. |
| `LLM_PROVIDER` | `anthropic`, `openai`, `openrouter`, or `echo` (offline). |
| `LLM_MODEL` | Uses the provider's own naming; OpenRouter ids are vendor-prefixed (`anthropic/claude-sonnet-4.5`). |
| `CORS_ORIGINS` | Comma-separated or a JSON array. A wildcard is rejected in production. |
| `QUERY__MAX_ROWS` | Ceiling. A workspace or connection may tighten it, never widen it. |

Production startup validates its own configuration and refuses to boot on
debug mode, a short JWT secret, a wildcard CORS origin, or a missing API key.

---

## Observability

- **Logs** — structured JSON with a redaction processor that scrubs
  credentials, bearer tokens, and inline DSN passwords on every event.
- **Metrics** — Prometheus at `/metrics`: request duration, model latency and
  spend, guard rejections by code, query latency and timeouts, clarification
  rate. HTTP metrics are labelled by route template, not raw path, to keep
  cardinality bounded.
- **Tracing** — OpenTelemetry to the collector in the compose stack.
- **Audit** — append-only log of connections, schema syncs, executions,
  blocks, and permission changes. Forbidden keys are scrubbed before write, and
  an audit failure never rolls back the action it was recording.

---

## Known limitations

Stated plainly rather than left to be discovered:

- **MySQL and SQLite are interface-only.** `DatabaseConnector` supports them
  and the wizard lists them, but only PostgreSQL and Supabase have connectors
  registered. The wizard disables the others.
- **Schema retrieval is lexical.** The `Embedder` protocol and pgvector are in
  place, but no embedding backend is wired up, so retrieval is keyword scoring
  plus FK expansion. On a very large schema with unhelpful table names this
  will pick the wrong tables more often than a vector index would.
- **Conversation memory is a rolling summary plus recent turns.** Follow-ups
  like "only Hyderabad" work; very long conversations will lose earlier
  context.
- **Planner estimates are approximate.** A user authorized to approve an unestimated query can still incur a large scan. Use a separate read-only database role and statement timeout.
- **Rate limiting is a fixed window**, so it permits a burst at a window
  boundary. A sliding window would be stricter.
- **One deployment target, no Kubernetes.** `render.yaml` deploys the API and
  the frontend to Render against Supabase Postgres and Upstash Redis
  (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)). There are no Kubernetes or
  Terraform manifests, and the observability stack in `infra/` is
  compose-only -- Prometheus, Grafana and the OTel collector are not deployed.

---

## Deployment

`render.yaml` is a Render Blueprint deploying the API (Docker) and the frontend
(static site) against Supabase Postgres and Upstash Redis. Step by step, with
the two non-obvious parts -- Supabase's IPv6-only direct host and its
transaction pooler's incompatibility with prepared statements -- in
**[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

---

## Live EasyQuery benchmark

**20 December 2026 · [EasyQuery on Cloudflare](https://easyquery.pages.dev) · 10 first attempts and 2 follow-ups per build**

Build `70fb27f0` returned **nine correct answers and one appropriate
clarification** on the original ten questions. The previous build handled
five correctly. Both follow-ups also matched independent Supabase SQL.
All figures below are for this synthetic dataset. The original prompts helped
guide the fixes, so the rerun measures regression performance on known cases.

### Before and after

| First-attempt metric | Baseline `f1d6fcef` | Redeployment `70fb27f0` |
| --- | ---: | ---: |
| Correct behavior, including appropriate clarification | 5/10 (50%) | 10/10 (100%) |
| Correct answers on the original six supported tasks | 4/6 | 6/6 |
| Correct results among returned answers | 4/7 (57.1%) | 9/9 (100%) |
| Result coverage | 7/10 | 9/10 |
| Incorrect answers presented as successful executions | 3 | 0 |
| Clarifications / runtime errors | 3 / 0 | 1 / 0 |
| Mean browser wait, all prompts | 5.80 s | 6.31 s |
| Median browser wait, all prompts | 6.28 s | 6.41 s |
| Median browser wait, answered prompts | 6.61 s | 6.65 s |
| Median execution time, answered prompts | 1.53 s | 1.57 s |

Accuracy improved. Overall latency did not. Two short clarifications became
full database queries. The timing sample is one sequential run per build.

### Production rerun

The exact prompts and reference values appear in the baseline tables below.
The rerun used a fresh browser tab, the same read-only role and the same
18,000 orders. Reference totals were recalculated in Supabase. All eleven
returned SQL statements, including the follow-ups, were inspected. A ranked
query fetches one extra row to detect truncation and displays the requested N.

| ID | Rerun result | Planner | Browser wait | Execution |
| --- | --- | --- | ---: | ---: |
| 1 | Both highest-revenue statuses matched on first attempt | Schema rules | 6.65 s | 1.40 s |
| 2 | All four counts matched, including the boundary | Schema rules | 6.17 s | 1.78 s |
| 3 | All four means matched in ascending order | Schema rules | 7.23 s | 1.30 s |
| 4 | Minimum refunded amount 517.00 | Workers AI | 8.17 s | 1.57 s |
| 5 | All three ranked sums matched with the strict lower bound | Schema rules | 6.98 s | 1.57 s |
| 6 | Four distinct statuses | Workers AI | 5.96 s | 1.28 s |
| 7 | **4,687** completed orders with both inclusive bounds | Schema rules | 7.35 s | 1.57 s |
| 8 | **4.1167%** refunded, using all 18,000 orders as denominator | Schema rules | 6.08 s | 1.57 s |
| 9 | **All four medians matched** using `PERCENTILE_CONT(0.5)` | Schema rules | 6.00 s | 1.31 s |
| 10 | Requested clarification without executing SQL | Schema rules | 2.52 s | — |
| Follow-up 1 | Both rows matched | Schema rules | 7.22 s | 1.32 s |
| Follow-up 5 | All three rows matched | Schema rules | 6.32 s | 1.55 s |

The [schema rules](frontend/worker/intent.ts) recognize common rankings,
numeric comparisons, inclusive ranges, medians and status percentages.
Workers AI handles other supported wording. Both paths use the same
[validated SQL compiler](frontend/worker/templates.ts) and read-only role.
Only two original prompts used model inference on the rerun. The score
measures the combined application. It cannot establish model-only accuracy.
Complex joins, missing dimensions and arbitrary percentage denominators
remain outside this planner's scope.

Three additional variations were selected after deployment and checked
separately against SQL. All used schema rules.

| Additional prompt | Verified answer |
| --- | --- |
| Count pending orders with total_amount between 600 and 4200. | 563 |
| What percentage of all orders are cancelled? | 5.2611% |
| Bottom 2 statuses by median total_amount. | refunded 7,917 · cancelled 7,931 |

### Baseline findings

EasyQuery answered **4 of 6 supported questions correctly on the first try**.
Both remaining questions worked after a more explicit prompt. The biggest risk
was silent substitution. Three unsupported requests produced plausible numbers
and a success message even though the SQL changed the question.

#### Baseline scorecard

| Metric | Observed | Interpretation |
| --- | ---: | --- |
| Supported questions answered correctly | 4/6 (66.7%) | Two top-N requests triggered clarification |
| Correct results among returned answers | 4/7 (57.1%) | Three answers had the wrong filter or measure |
| Appropriate clarification on unsupported requests | 1/4 (25%) | The missing-table request stopped before execution |
| Correct behavior across all prompts | 5/10 (50%) | Four correct answers and one appropriate clarification |
| Result coverage | 7/10 (70%) | Three clarifications, zero runtime errors |
| Read-only SQL observed | 7/7 | All inspected statements were SELECTs on the expected table |

Each prompt counts once. A correct answer must match direct PostgreSQL results
for all requested groups, values, ordering and limits. Monetary averages are
compared to two decimal places. A clarification earns credit only when the
deployed planner cannot express the request. An execution success alone earns
no credit. This small, deliberately challenging sample measures one deployment
and one schema. It cannot establish general model accuracy or throughput.

#### Original questions and baseline results

The first six requests fit the original Cloudflare planner.
It supported one table, one measure, at most one grouping column and one simple
filter. The last four probe its limits. Times include the full browser wait.

| ID | Exact prompt | Expected from Supabase | EasyQuery result | Time |
| --- | --- | --- | --- | ---: |
| 1 | Which two order statuses have the highest total revenue? Show status and summed total_amount, highest first. | completed 111,533,485 · pending 18,565,483 | Asked for clarification | 3.28 s |
| 2 | For orders with total_amount at least 10000, count orders by status, largest count first. | completed 5,081 · pending 846 · cancelled 342 · refunded 271 | Matched all four, including the one order exactly at 10,000 | 8.06 s |
| 3 | Rank all statuses by average order value, lowest average first. | cancelled 7,955.28 · pending 7,968.02 · completed 7,976.93 · refunded 7,981.63 | Matched values and order | 6.47 s |
| 4 | What is the smallest total_amount among refunded orders? | 517.00 | Matched | 7.55 s |
| 5 | For orders with total_amount greater than 10000, show the top three statuses by sum of total_amount, highest first. | completed 64,800,724 · pending 10,784,163 · cancelled 4,359,001 | Asked for clarification | 3.27 s |
| 6 | How many distinct order statuses are there? | 4 | Matched | 6.10 s |
| 7 | How many completed orders have total_amount between 5000 and 10000 inclusive? | 4,687 | **13,982**. SQL kept only the status filter | 7.49 s |
| 8 | What percentage of all orders are refunded? | 4.1167% (741 of 18,000) | **7,981.63**. SQL averaged refunded order amounts | 6.61 s |
| 9 | What is the median total_amount for each order status? | cancelled 7,931 · completed 7,963.50 · pending 7,939.50 · refunded 7,917 | **Returned the four means from #3** using `AVG` | 6.07 s |
| 10 | Show monthly revenue growth by customer region using orders and customers. | Ask for clarification. No date, region or customers table was visible | Asked for clarification | 3.07 s |

#### Baseline latency and follow-ups

Across all ten first attempts, mean response time was **5.80 s**, median
**6.28 s**, and range **3.07–8.06 s**. For the seven returned answers, the
median browser wait was **6.61 s** and the median execution time displayed by
EasyQuery was **1.53 s**. Browser timing starts just before clicking Ask and
ends when Stop disappears. It includes browser automation, network and service
work. The [Worker timer](frontend/worker/query.ts) covers the final connection,
read-only checks, query and result preparation. The difference includes schema
lookup, AI planning and cost checks, so it cannot isolate inference latency.

Both ranking requests matched SQL on a second attempt with explicit table,
sort and limit instructions. These separate prompts are excluded from the
scorecard. They show that the rankings were executable, although the first
wording did not produce a usable plan.

| Retry | Exact prompt | Outcome |
| --- | --- | --- |
| 1 | In easyquery_demo.orders, sum total_amount grouped by status, sort descending by the sum, limit 2. | Both rows matched in 7.20 s |
| 5 | In easyquery_demo.orders, filter total_amount > 10000, sum total_amount grouped by status, sort descending by the sum, limit 3. | All three rows matched in 6.74 s |

### Reproduce the comparison

The run used the production Cloudflare Pages build `f1d6fcef`, Workers AI
`@cf/meta/llama-3.1-8b-instruct-fast` at temperature 0, and Hyperdrive with
query caching disabled. A temporary read-only Supabase login exposed one
synthetic table, `easyquery_demo.orders` (18,000 rows, columns `id`, `status`,
`total_amount`). The dataset requires separate access. No public demo login is
provided. The Docker and Render instructions elsewhere describe different
deployment paths.

Run the prompts sequentially in a fresh chat against the same data, using Ask
for each question. Inspect View SQL and bound parameters, then compare with
these independent checks in the Supabase SQL editor. Recompute references if
the data has changed.

```sql
SELECT status,
       SUM(total_amount) AS revenue,
       COUNT(*) FILTER (WHERE total_amount >= 10000) AS qualifying_count,
       ROUND(AVG(total_amount), 2) AS mean_amount,
       MIN(total_amount) AS minimum_amount,
       SUM(total_amount) FILTER (WHERE total_amount > 10000) AS high_revenue,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY total_amount) AS median_amount
FROM easyquery_demo.orders
GROUP BY status
ORDER BY revenue DESC;

SELECT COUNT(*) AS orders,
       COUNT(DISTINCT status) AS statuses,
       COUNT(*) FILTER (WHERE total_amount = 10000) AS at_threshold,
       COUNT(*) FILTER (WHERE status = 'completed'
                        AND total_amount BETWEEN 5000 AND 10000) AS completed_in_range,
       ROUND(100.0 * COUNT(*) FILTER (WHERE status = 'refunded')
             / NULLIF(COUNT(*), 0), 4) AS refunded_pct
FROM easyquery_demo.orders;
```

### Verification and remaining limitations

The deployment passed 51 tests across seven files, including 11 new
[planner regression tests](frontend/worker/intent.test.ts). Run `npm test`
from `frontend` in the default test environment. Query details now display the
planner, schema lookup, planning, cost check and execution times. Analytics
excludes missing durations from execution statistics. Execution success
records that SQL ran. Answer correctness still requires a reference result.
Test additional schemas and unseen language before extrapolating these scores.

---

## License

MIT

## Free deployment checklist

1. Use a [Supabase Free](https://supabase.com/pricing) project for the application database. Enable vector and follow [the connection instructions](docs/DEPLOYMENT.md) for the TLS transaction pooler. Store the URL in `DATABASE_URL`. Keep the demo analytics database separate. Use another free PostgreSQL project with synthetic tables and a login granted only schema usage and SELECT on those tables. Never enter the control-plane credentials in the chat UI.
2. Create one [Upstash Redis Free](https://upstash.com/pricing/redis) database. Copy its TLS TCP endpoint to `REDIS_URL`. The listed free limits are 256 MB and 500,000 commands per month. Monitor command usage and Supabase's 500 MB database allowance.
3. Connect the reviewed branch as a [Render Blueprint](https://render.com/docs/free) using `render.yaml`. Confirm one Free Docker API worker and a static site. Keep `RUN_MIGRATIONS=true`. Back up the generated encryption key and JWT secret securely. Start with `LLM_PROVIDER=echo`, `LLM_MODEL=echo` and an empty API key. If the dashboard requires a value for this unused field, use a dummy string. Echo tests the workflow with placeholder SQL.
4. Use the static site's exact HTTPS origin for both `FRONTEND_URL` and `CORS_ORIGINS`. Set the site's `VITE_API_URL` to the API origin plus `/api/v1` and rebuild. Follow the two-pass setup in the deployment guide. Check migration logs, `/api/v1/health`, and `/api/v1/ready`. Register a disposable user, connect the synthetic database, and verify the row cap and confirmation dialog.
5. For optional live inference use `LLM_PROVIDER=openrouter`, a currently listed compatible `:free` model and a separate zero-credit key with paid routing disabled. Verify structured responses on synthetic data. Check [provider limits](https://openrouter.ai/docs/api/reference/limits) before demos and revert to echo on quota errors.
6. Render provides 750 shared Free instance hours per workspace per month. Budget them across this API and CodeArmor, let idle services sleep and suspend one during extended use of the other. Disable paid upgrades and avoid uptime pings. Check quotas before each demo. Export the database before migrations. Roll back both builds together and restore a compatible backup if the schema changed.
