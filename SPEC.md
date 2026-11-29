# target_scraper — Technical Specification

**Version:** 1.0 (2026-11-29) · **Implements:** `DESIGN.md`
**Stack:** Node.js 20+, TypeScript (strict), Fastify, Playwright, better-sqlite3, node-cron, zod, pino, vitest, openai SDK (anthropic SDK later), pdf-parse, turndown + @mozilla/readability, js-yaml.

Each feature below is a self-contained unit of work, with its purpose, interfaces, behaviour, errors and acceptance criteria (AC). The build order follows the feature numbers; dependencies are listed for each one.

---

## Contents

| ID | Feature | Depends on |
|---|---|---|
| F0 | Project scaffold | — |
| F1 | Configuration and context loader | F0 |
| F2 | Logging and audit logger | F0 |
| F3 | Credential provider and session store | F1, F2 |
| F4 | SQLite repository and schema | F1 |
| F5 | LLM provider adapter | F1, F2, F4 |
| F6 | Budget guard | F1 |
| F7 | Browser pool and fetcher | F1, F6 |
| F8 | Page cleaner | F0 |
| F9 | Skill file schema and store | F4 |
| F10 | Skill executor | F3, F7, F8, F9 |
| F11 | Extraction pipeline | F5, F6, F8, F4 |
| F12 | PDF enrichment | F7, F11 |
| F13 | Discovery agent | F5, F7, F8, F9, F11 |
| F14 | Drift detection and self-heal | F9, F10, F13 |
| F15 | Run orchestrator and scheduler | F10–F14 |
| F16 | REST API | F15, F4 |
| F17 | Attention items | F4, F15 |
| F18 | Testing harness and fixtures | all |
| F19 | Packaging and host integration | F16 |
| F20 | Phase 1 site onboarding (ADB, UN Women) | all |

---

## F0 — Project scaffold

**Layout**
```
target_scraper/
  src/
    api/            # Fastify routes (F16)
    config/         # loaders + zod schemas (F1)
    core/           # orchestrator, scheduler, budget (F6, F15)
    browser/        # pool, fetcher (F7)
    extract/        # cleaner, prefilter, llm extractor, normalizer, validator, dedup (F8, F11)
    llm/            # provider adapter (F5)
    skills/         # schema, store, executor, discovery, selfheal (F9, F10, F13, F14)
    pdf/            # (F12)
    security/       # credentials, session store (F3)
    db/             # repository, migrations (F4)
    log/            # logger, audit (F2)
    index.ts        # boot
  config/
    scraper.config.yaml
    sites.yaml
  extractor_context.md
  skills/<site_id>/v<N>.yaml     # generated skill files
  data/projects.db                # SQLite (gitignored)
  data/sessions/                  # encrypted storageState (gitignored)
  test/fixtures/<site_id>/...     # HAR/HTML + recorded LLM responses
  Dockerfile
```

**Scripts:** `dev`, `build`, `start`, `test`, `test:live` (opt-in, hits the network), `migrate`, `discover -- --site <id>`, `run -- [--site <id>] [--dry-run]`.

**AC:** `npm run build` and `npm test` pass on a clean clone; `.gitignore` excludes `data/`, `.env`, `test/fixtures/**/*.har` containing cookies.

---

## F1 — Configuration and context loader

### `config/scraper.config.yaml`
```yaml
timezone: Asia/Kolkata
schedule: "0 6 * * *"            # cron, in timezone above
api:
  port: 8085
  apiKeyEnv: SCRAPER_API_KEY
db:
  path: data/projects.db
contextFile: extractor_context.md
llm:
  cheap: { provider: openai, model: "<pin at build>", maxOutputTokens: 2000 }
  smart: { provider: openai, model: "<pin at build>", maxOutputTokens: 4000 }
  pricing:                         # USD per 1M tokens, for cost estimates
    "<model>": { input: 0, output: 0 }
budgets:
  perSiteDefault:
    listingPages: 10
    detailPages: 50
    navRetries: 2
    loginAttempts: 2               # 1 try + 1 retry
    llmCalls: 60
    llmTokens: 150000
    selfHealAttempts: 1
    wallClockSec: 600
    requestDelayMs: [2000, 3000]
  globalCaps:
    listingPages: 25
    detailPages: 150
    navRetries: 3
    loginAttempts: 2
    llmCalls: 200
    llmTokensPerSite: 500000
    llmTokensPerRun: 500000
    wallClockSecPerRun: 3600
  discovery:
    pages: 15
    llmTokens: 300000
prefilter:
  excludeKeywords: ["civil works","construction of","supply and installation",
    "supply, installation","machinery","equipment installation","EPC",
    "rehabilitation of road","building works","procurement of vehicles"]
  includeOverrideKeywords: ["consultant","consulting services","technical assistance",
    "evaluation","assessment","study","training","capacity building","monitoring"]
pdf:
  maxPerProject: 1
  maxPages: 3
  maxChars: 12000
  namePattern: "(?i)(tor|terms of reference|rfp|eoi|call for proposal|cfp)"
userAgent: "target_scraper/1.0 (+contact: <org email>)"
```

### `config/sites.yaml` (seed; the API can also create sites)
```yaml
- id: adb_cms
  name: ADB CMS – Consulting Opportunities
  entryUrl: https://cms.adb.org
  hint: "Go to Consulting Opportunities; public listing only"
  auth: none
  attachments: false
  enabled: true
- id: unwomen_pi
  name: UN Women – Programme Implementation (current)
  entryUrl: https://www.unwomen.org/en/about-us/programme-implementation#current
  auth: none
  attachments: true
  enabled: true
```
Site schema: `id` (slug, unique), `name`, `entryUrl`, `hint?`, `auth: none|form|optional`, `credentialRef?` (required when auth ≠ none), `attachments: boolean`, `enabled`, `budgetOverrides?`.

