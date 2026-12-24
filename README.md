# target_scraper

Microservice that visits procurement/funding sites one at a time, keeps non-capital-intensive opportunities that are
not yet expired, and stores them in Postgres in the fixed 12-column format. The first run on a site uses an LLM to
**discover** a versioned skill file (scraping recipe). A human **approves** it, and later runs then execute it
deterministically with little LLM use. See [DESIGN.md](DESIGN.md) and [SPEC.md](SPEC.md).

## Run with Docker

```powershell
Copy-Item .env.example .env   # then set SCRAPER_API_KEY, POSTGRES_PASSWORD, LLM_API_KEY (and SESSION_KEY for login sites)
docker compose up -d --build  # starts postgres first, then the scraper once postgres is healthy
curl http://localhost:8085/api/v1/health
```

Volumes: `pgdata` (named volume, the Postgres data), `./data` (downloaded feed files), `./skills` (skill YAML),
`./logs`, `./test/fixtures` (recordings).

### Database (Postgres)

All scraper data lives in Postgres 16, run by the `postgres` service in `docker-compose.yml`: projects, runs, the
skill version index (the YAML stays as files under `./skills`, checked by sha256), review queue, attention items,
LLM usage, audit log and the encrypted login sessions (`sessions` table, same AES-256-GCM blob as before, so
`SESSION_KEY` is unchanged). The scraper connects with `DATABASE_URL`, which compose builds from `POSTGRES_PASSWORD`.
Postgres has no host port by default; to use `psql` from the host, uncomment the `ports` block of the service, or run
`docker exec -it target_scraper_pg psql -U scraper -d target_scraper`. Migrations in `src/db/migrations` run at boot.

Backup and restore:

```powershell
docker exec target_scraper_pg pg_dump -U scraper -Fc target_scraper > backup.dump
docker exec -i target_scraper_pg pg_restore -U scraper -d target_scraper --clean < backup.dump
```

**Moving from the old SQLite file** (`data/projects.db`, once): stop the scraper, start Postgres, copy, start again.
The copy runs in one transaction, keeps ids, checks row counts per table and moves `data/sessions/*.bin` into the
`sessions` table. It refuses a Postgres that already holds data, and only reads the SQLite file.

```powershell
docker compose stop scraper
docker compose up -d postgres
docker compose run --rm --no-deps scraper node dist/cli.js migrate-sqlite   # --file <path> for another file
docker compose up -d scraper
```
API docs: `http://localhost:8085/api/v1/docs`. Every route except `/health` and `/docs` needs header `x-api-key`.

## Run without Docker (Node and pm2)

Needs Node 22 or newer, Postgres 16 or newer with an empty `target_scraper` database, and pm2 (`npm install -g pm2`).
In `.env`, set the same values as for Docker plus `DATABASE_URL=postgres://<user>:<password>@127.0.0.1:5432/target_scraper`.

```bash
npm ci && npm run build
npx playwright install chromium     # only for sites read in a browser, and grants.gov's CSV download
pm2 start ecosystem.config.cjs      # target-scraper (API and daily run) and target-scraper-topics (Trending projects)
pm2 save
```

To update: `git pull && npm ci && npm run build && pm2 startOrReload ecosystem.config.cjs`. Topics are grouped by
themselves the first time; `node --env-file=.env dist/topics/main.js refit` does it by hand. Under pm2 the API
listens on this machine only; set `HOST=0.0.0.0` when starting pm2 to change that, with TLS in front.
Do not run the pm2 and Docker versions at the same time on one database.

## Calling the API from another program

The REST API (`/api/v1`, OpenAPI at `/api/v1/docs`) is the supported way for other programs to use the scraper.
Give each program its **own scoped key** instead of sharing the admin key.