### Context loader
```ts
interface ExtractionContext {
  columns: string[];           // parsed from #format, in order
  contextText: string;         // body of #context_for_extraction
  hash: string;                // sha256 of file, stored per run for audit
}
function loadContext(path: string): ExtractionContext;
```
- Parse sections by `#format` and `#context_for_extraction` headers (case-insensitive, `#`/`##` tolerated).
- Validate that `columns` equals the expected 12 columns: `id,dedup_hash,project_name,location,sector,expertise,consultant_type,engagement_period_months,published_date,deadline,related_url,scraped_at`. Fail boot on mismatch (the format is a contract).

**Rules:** Validate all config with zod at boot. Effective per-site budget = `min(perSiteDefault ⊕ site.budgetOverrides ⊕ skill.budget, globalCaps)`.

**AC:** invalid YAML or a missing field gives a readable boot error; budgets above a global cap are clamped and a warning is logged; a context-file change is picked up on the next run without a restart.

---

## F2 — Logging and audit logger

- `pino` JSON logs to stdout and `logs/scraper-YYYY-MM-DD.log`.
- **Redaction:** paths `*.password`, `*.username`, `*.cookie`, `*.storageState`, `headers.authorization`, `headers.cookie`, `x-api-key` → `[REDACTED]`.
- `AuditLogger.record(event: AuditEvent)` writes to the `audit_log` table (F4). Events: `credential_read`, `skill_drafted`, `skill_approved`, `skill_retired`, `skill_used_unapproved`, `run_started`, `run_finished`, `site_blocked`, `api_call` (method, path, status; no body).

**AC:** a unit test proves that logging an object containing credentials outputs no secret values.

---

## F3 — Credential provider and session store

```ts
interface Credential { username: string; password: string; extra?: Record<string,string>; }
interface CredentialProvider { get(ref: string): Promise<Credential>; }

class EnvCredentialProvider implements CredentialProvider {
  // ref "ADB_CMS" -> env CRED_ADB_CMS_USERNAME / CRED_ADB_CMS_PASSWORD
}
```
- The provider is chosen by `CREDENTIAL_PROVIDER` env (`env` default; `vault`, `azure-kv` and `aws-sm` later behind the same interface).
- Each `get()` → `audit_log` `credential_read {siteId, runId, ref}`.
- Values are only passed to Playwright `fill()`. **Never** included in LLM input, skill files, logs or the DB.

**SessionStore**
```ts
interface SessionStore {
  load(siteId: string): Promise<StorageState | null>;
  save(siteId: string, state: StorageState): Promise<void>;
  clear(siteId: string): Promise<void>;
}
```
- File `data/sessions/<siteId>.bin` = AES-256-GCM(JSON(storageState)), key from env `SESSION_KEY` (32 bytes, base64). IV per write, auth tag verified on read; on failure → `clear()` and re-login.

**AC:** round-trip encrypt/decrypt test; a tampered file is rejected; a missing env var for a `form` site raises `CredentialMissingError` → site status `auth_failed` with no retry.

*(Phase 1 sites are `auth: none`; F3 is built now for later sites.)*

---

## F4 — SQLite repository and schema

`better-sqlite3`, WAL mode, `foreign_keys=ON`, migrations in `src/db/migrations/NNN_*.sql`, run at boot.

```sql
CREATE TABLE sites (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, entry_url TEXT NOT NULL, hint TEXT,
  auth TEXT NOT NULL CHECK (auth IN ('none','form','optional')),
  credential_ref TEXT, attachments INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1, budget_overrides TEXT,
  status TEXT NOT NULL DEFAULT 'new',  -- new|ready|needs_approval|blocked|auth_failed|needs_manual_login
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- Output contract: the first 12 columns, in order
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_hash TEXT NOT NULL UNIQUE,
  project_name TEXT NOT NULL,
  location TEXT, sector TEXT, expertise TEXT, consultant_type TEXT,
  engagement_period_months REAL,
  published_date TEXT,      -- YYYY-MM-DD
  deadline TEXT,            -- YYYY-MM-DD (Asia/Kolkata date)
  related_url TEXT NOT NULL,
  scraped_at TEXT NOT NULL, -- ISO8601 first-seen timestamp
  -- internal
  site_id TEXT NOT NULL REFERENCES sites(id),
  last_seen_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired'))
);
CREATE INDEX ix_projects_site ON projects(site_id);
CREATE INDEX ix_projects_deadline ON projects(deadline);

CREATE TABLE project_sources (
  project_id INTEGER REFERENCES projects(id), run_id TEXT, url TEXT, seen_at TEXT,
  PRIMARY KEY (project_id, run_id)
);
CREATE TABLE project_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER REFERENCES projects(id),
  run_id TEXT, changed_fields TEXT NOT NULL,  -- JSON {field:{old,new}}
  changed_at TEXT NOT NULL
);
CREATE TABLE extraction_review (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, site_id TEXT, url TEXT,
  reason TEXT NOT NULL,   -- missing_mandatory|schema_invalid|low_confidence|parse_error
  payload TEXT,           -- JSON of partial record (no secrets)
  created_at TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE extraction_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, site_id TEXT, skill_version INTEGER,
  purpose TEXT,           -- classify_extract|discovery|selfheal|pdf_enrich|repair
  provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cached_tokens INTEGER, cost_usd REAL, prompt_hash TEXT,
  decisions TEXT,         -- JSON [{url, include, reason}]
  created_at TEXT NOT NULL
);
CREATE TABLE skill_versions (
  site_id TEXT REFERENCES sites(id), version INTEGER, status TEXT NOT NULL
    CHECK (status IN ('draft','approved','retired')),
  origin TEXT NOT NULL CHECK (origin IN ('discovery','selfheal','manual')),
  file_path TEXT NOT NULL, file_sha256 TEXT NOT NULL,
  dry_run_report TEXT,    -- JSON (F13)
  created_at TEXT NOT NULL, approved_by TEXT, approved_at TEXT, notes TEXT,
  PRIMARY KEY (site_id, version)
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY, trigger TEXT NOT NULL,  -- cron|api|cli
  dry_run INTEGER NOT NULL DEFAULT 0, context_hash TEXT,
  started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL,   -- running|completed|completed_with_errors|failed|aborted
  summary TEXT            -- JSON
);
CREATE TABLE site_runs (
  run_id TEXT REFERENCES runs(id), site_id TEXT REFERENCES sites(id),
  skill_version INTEGER, status TEXT NOT NULL,
  -- ok|discovery_drafted|budget_exceeded|auth_failed|needs_manual_login|drift_stopped|unapproved_recipe|error|skipped
  counts TEXT,            -- JSON {seen,new,updated,unchanged,excluded,expired,review}
  tokens INTEGER, cost_usd REAL, error TEXT,
  started_at TEXT, finished_at TEXT,
  PRIMARY KEY (run_id, site_id)
);
CREATE TABLE page_cache (
  site_id TEXT, url TEXT, content_hash TEXT, last_fetched_at TEXT,
  PRIMARY KEY (site_id, url)
);
CREATE TABLE attention_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  -- skill_awaiting_approval|drift_stopped|auth_failed|needs_manual_login|budget_exceeded|review_queue|unapproved_recipe_used
  site_id TEXT, ref TEXT, message TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, actor TEXT,
  site_id TEXT, run_id TEXT, details TEXT, created_at TEXT NOT NULL
);
CREATE TABLE run_lock (id INTEGER PRIMARY KEY CHECK (id=1), run_id TEXT, acquired_at TEXT);
```

### Repository API (selected)
```ts
upsertProject(rec: ProjectRecord, ctx: {runId, siteId}): 'new'|'updated'|'unchanged';
markExpired(today: string): number;           // status='expired' where deadline < today
isKnown(siteId: string, dedupHash: string): boolean;
getPageHash(siteId, url): string|null; setPageHash(siteId, url, hash): void;
queryProjects(filter): ProjectRow[];          // status='active' by default
exportCsv(filter): stream;                    // exactly the 12 columns, header row in contract order
```
**Upsert logic:** look up by `dedup_hash`. Not found → insert, `scraped_at = last_seen_at = now` → `new`. Found → compute `content_hash` over the 10 data fields; if it differs, update the fields, write `project_versions` with the diff → `updated`; else → `unchanged`. Always update `last_seen_at` and insert `project_sources`.

**AC:** migrations are idempotent; upsert is transactional; `exportCsv` header matches the context `columns` exactly; `markExpired` sets the status and never deletes rows.

---

## F5 — LLM provider adapter

```ts
type Tier = 'cheap'|'smart';
interface LlmRequest<T> {
  tier: Tier; purpose: string;
  system: string;             // static part (cache-friendly)
  user: string;               // dynamic part
  schema: z.ZodType<T>;       // structured output
  schemaName: string;
  maxOutputTokens?: number;
}
interface LlmResult<T> { data: T; usage: {input:number; output:number; cached:number}; model: string; }
interface LlmProvider { complete<T>(req: LlmRequest<T>, ctx: {runId, siteId, skillVersion?}): Promise<LlmResult<T>>; }
```
- **OpenAIProvider:** Structured Outputs (`response_format: json_schema`, generated from zod via `zod-to-json-schema`). Static `system` content goes first so prompt caching applies.
- **AnthropicProvider (later):** tool-use with `input_schema`; `cache_control` on the system block. Same interface.
- Factory picks the provider by config `llm.<tier>.provider`.
- **BudgetGuard check** (F6) **before** each call (estimated tokens = `ceil(chars/4)` + maxOutput). Reject → `BudgetExceededError`.
- **Validation:** parse with zod. On failure, make **one** repair call (cheap tier, sending the validation error and the bad JSON). If it fails again → `SchemaInvalidError` (the caller routes the item to `extraction_review`).
- **Retries:** 429/5xx/timeouts → 2 retries with backoff of 2 s and 8 s, honouring `retry-after`. 4xx (other than 429) → no retry.
- Log every call to `extraction_log` (tokens, cost from `pricing`, `prompt_hash = sha256(system+user)`).
- **Record/replay mode** (`LLM_MODE=record|replay|live`) for tests (F18): `replay` reads `test/fixtures/llm/<prompt_hash>.json`; a miss in replay mode → throw.

**AC:** switching `provider: anthropic` needs no code change outside `src/llm/`; a request with secrets-like strings matching `/password|passwd|cookie/i` in the `user` content triggers a guard error (defensive check); the cost estimate is stored for each call.

---

## F6 — Budget guard

```ts
class BudgetGuard {
  constructor(effective: SiteBudget, runBudget: RunBudget);
  consume(kind: 'listingPage'|'detailPage'|'llmCall'|'retry'|'login'|'selfHeal', n?: number): void; // throws BudgetExceededError
  reserveTokens(estimate: number): void;   // pre-call
  settleTokens(actual: number): void;      // post-call (adjusts reserve)
  remaining(): BudgetSnapshot;
  timeLeftMs(): number;
}
```
- Two levels: **site** (reset per site) and **run** (shared across sites).
- Wall-clock is enforced with an `AbortController` passed to Playwright and LLM calls.
- On `BudgetExceededError`: SiteRunner stops the site, keeps what was already saved, sets `site_runs.status='budget_exceeded'` and adds an attention item. The run continues with the next site unless the **run** budget is exhausted, in which case the remaining sites → `skipped`.