**1. Create a key per program** in `.env`, then `docker compose up -d`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # one per key
```
```
SCRAPER_API_KEYS=reporting:read:<key1>;pipeline:run:<key2>
```

| Scope | Can call |
|---|---|
| `read` | every `GET`: projects, CSV export, runs, sites, skills, review, attention, usage; `POST /projects/select/estimate` |
| `run` | `read` + `POST /runs`, `POST /runs/:id/stop`, `POST /runs/:id/restart`, `POST /sites/:id/discover` and `POST /projects/select` (these spend LLM tokens) |
| `admin` | everything: sites, skill approve/reject, review/attention resolve. `SCRAPER_API_KEY` is this key, named `admin` |

**2. Call it.** Send the key in `x-api-key`. Optionally send your own `x-request-id` (8–64 of `A-Z a-z 0-9 . _ -`);
it is echoed back and written to the audit log.

```powershell
curl -H "x-api-key: <key1>" "http://127.0.0.1:8085/api/v1/projects?status=active&deadline_from=2026-12-15&limit=50"
```

TypeScript/Node: `clients/target-scraper-client` (no dependencies; `npm run build` there).

```ts
import { TargetScraperClient } from '@org/target-scraper-client';
const api = new TargetScraperClient({ baseUrl: 'http://127.0.0.1:8085', apiKey: process.env.SCRAPER_READ_KEY! });
const { items, total } = await api.listProjects({ status: 'active', q: 'evaluation', limit: 100 });
const { runId } = await new TargetScraperClient({ baseUrl: 'http://127.0.0.1:8085', apiKey: process.env.SCRAPER_RUN_KEY! })
  .runNow({ siteIds: ['ungm'] });                       // 202; poll with waitForRun(runId)
```

**Stop and restart a run** (run scope). `POST /runs/:id/stop` answers 202 at once; the run then ends as `aborted`
at its next step and keeps the calls it has saved. `POST /runs/:id/restart` stops it and starts it again with the
same sites and options, answering `{ "runId": "<new run>" }` (`null` if the old run is still stopping after 20
seconds; the new one starts once it has). The cooldown still applies, so sites that already finished are not read
again unless the run was forced. A finished run gives 409 `CONFLICT`. A restart counts towards `runsPerHour`; a
stop does not.

**Ask AI** (`POST /projects/select`, run scope): the LLM picks the projects that fit a plain-language need, from
the projects matching `filter` (same fields as `GET /projects`, default `status=active`), optionally narrowed to
`ids`. Check the cost first with `POST /projects/select/estimate` (read scope, no model call).

```powershell
curl -H "x-api-key: <key2>" -H "content-type: application/json" `
  --data '{"prompt":"M&E work on maternal health, outside the US","filter":{"deadline_from":"2026-12-20"}}' `
  http://127.0.0.1:8085/api/v1/projects/select
```
```json
{ "matches": [{ "id": 412, "score": 3, "reason": "…", "project": { "project_name": "…", "related_url": "…" } }],
  "considered": 640, "usage": { "input": 48210, "output": 1830 }, "costUsd": 0.0444, "model": "gpt-5.4-mini",
  "budget": { "dailyUsd": 2, "spent24hUsd": 0.31, "remainingUsd": 1.69 }, "requestId": "…" }
```

`score`: 3 strong fit, 2 good, 1 partial; sorted best first. In the TS client: `api.selectProjects({ prompt, filter })`
and `api.estimateSelect({ filter })`. Limits (`api.select` in `config/scraper.config.yaml`): rolling 24 h cap of
**$2 across all keys** (checked before any call, from the logged costs), at most 1,500 projects per request,
20 selections/hour per key, one at a time per key and 2 across keys, 180 s timeout. Every call is logged to
`GET /usage` as `site_id: api`, `purpose: project_select`.

Python (standard library only):

```python
import json, os, urllib.request
req = urllib.request.Request("http://127.0.0.1:8085/api/v1/projects?status=active&limit=50",
                             headers={"x-api-key": os.environ["SCRAPER_READ_KEY"]})
with urllib.request.urlopen(req, timeout=30) as r:
    data = json.load(r)          # {"items": [...12 contract columns...], "total": n}
```

**Guardrails the API enforces**

- **Scoped keys**: a `read` key gets 403 on writes. The audit log records the key's *name* as the actor; a name in
  the body (`by`, `approvedBy`) is kept only as `onBehalfOf`. Every call, failed sign-in and rate-limit hit is audited.
- **Ask AI** only sends real project rows the server reads itself (scraped text flattened, truncated and marked as
  data, never instructions), keeps only ids it sent, refuses to run when the model has no configured price (so the
  cap cannot be bypassed), and stops the remaining batches when the caller disconnects.
- **Strong keys only**: the server refuses to start with a key shorter than 32 characters or one that looks like a
  placeholder; `docker compose` refuses to start without `SCRAPER_API_KEY`. Keys are compared in constant time.
- **Rate limits** (`api.rateLimit` in `config/scraper.config.yaml`): 120 requests/min per key, 6 run starts/hour per
  key, 20 failed sign-ins/min per client address. Over the limit: `429` with `Retry-After`.
- **One run at a time**: a second `POST /runs` while one is running gets `409 RUN_IN_PROGRESS`. Runs also stay inside
  the token and wall-clock budgets in the config.
- **SSRF guard**: site `entryUrl` must be public http(s). Loopback, private, link-local (incl. cloud metadata
  `169.254.169.254`), `.local`/`.internal` names, single-label hosts and URLs with credentials are refused, after DNS.
- **Input limits**: zod-validated bodies and queries (unknown fields rejected on `/runs`, site ids are slugs, dates
  are `YYYY-MM-DD`, `limit` ≤ 1000 / 200), 256 KB body cap, generic `500` messages with details only in the logs.
- **Network exposure**: the container publishes 8085 on `127.0.0.1` only. To serve other machines set
  `SCRAPER_BIND=0.0.0.0` **and** put TLS in front (reverse proxy); the client refuses to send a key over plain HTTP
  to a non-local host unless `allowInsecureHttp` is set.
- **Client**: 30 s timeout per attempt, retries with backoff for reads and for `429`/`503` (honouring
  `Retry-After`), never re-sends a write after a network error, does not follow redirects.

Errors are always `{"error": {"code", "message"}}`: `UNAUTHORIZED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404,
`RUN_IN_PROGRESS`/`CONFLICT` 409, `VALIDATION` 400, `PAYLOAD_TOO_LARGE` 413, `RATE_LIMITED` and
`SELECT_BUDGET_EXCEEDED` 429, `INTERNAL` 500, `LLM_ERROR` 502, `SELECT_DISABLED` 503, `TIMEOUT` 504.

Offline test suite (zero network, zero tokens, real Chromium for the fetcher tests). It starts a throwaway Postgres
(`postgres-test`, data in RAM) and gives every test app its own schema, dropped afterwards:

```powershell
docker compose --profile test run --rm test
```

## Onboarding a site (Phase 1: `adb_cms`, `unwomen_pi`, seeded from `config/sites.yaml`)

1. `POST /api/v1/sites/:id/discover` → `202 {runId}`. The draft and dry-run report appear in `GET /api/v1/attention`.
2. Review `GET /api/v1/skills/:id/1`: sample rows, exclusions, fill rates, items to confirm by eye.
3. `POST /api/v1/skills/:id/1/approve {"approvedBy":"you"}`
4. `POST /api/v1/runs {"siteIds":["id"],"dryRun":true}` → inspect → scheduled runs take over (daily 05:00 IST).
5. Commit the fixtures saved under `test/fixtures/<id>/`.

CLI inside the container: `docker compose exec scraper node dist/cli.js discover --site adb_cms`
(`run [--site id] [--dry-run]`, `record --site id`, `migrate`, `migrate-sqlite`, `import-skill --site id --file recipe.yaml` to save a hand-edited recipe as a new draft for approval).

## CSV feed sites (`kind: csv_feed`, e.g. `grants_gov`)

No discovery or approval: the deterministic importer in `src/feeds/` runs as part of every normal run
(`npm run scrape`, cron or `POST /runs`). grants.gov downloads the Search Grants CSV export into
`data/grants_gov/` (kept 10 days) and imports NGO-eligible, non-expired rows with dedup. A second run on
the same day logs `grants.gov CSV for <date> already exists (...); skipping` and does nothing else.
Try it without saving: `npm run scrape -- --dry-run --site grants_gov`. Design: `DESIGN.md` D14.

## Run cooldown (token guard)

Each site is skipped if it last finished OK less than `cooldownHours` (default 10) ago; the skip reason shows the
last run and the next allowed time in IST. Override with `npm run scrape -- --force` (or `"force": true` on `POST /runs`).
Failed runs don't count, so a broken site can be retried immediately. Design: `DESIGN.md` D15.

## Topics (Trending projects, optional addon)

Groups the active calls into topics for Propper's "Trending projects": BERTopic's method rebuilt in Node
(`src/topics`): local embeddings (transformers.js, `Xenova/all-MiniLM-L6-v2`, cached in `data/models`), UMAP,
k-means with a distance cut-off for "not grouped", and keywords from c-TF-IDF re-ranked by embeddings. The
scraper's own LLM names each new topic (purpose `topic_name`, run id `topics:<run>`, own daily cap
`topics.dailyUsd`, default USD 0.10; over the cap the keywords are the name).