**AC:** unit tests for every counter, clamping to global caps, and the run-level token cap stopping later sites.

---

## F7 — Browser pool and fetcher

```ts
interface Fetcher {
  open(siteId: string, opts: {storageState?: StorageState}): Promise<SiteSession>;
}
interface SiteSession {
  page: Page;                                     // single tab per site
  goto(url: string, kind: 'listing'|'detail'): Promise<PageSnapshot>;
  fetchJson(url: string, init?: RequestInit): Promise<unknown>;   // tier 1/2 via page.request (shares cookies)
  download(url: string, maxBytes: number): Promise<Buffer>;       // for PDFs, in-memory
  captureNetwork(): NetworkLog;                    // XHR/fetch JSON responses (discovery)
  storageState(): Promise<StorageState>;
  close(): Promise<void>;
}
interface PageSnapshot { url: string; finalUrl: string; status: number; html: string; title: string; fetchedAt: string; }
```
- Chromium headless, one browser per run, **one context and one page per site**, closed after the site.
- **Politeness:** a random delay in `requestDelayMs` before each navigation or request to the same host; honest `userAgent`.
- **robots.txt:** for `auth: none` sites, fetch and cache per host per run; disallowed paths → skip with a log entry (no failure).
- **Retries:** navigation errors, timeouts and 5xx → retry with backoff (2 s, 8 s) up to `navRetries`; each retry consumes budget. 403/429 → one retry after 30 s, then `blocked`.
- **Bot challenge detection:** a page containing a CAPTCHA/challenge marker (`iframe[src*=captcha]`, `#challenge-form`, "verify you are human", Cloudflare interstitial title) → `SiteBlockedError` → site status `needs_manual_login` (auth sites) or `blocked`. **No bypass attempts.**
- Blocks images, fonts and media via `route()` to save bandwidth.
- Budget consumption: `listingPage`/`detailPage` per `goto` by kind.

**AC:** a delay is applied between consecutive requests (tested with a fake clock); a challenge fixture raises `SiteBlockedError`; downloads above `maxBytes` abort.

---

## F8 — Page cleaner

```ts
function cleanHtml(html: string, opts: {baseUrl: string; mode: 'listing'|'detail'; maxChars: number}): CleanPage;
interface CleanPage { markdown: string; links: {text: string; href: string}[]; contentHash: string; }
```
- `detail` mode: Mozilla Readability → main content → turndown markdown.
- `listing` mode: remove `nav, header, footer, script, style, noscript, svg, form[role=search]`, then convert to markdown, keeping tables.
- Resolve relative links to absolute; strip tracking params (`utm_*`, `fbclid`, `gclid`, session ids like `jsessionid`).
- Collapse whitespace; truncate to `maxChars` at a paragraph boundary (default 12 000 for detail pages, 20 000 for listing pages).
- `contentHash = sha256(markdown)` (used by `page_cache` to skip unchanged pages).

**AC:** snapshot tests on fixtures for both Phase 1 sites; output contains no `<script>` text; the hash is stable across runs for identical content.

---

## F9 — Skill file schema and store

### Schema (`skills/<site_id>/v<N>.yaml`)
```yaml
site_id: adb_cms
version: 3
tier: 3                       # 1 api/rss | 2 json-xhr | 3 static html | 4 interactive
generated_by: { origin: discovery, model: "<model>", at: "2026-11-30T06:00:00+05:30" }
auth:
  type: none                  # none | form
  # form example (never contains values):
  # login_url: https://example.org/login
  # steps:
  #   - { action: fill, selector: "#username", value: "{{cred.username}}" }
  #   - { action: fill, selector: "#password", value: "{{cred.password}}" }
  #   - { action: click, selector: "button[type=submit]" }
  # success_check: { selector: "a[href*=logout]" }
navigation:                   # steps to reach the listing from entry_url
  - { action: goto, url: "https://cms.adb.org/..." }
  - { action: click, selector: "text=Consulting Opportunities", optional: false }
  - { action: wait_for, selector: "table.results tr" }
listing:
  source: html                # html | json | rss
  item_selector: "table.results tbody tr"   # or json_path: "$.data[*]" for json
  sort: newest_first          # newest_first | deadline_asc | unknown (affects early-stop)
  pagination:
    type: next_button         # next_button | url_param | load_more | json_offset | none
    selector: "a.next"
    # url_param: { name: page, start: 1 }
    max_pages: 10
  fields:                     # deterministic mappings, relative to the item
    project_name: { selector: "td:nth-child(2) a", attr: text }
    related_url:  { selector: "td:nth-child(2) a", attr: href }
    location:     { selector: "td:nth-child(3)", attr: text }
    deadline:     { selector: "td:nth-child(5)", attr: text, parse: date, formats: ["dd MMM yyyy"] }
    published_date: { fallback: llm }
    sector:       { fallback: llm }
    expertise:    { fallback: llm }
    consultant_type: { fallback: llm }
    engagement_period_months: { fallback: llm }
detail:
  open: when_needed           # never | when_needed | always
  # when_needed = only if any llm-fallback field is still empty after listing extraction
  content_selector: "main"
attachments:
  enabled: false
  link_selector: "a[href$='.pdf']"
budget:                       # optional overrides, still clamped by global caps
  listingPages: 10
  detailPages: 50
drift_signatures:
  - { type: selector_present, selector: "table.results", where: listing }
  - { type: min_items, value: 1, where: listing_first_page }
  - { type: text_present, text: "Consulting", where: listing }
notes: "Public listing only; login-only fields left null."
```
- Validated with zod (`SkillFileSchema`). Template placeholders allowed: `{{cred.username}}`, `{{cred.password}}`, `{{cred.extra.<k>}}`, `{{today}}`, `{{page}}`. **The validator rejects any literal that matches a credential value** (checked at save time for `form` sites).