- **Its own container,** `topics` in docker-compose.yml (1.5 GB memory, 1 CPU). The scraper does not depend
  on it: stop or remove it and nothing else changes. It waits while a scraper run is going.
- **Schedule:** `topics.schedule` (default 05:30): a full re-fit on `topics.refitWeekday` (Monday), otherwise
  newly found calls go to the nearest topic. The first re-fit runs when the container starts with no topics.
  Topics that match last week's keep their id and name.
- **Own tables** (`topic_runs`, `topic_topics`, `topic_members`, `topic_embeddings`) and own migrations
  (`src/topics/migrations`, tracked in `topic_migrations`), applied only by the topics container.
  `projects` and `GET /projects` are untouched.
- **API (read scope):** `GET /api/v1/topics` (top `topics.topN` by calls first found in the last 7 days, then
  size; `notGrouped`) and `GET /api/v1/topics/:id/projects?limit=&offset=` (`{items: [{id, firstSeen}], total}`).
  Both answer 200 with nothing when off, before the first fit, or on any error.
- **Off switch:** `TOPICS_ENABLED=false` in `.env`.
- **By hand:** `docker compose run --rm --no-deps topics node dist/topics/main.js refit` (or `assign`).

## Web UI (optional addon)

`ui/` is a separate Express app with its own `package.json`. The scraper does not depend on it, and it runs on the
host, not in the container. It reads only the CSV exports in `data/` and the logs in `logs/`, and it starts runs
through `scripts/scrape.mjs`.

```powershell
npm run ui:install   # once
npm run ui           # http://127.0.0.1:8095  (UI_PORT to change; bound to localhost only)
```

- **Projects**: pick a dataset (newest `projects-*.csv` by default). Filter by deadline window, country (multi-country
  locations split; ISO inverted names such as "Moldova, Republic of" normalised), sector, consultant type, source
  site, published month, engagement length and expertise, plus keyword search. Facet counts update as you filter.
- **Ask AI**: describe what you need. Only the projects in the current filter go to `gpt-5.4-mini` (override with
  `UI_LLM_MODEL`; uses `LLM_API_KEY` from `.env`, OpenAI only), in batches of 120, capped at `UI_LLM_MAX_ROWS` (default
  1500). A token/cost estimate is shown before you send. Each match comes back with a fit score (1–3) and a reason.
- **Selection**: tick projects (or "Select all matches"). The selection is kept per dataset in the browser.
  "Export selected CSV" downloads them with the `ai_fit` / `ai_reason` columns.
- **Logs**: live view of `logs/*.log` plus UI-started runs and AI calls. Filter by level, source, site or text.
  "Start run" defaults to a dry run; a live run asks for confirmation.

### UI security

Each user runs the UI on their own machine. The server assumes other web pages in the same browser are hostile:

- **Host allow-list**: only `127.0.0.1`, `localhost` and `[::1]` (plus `UI_ALLOWED_HOSTS`) are answered, which
  blocks DNS-rebinding pages from reading data or starting runs.
- **Same-origin writes**: every POST must be `application/json` from the UI's own origin; simple cross-site
  POSTs and forms get 415/403.
- **Security headers**: strict Content-Security-Policy (no inline script or style), `frame-ancestors 'none'`,
  `nosniff`, `no-referrer`; `X-Powered-By` is off; API responses are `no-store`.
- **AI budget**: "Ask AI" is capped at `UI_LLM_DAILY_USD` per day (default 2.00), one selection at a time. Spend is
  kept in `data/ui-llm-spend.json`, so restarts do not reset it. Partial spend from a failed request is counted too.
- **Network access**: `UI_HOST` other than loopback refuses to start without `UI_TOKEN`. With a token, the UI prints
  a `/?token=...` link; opening it sets an HttpOnly, SameSite=Strict cookie. Scripts can send
  `Authorization: Bearer <token>`. Add the name or IP users type in the address bar to `UI_ALLOWED_HOSTS`.

| Variable | Default | What |
|---|---|---|
| `UI_PORT` / `UI_HOST` | `8095` / `127.0.0.1` | where the UI listens |
| `UI_TOKEN` | unset | shared secret, ≥ 24 chars; required when `UI_HOST` is not loopback |
| `UI_ALLOWED_HOSTS` | unset | extra `host[:port]` names to answer, comma-separated |
| `UI_LLM_DAILY_USD` | `2` | daily cap for Ask AI spend |
| `UI_LLM_MODEL` / `UI_LLM_MAX_ROWS` | `gpt-5.4-mini` / `1500` | model and per-request row cap |
| `UI_LLM_REASONING_EFFORT` | `none` (`minimal` for gpt-5/-mini/-nano) | sent as `reasoning_effort` for gpt-5 models |
| `UI_LLM_PRICE_INPUT` / `_OUTPUT` | `5` / `20` | USD per 1M tokens used for the cap when the model has no built-in price |

Tests: `npm --prefix ui test`.

## Layout

| Path | What |
|---|---|
| `src/config` | YAML + zod config, sites, extraction-context loader (F1) |
| `src/log` | pino logger with redaction, audit logger (F2) |
| `src/security` | env credential provider, AES-256-GCM session store (F3) |
| `src/db` | Postgres pool, schema/migrations, repository (F4), one-time `migrate-sqlite` copier |
| `src/llm` | provider adapter: OpenAI structured outputs, repair, retries, record/replay (F5) |
| `src/core` | budget guard (F6), orchestrator + scheduler (F15), errors, types |
| `src/browser` | Playwright fetcher, politeness, robots.txt, challenge detection (F7) |
| `src/extract` | cleaner (F8), prefilter / LLM extract / normalizer / validator / dedup pipeline (F11) |
| `src/pdf` | PDF enrichment (F12) |
| `src/skills` | skill schema + store (F9), executor (F10), discovery (F13), self-heal (F14) |
| `src/api` | Fastify REST API + OpenAPI (F16) |
| `clients/target-scraper-client` | typed host client (F19) |

## Deviations from SPEC (deliberate)

- **Postgres instead of SQLite (F4)**: data, including encrypted login sessions, is in Postgres so the scraper can be
  shared, backed up with standard tools and reached by other services. The schema keeps SQLite's value formats (ISO
  text timestamps, 0/1 flags) so API output and CSV exports are unchanged. The run lock, project upserts and skill
  version numbers are safe across processes (row locks and advisory locks). See "Database (Postgres)" above.
- **LLM secret guard**: SPEC says reject any prompt matching `/password|passwd|cookie/i`. Almost every page has a
  cookie banner or a "Forgot password?" link, so that rule would block every call. The guard instead rejects
  key/value-shaped secrets (`password: …`, `Cookie: sid=…`) and any credential value loaded in this process.
- **Models / output tokens**: pinned `gpt-5.4-mini` for both tiers (`gpt-5-mini` was retired by OpenAI on
  2026-12-12; the project's key has no `gpt-5` access). These are reasoning models, and reasoning tokens count
  against the output limit, so `maxOutputTokens` is 8000/16000 (not 2000/4000), with `reasoningEffort` set to
  none/low (`gpt-5.4-mini` rejects `minimal`). Pricing in the config is an estimate; check it against your contract.
- **Provider, model and key from `.env`**: `LLM_PROVIDER` (`openai` | `anthropic`), `LLM_MODEL` and `LLM_API_KEY`
  apply to both tiers; `LLM_CHEAP_*` / `LLM_SMART_*` (`_PROVIDER`, `_MODEL`, `_API_KEY`) override one tier. A provider
  set without a model gets `gpt-5.4-mini` or `claude-opus-5-5`. The key is read per call, never stored in the config
  (`OPENAI_API_KEY` still works for openai in older `.env` files). On
  Claude, `reasoningEffort` none/minimal becomes effort `low`, the system prompt is cached, and Opus 5.5 / Sonnet 5.5
  get server-side refusal fallbacks. Extraction, PDF enrich, `/projects/select` and topic naming all follow it; the
  UI's own "Ask AI" (`ui/lib/select.mjs`) still calls OpenAI directly.
- **Expired before LLM**: items whose listing deadline is already past are dropped before the LLM call, which saves
  tokens. The result is the same as in SPEC.
- **Per-item cache**: unchanged listing items, keyed `item:<url>` in `page_cache`, skip detail fetches and LLM calls
  on re-runs. This is how a second run costs ≤ 10% of the first.
- `/api/v1/docs` is public, so the Swagger UI can load in a browser. It holds the schema only, no data.
- `pdf-parse` is v2: v1.1.1 cannot parse any PDF on the Node 26 that ships in the Playwright image.
- Test fixtures under `test/fixtures/synthetic/` are hand-written copies of the Phase 1 page *shapes*, not
  recordings of the real sites. Real recordings come from discovery or `record`.