### SkillStore
```ts
latestApproved(siteId): SkillFile | null;
latestDraft(siteId): SkillFile | null;
saveDraft(siteId, skill, origin, dryRunReport): number;     // new version, writes YAML + row + attention item
approve(siteId, version, approvedBy, notes?): void;         // previous approved → retired; audit
reject(siteId, version, by, notes): void;                   // → retired
diff(siteId, vA, vB): string;                               // unified YAML diff
```
**AC:** versions are monotonic per site; only one `approved` version per site at a time; `file_sha256` is verified on load (a tampered file → refuse and add an attention item).

---

## F10 — Skill executor

```ts
interface ExecuteResult {
  candidates: Candidate[];           // raw items from listing (+detail if opened)
  pagesVisited: number;
  driftSignals: DriftSignal[];
  stoppedEarly: boolean; stopReason?: 'known_page'|'expired_page'|'max_pages'|'budget';
}
interface Candidate {
  url: string; fields: Partial<ProjectFields>;  // from deterministic mappings
  listingText: string;                          // item's cleaned text (for LLM)
  detail?: CleanPage;
}
async function executeSkill(skill: SkillFile, session: SiteSession, ctx: ExecCtx): Promise<ExecuteResult>;
```
**Behaviour**
1. **Auth** (`form`): load the session from SessionStore → check `success_check`; if it isn't satisfied, run the steps with credentials from F3. Failure → one retry → `AuthFailedError`. On success, save the session.
2. **Navigation steps** in order. A required step that fails → `DriftSignal{kind:'navigation'}`.
3. **Listing extraction** per page:
   - `html`: evaluate `item_selector`; apply field mappings; collect `listingText` per item via F8.
   - `json`/`rss`: fetch via `session.fetchJson` / an RSS parser; apply `json_path` mappings.
4. **Early stop** (only if `sort != unknown`): compute each item's `dedup_hash` (F11 rules); if **every** item on a page is already known **or** has `deadline < today` → stop.
5. **Pagination** per type until `max_pages`, the budget, or no next page.
6. **Detail pages** (`when_needed`/`always`): skip if `page_cache` hash is unchanged **and** the project is known. Otherwise `goto(detail)`, clean, attach to the candidate.
7. **Drift checks** after the first listing page: evaluate `drift_signatures`; also flag `zero_items` and `mapping_null_rate > 50%` for a mandatory field.

**AC:** deterministic on fixtures (no LLM needed); the early-stop test with a known page stops after 1 page; a broken selector fixture produces a drift signal and not a crash.

---

## F11 — Extraction pipeline

Input: `Candidate[]` · Output: per-item outcome `new|updated|unchanged|excluded|expired|review`.

### 11.1 Keyword pre-filter (zero tokens)
- Text = `project_name + listingText` (lowercased).
- If it matches any `excludeKeywords` **and** no `includeOverrideKeywords` → `excluded` (reason `prefilter:<keyword>`), logged in `extraction_log.decisions` with `model='prefilter'`.
- Otherwise → goes to the LLM.

### 11.2 LLM classify + extract (cheap tier, batched)
- Batch ≤ 10 candidates per call, each trimmed to ≤ 2 500 chars (listing text + detail excerpt).
- **System prompt (static, cached):** role; the full `contextText`; column definitions (below); the output rules; today's date is passed in the user part.
- **User part:** `today` and the items as `[{idx, url, known_fields, text}]`.
- **Output schema (zod):**
```ts
const ItemOut = z.object({
  idx: z.number().int(),
  include: z.boolean(),
  reason: z.string().max(200),            // why included/excluded vs context
  confidence: z.number().min(0).max(1),
  fields: z.object({
    project_name: z.string().nullable(),
    location: z.string().nullable(),                 // "Country[, State/Province]"
    sector: z.string().nullable(),                   // short label, e.g. "Health", "Gender", "Education"
    expertise: z.string().nullable(),                // comma-separated key expertise required
    consultant_type: z.enum(['individual','firm','ngo','either']).nullable(),
    engagement_period_months: z.number().nullable(),
    published_date: z.string().nullable(),           // YYYY-MM-DD
    deadline: z.string().nullable(),                 // YYYY-MM-DD
  })
});
const BatchOut = z.object({ items: z.array(ItemOut) });
```
- **Prompt rules:** don't invent values (null if absent); deterministic fields already present in `known_fields` are authoritative unless clearly wrong; convert durations ("6 weeks" → 1.5, "120 working days" → 6 at 20 days/month); interpret dates relative to the page's locale; `include=false` for construction, works, heavy machinery, equipment supply/installation, and goods-only procurement; `include=true` for consulting, research, evaluation, training, TA, grants/calls for proposals for programme implementation.
- `confidence < 0.5` → `review` (reason `low_confidence`) instead of storing.

### 11.3 Normalizer
- Trim and collapse whitespace; title-case `location` country names using an ISO country list where matched.
- Dates: parse with `luxon` in multiple formats → `YYYY-MM-DD`. A deadline with a time and timezone → convert to Asia/Kolkata and take the date.
- `related_url`: absolute, `https` preferred, tracking params stripped, fragment removed (except fragment-routed SPAs, flagged in the skill file).
- `engagement_period_months`: round to 1 decimal.

### 11.4 Validator
- **Mandatory:** `project_name` (≥ 5 chars) and `related_url` (valid http(s) URL). Missing → `review` (`missing_mandatory`).
- Dates must be valid; an invalid date → set to null and log a warning (not a rejection).

### 11.5 Expiry filter
- `today = DateTime.now().setZone('Asia/Kolkata').toISODate()`.
- `deadline != null && deadline < today` → `expired` (not stored as a new record; an existing record → `status='expired'`).
- `deadline == null` → kept.

### 11.6 Dedup and store
```ts
norm(s) = s.normalize('NFKC').toLowerCase()
  .replace(/\b(rfp|eoi|rfq|cfp|ref(erence)?\s*no\.?|call for proposals?|request for (proposals?|expressions? of interest)|selection of|recruitment of)\b/g,'')
  .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
normUrl(u) = lowercase host, strip tracking params, sort query params, drop trailing slash
dedup_hash = sha256(`${site_id}|${norm(project_name)}|${normUrl(related_url)}`)
```
- `Repository.upsertProject` (F4). After all sites: `markExpired(today)`.

**AC:** golden tests for `norm` and `normUrl`; a batch with 12 items splits into 2 calls; a prefilter-excluded item makes no LLM call; an item with a past deadline is never inserted; re-running the same fixture twice gives `unchanged` for all items and 0 LLM calls on the second run (page-cache plus known hash skip).

---

## F12 — PDF enrichment

Runs after F11 for **included** items only, when `site.attachments = true` **and** any of `expertise`, `consultant_type`, `engagement_period_months` is null.
1. Find attachment links on the detail page (`attachments.link_selector`) matching `pdf.namePattern`; take the first (≤ `maxPerProject`).
2. `session.download(url, 10 MB)` into memory → `pdf-parse` with `max: maxPages` → text. Never written to disk.
3. Empty or very short text (< 200 chars, likely scanned) → skip (no OCR).
4. Trim to `maxChars`; cheap-tier call with schema `{expertise, consultant_type, engagement_period_months}` (nullable), merged **only into null fields**.
5. Counts against `detailPages` (download) and `llmCalls`/tokens.

**AC:** a scanned-PDF fixture is skipped with no LLM call; only null fields are filled; no file is written under `data/` or tmp.

---

## F13 — Discovery agent

Triggered when a site has no approved skill (on a run) or by `POST /sites/:id/discover`. Uses the **smart** tier, within the `discovery` budget.

**Steps**
1. **Probe tier 1:** `GET robots.txt`, `sitemap.xml`; look for `<link rel=alternate type=application/rss+xml>`; try known patterns (`/feed`, `/rss`, `?format=json`). A valid feed with tender-like items → tier 1.
2. **Load the entry URL** in Playwright with `captureNetwork()` on. Apply the site `hint` (e.g. "go to Consulting Opportunities"): send the cleaned page plus a link list to the smart model → it returns the next action (`click`/`goto`) as structured output. Up to 5 navigation hops.
3. **Tier 2 check:** inspect captured XHR/fetch JSON responses; if one contains an array of objects with title-like and date-like keys → propose a `json` listing with `json_path` mappings and a pagination param.
4. **Tier 3/4:** with the listing page reached, send the cleaned HTML skeleton (tag/class outline, ≤ 15 000 chars) plus 3 sample items → the model proposes `item_selector`, field selectors, pagination and `sort`. Validate selectors by **executing** them: an item count ≥ 1 and a non-null rate for `project_name`/`related_url` ≥ 90%, else one refinement round with the errors.
5. Detect auth needs: login walls/redirects → `auth.type=form` with steps (selectors only). For `auth: none` sites, a login wall → note it in `notes` and continue with the public content.
6. Assemble the `SkillFile`, validate it with zod, and propose `drift_signatures` (landmark selector, min items, a stable text).
7. **Dry run:** run F10 + F11 with the draft (`dry_run=true`, **no writes to `projects`**), limited to 3 listing pages / 10 detail pages.
8. **Dry-run report** (stored in `skill_versions.dry_run_report`):
```json
{
  "tier": 3, "pages_visited": 3,
  "sample_rows": [ /* first 10 rows in the 12-column format */ ],
  "counts": {"seen": 34, "included": 27, "excluded": 5, "expired": 2, "review": 0},
  "exclusions": [{"project_name": "...", "reason": "..."}],
  "fill_rate": {"project_name":1.0,"related_url":1.0,"deadline":0.94,"expertise":0.6},
  "known_items_for_confirmation": [ /* 3–5 rows picked for eyeball check */ ],
  "fixtures_saved": ["test/fixtures/adb_cms/listing_p1.html", "..."],
  "tokens": 182340, "cost_usd": 0.0
}
```
9. `SkillStore.saveDraft(...)` → site status `needs_approval` → attention item `skill_awaiting_approval`.
10. Save fixtures (listing page 1, 2 detail pages, any PDF text) for F18, **with cookies and headers stripped**.

**AC:** discovery never writes to `projects`; it stops cleanly at the discovery budget with a partial report; it works on recorded fixtures in replay mode.

---

## F14 — Drift detection and self-heal

**Classification** of `DriftSignal`s from F10:
| Signal | Class |
|---|---|
| auth `success_check` fails after a login, login form changed | `auth` |
| required navigation step fails, landmark missing on the listing page | `navigation` |
| item selector returns 0 where the previous run had > 0; mandatory field null-rate > 50% | `selector` |

**Actions (D2a)**
- `auth` / `navigation` → **stop the site**: `site_runs.status='drift_stopped'`, attention item `drift_stopped`, save the current page as a fixture. No self-heal on scheduled runs. A human triggers `POST /sites/:id/discover` for a new draft.
- `selector` → if `selfHealAttempts` remain: the **SelfHealAgent** (smart tier) receives the old skill's `listing` section, the failing selector list and the current cleaned page skeleton → proposes a patched `listing`. The patch is validated by execution (as in F13 step 4). If valid → `saveDraft(origin='selfheal')` → **use it once for this run**: `site_runs.status='unapproved_recipe'`, attention `unapproved_recipe_used`, audit `skill_used_unapproved`. The approved version stays current until a human approves the draft.
- Self-heal fails → `drift_stopped`.

**AC:** a fixture pair (old/new HTML) demonstrates a successful selector heal; an auth-drift fixture never calls the LLM.

---

## F15 — Run orchestrator and scheduler

```ts
interface RunOptions { siteIds?: string[]; dryRun?: boolean; trigger: 'cron'|'api'|'cli'; }
async function startRun(opts: RunOptions): Promise<{runId: string}>;   // returns immediately, runs async
```
- **Lock:** `INSERT INTO run_lock(id,run_id,acquired_at) VALUES(1,?,?)`. If one exists → `409 RunInProgress`. A stale lock (older than `wallClockSecPerRun` + 5 min) → take over and log it.
- `runs` row with `context_hash`; reload context and config (hot).
- **Sequential** loop over enabled sites (ordered by `id` or the `siteIds` order):
  - skip sites with status `blocked|needs_manual_login|auth_failed` unless they are explicitly listed in `siteIds`
  - no approved skill → F13 discovery → `discovery_drafted`
  - else open session → F10 → F11 → F12 → F14 handling → `site_runs` row with counts, tokens, cost
  - errors are caught per site (`error`) and never abort the run
- After the loop: `markExpired(today)`, summary JSON in `runs.summary`, status `completed` / `completed_with_errors`, release the lock, close the browser.
- **Scheduler:** `node-cron` with `schedule` and `timezone` from config; `trigger='cron'`. Disabled when `SCHEDULER_ENABLED=false` (so the host can trigger via the API only).
- **Graceful shutdown:** on SIGTERM, abort the current site via AbortController, record `aborted`, release the lock.

**Summary JSON**
```json
{"sites":[{"site_id":"adb_cms","status":"ok","counts":{"seen":40,"new":6,"updated":2,"unchanged":30,"excluded":1,"expired":1,"review":0},"tokens":21000,"cost_usd":0.01}],
 "totals":{"new":9,"updated":2,"tokens":30500,"cost_usd":0.02},"expired_marked":4}
```

**AC:** a concurrent `POST /runs` returns 409; one site throwing doesn't stop the next; SIGTERM leaves no lock behind.

---

## F16 — REST API

Fastify, JSON, prefix `/api/v1`, header `x-api-key` checked with `crypto.timingSafeEqual` (except `/health`). Request bodies are validated with zod. OpenAPI generated via `@fastify/swagger` at `/api/v1/docs`.

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/health` | — | `{status:'ok', db:'ok', browser:'ok', version}` |
| GET | `/sites` | — | `Site[]` (with status, latest skill versions) |
| POST | `/sites` | `SiteInput` | `201 Site` |
| PUT | `/sites/:id` | `Partial<SiteInput>` | `Site` |
| POST | `/sites/:id/discover` | — | `202 {runId}` (discovery-only run) |
| POST | `/sites/:id/reset-status` | — | `Site` (clears blocked/auth_failed after a manual fix) |
| GET | `/skills/:siteId` | — | versions list with status and origin |
| GET | `/skills/:siteId/:version` | — | `{yaml, dry_run_report}` |
| GET | `/skills/:siteId/:version/diff?against=` | — | `text/plain` diff |
| POST | `/skills/:siteId/:version/approve` | `{approvedBy, notes?}` | `200` |
| POST | `/skills/:siteId/:version/reject` | `{by, notes}` | `200` |
| POST | `/runs` | `{siteIds?, dryRun?}` | `202 {runId}` / `409` |
| GET | `/runs?limit=` | — | recent runs |
| GET | `/runs/:id` | — | run + `site_runs` |
| GET | `/projects` | `site, status=active, deadline_from, deadline_to, sector, q, limit, offset` | `{items: Project12[], total}` |
| GET | `/projects/export` | same filters, `format=csv` | CSV, exactly 12 columns |
| GET | `/review` | `site, resolved=false` | review items |
| POST | `/review/:id/resolve` | `{by, action:'dismiss'|'accept', fields?}` | `accept` → upsert with the supplied fields (still validated) |
| GET | `/attention` | `resolved=false` | attention items (F17) |
| POST | `/attention/:id/resolve` | `{by}` | `200` |
| GET | `/usage?from=&to=&site=` | — | tokens and cost aggregated from `extraction_log` |

- `Project12` = exactly the 12 contract fields (internal columns are never exposed).
- Every mutating call → `audit_log` `api_call` with the actor (`approvedBy`/`by`, else `api`).
- Errors: `{error:{code, message}}`; codes `VALIDATION`, `NOT_FOUND`, `RUN_IN_PROGRESS`, `UNAUTHORIZED`.

**AC:** contract tests for every route; a missing or wrong API key → 401; the export header equals the context columns.

---

## F17 — Attention items

- Created by: F13 (`skill_awaiting_approval`), F14 (`drift_stopped`, `unapproved_recipe_used`), F3/F10 (`auth_failed`, `needs_manual_login`), F6 (`budget_exceeded`), F11 (`review_queue`: one aggregated item per site per run with a count).
- **Dedup:** don't create a duplicate unresolved item with the same `(kind, site_id, ref)`; update `message` and `created_at` instead.
- **Auto-resolve:** approving a skill resolves its `skill_awaiting_approval`; a later `ok` site run resolves that site's `drift_stopped`/`budget_exceeded`/`auth_failed`.

**AC:** `GET /attention` after a fresh discovery shows exactly one item per site.

---

## F18 — Testing harness and fixtures

- **vitest.** Layers:
  1. **Unit:** normalizers, hashing, budget guard, config, cleaner, crypto, schema validators.
  2. **Fixture integration:** Playwright `routeFromHAR` / a local static server serving `test/fixtures/<site>/*.html`; `LLM_MODE=replay` with `test/fixtures/llm/*.json`. Runs the full pipeline for each Phase 1 site **offline with zero tokens**.
  3. **Live smoke** (`npm run test:live`, manual or nightly): 1 listing page per site, real LLM, budget 20 k tokens; asserts ≥ 1 row with mandatory fields.
- **Recording:** `npm run record -- --site <id>` runs with `LLM_MODE=record` and saves HTML and LLM responses; scrubs cookies, auth headers and `Set-Cookie`.
- **Required regression cases:** early stop; prefilter exclusion; past-deadline drop; missing-deadline keep; dedup unchanged on re-run; selector drift → self-heal; auth drift → stop; budget exceeded mid-site; schema-invalid LLM output → repair → review.
- Coverage target: 80% lines for `extract/`, `skills/`, `core/`.

---

## F19 — Packaging and host integration

- **Dockerfile:** base `mcr.microsoft.com/playwright:v<pinned>-jammy`; `npm ci --omit=dev`; `node dist/index.js`; volume mounts for `/app/data`, `/app/skills`, `/app/logs`; `HEALTHCHECK` → `/api/v1/health`.
- **Windows (no Docker):** `npm ci && npx playwright install chromium && npm run build && npm start`; optionally run as a service via NSSM or pm2.
- **Env vars:** `SCRAPER_API_KEY`, `SESSION_KEY`, `OPENAI_API_KEY` (later `ANTHROPIC_API_KEY`), `CREDENTIAL_PROVIDER`, `CRED_<REF>_USERNAME/PASSWORD`, `SCHEDULER_ENABLED`, `LLM_MODE`, `LOG_LEVEL`.
- **Host-side client:** a small typed client `@org/target-scraper-client` (generated from OpenAPI or hand-written) with `runNow()`, `getRun()`, `listProjects()`, `exportCsv()`, `getAttention()`, `approveSkill()`.

**AC:** `docker compose up` gives a healthy `/health`; the host app can trigger a run and read projects using the client.

---

## F20 — Phase 1 site onboarding

### ADB CMS — Consulting Opportunities (`adb_cms`)
- `auth: none` (public-only). If discovery hits a login wall for some fields, it records them in `notes` and leaves the fields null.
- `hint`: "From cms.adb.org navigate to Consulting Opportunities; listing of consulting notices with country, expertise, deadline".
- Expected: tier 3–4; listing likely tabular with pagination; `detail.open: when_needed` for expertise and duration.
- `consultant_type`: map ADB terms (individual consultant → `individual`, firm → `firm`).
- `attachments: false`.

### UN Women — Programme Implementation, current calls (`unwomen_pi`)
- `auth: none`; entry `https://www.unwomen.org/en/about-us/programme-implementation#current`.
- Expected: tier 3; low volume; items link to PDFs or detail pages, often per country office.
- `attachments: true` (details in the call-for-proposal PDFs); `consultant_type` usually `ngo`.
- Deadlines may appear in the item text; otherwise in the PDF (F12 fills only null fields; **deadline enrichment from the PDF is also allowed for this site**, add `deadline` to the F12 schema when `site_id=unwomen_pi`).

### Onboarding checklist (per site)
1. `POST /sites` (or seed) → `POST /sites/:id/discover`.
2. Review `GET /skills/:id/1`: sample rows, exclusions, fill rates, known items (confirm by eye).
3. `POST /skills/:id/1/approve`.
4. `POST /runs {siteIds:[id], dryRun:true}` → inspect → normal scheduled runs.
5. Commit the recorded fixtures for regression.

### Parked: DevelopmentAid
Not onboarded until its ToS permits automated access or a member export/API/RSS is confirmed (tier 1 would then be preferred).

---

## Appendix A — Error taxonomy

| Error | Retry? | Site status / outcome |
|---|---|---|
| `NavigationTimeoutError`, 5xx | yes (`navRetries`) | `error` if exhausted |
| HTTP 403/429 | once after 30 s | `blocked` |
| `SiteBlockedError` (challenge/CAPTCHA) | no | `blocked` / `needs_manual_login` |
| `CredentialMissingError`, `AuthFailedError` | 1 login retry | `auth_failed` |
| `DriftError(auth|navigation)` | no | `drift_stopped` |
| `DriftError(selector)` | self-heal once | `unapproved_recipe` or `drift_stopped` |
| `BudgetExceededError` | no | `budget_exceeded` |
| `SchemaInvalidError` (LLM) | 1 repair | item → `extraction_review` |
| LLM 429/5xx | 2 with backoff | the item batch → `review` if exhausted |

## Appendix B — Definition of done (Phase 1)

- Both Phase 1 sites have an **approved** skill file produced by discovery and confirmed by eye.
- A scheduled daily run completes for both sites within budget; `GET /projects/export` returns valid 12-column CSV with only non-expired, non-capital-intensive projects.
- A second run on unchanged sites uses **≤ 10%** of the first run's tokens.
- The offline fixture test suite passes with zero network and zero tokens.
- No credential, cookie or API key appears in logs, skill files, fixtures or the DB (automated grep test).
