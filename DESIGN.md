# target_scraper — Design

**Status:** Agreed design (grilling session, 2026-11-29)
**Scope of Phase 1:** ADB CMS (Consulting Opportunities, public) and UN Women (Programme Implementation – current calls)
**Companion document:** `SPEC.md` (feature-by-feature technical specification)

---

## 1. Purpose

A periodically-run microservice that visits a configured list of procurement / funding websites **one at a time**, finds **projects an NGO could bid on** that are **not yet expired on the run date**, keeps only those that match the extraction context (non-capital-intensive work), and stores them in **Postgres** (originally SQLite) in a fixed 12-column format with **per-site dedup**.

For every website, the first run performs an AI-driven **discovery** that produces a versioned **skill file** (a deterministic scraping recipe). After a human approves it, later runs execute the skill file with minimal LLM use, which reduces token cost and errors.

The service is integrated into an existing Node.js project as a **separate microservice** reachable over REST.

## 2. Inputs

| Input | Source |
|---|---|
| Site list | `POST /sites` (or seeded from `config/sites.yaml`) |
| Credentials | Host project's secrets store; site config holds only `credential_ref` |
| Extraction context | `extractor_context.md` (output format + inclusion/exclusion context) |
| Guardrails, schedule, LLM models | `config/scraper.config.yaml` |

### 2.1 Extraction context (current)

```
#format
id,dedup_hash,project_name,location,sector,expertise,consultant_type,
engagement_period_months,published_date,deadline,related_url,scraped_at

#context_for_extraction
all the projects data which are not capital intensive like constructions of
any kind, heavy machinery and equipment installations
```

The context file is read at runtime, so it can change without code changes. Its `#format` header is the output contract; `#context_for_extraction` is injected into the relevance prompt.

## 3. Key decisions

| # | Area | Decision | Rationale |
|---|---|---|---|
| D1 | Runtime | Single **Node.js 20+ / TypeScript** service using **Playwright**; no Crawl4AI | One runtime to deploy and audit; target sites are login/form/JS-heavy |
| D2 | Skill files | LLM agent **drafts** a versioned skill file → dry-run → **human approves** → only approved versions run on schedule | Change control over autonomous behaviour; auditability |
| D2a | Breakage | Login/navigation change → **stop & alert**. Selector-only change → self-heal draft **used once, flagged** `unapproved_recipe` | Contain risk where credentials/flows are involved |
| D3 | Credentials | Resolved at runtime via `CredentialProvider` from host secrets (default: env vars) using `credential_ref`. Never in skill files, logs, or LLM prompts. Session state cached encrypted. CAPTCHA/OTP → `needs_manual_login` | SOX-grade secret handling; no bypass of bot controls |
| D4 | Record format | Exactly the 12 columns. **Mandatory:** `project_name`, `related_url`. Others nullable | User contract |
| D4a | Dedup | **Per site.** `dedup_hash = sha256(site_id \| norm(project_name) \| norm(related_url))`; deadline excluded so extensions update the row | Same tender on two portals stays two rows (by choice) |
| D4b | Expiry | Drop only if `deadline` present **and** `< run_date` (Asia/Kolkata). Missing deadline → keep | Avoid losing valid projects with poorly formatted pages |
| D4c | Audit | Sidecar tables: `project_sources`, `project_versions`, `extraction_log`, `extraction_review`, `runs`, `site_runs` | Traceability without changing the output format |
| D5 | Guardrails | Per-site budgets in skill file, bounded by global hard caps (see §6). Circuit breaker per site | Prevent token burn and runaway loops |
| D6 | LLM | `LlmProvider` adapter, two tiers (**cheap** / **smart**). **OpenAI** now, Anthropic later via config. Structured JSON output validated against schema | Vendor flexibility, cost control |
| D7 | Integration | Separate microservice, **REST API**, built-in **node-cron** (default daily 06:00 IST), single-run lock, API-key auth, Dockerfile | Isolation from host app; simple ops |
| D8 | Alerts | **Logs + API only**; `GET /attention` aggregates items needing a human | User choice; no extra credentials |
| D9 | Attachments | PDF reading **opt-in per site**: only for included projects missing fields; ≤1 PDF, first 3 pages, local text extraction, no OCR, in-memory | Biggest token-burn risk, tightly capped |
| D10 | Discovery tiers | Prefer: 1) API/RSS → 2) site's own JSON/XHR → 3) static HTML → 4) full browser interaction | Cheaper and more stable recipes |
| D10a | Politeness | 2–3 s between requests per site, one tab, honest UA, respect robots.txt for public pages | Compliance; avoid blocks |
| D11 | Phase 1 sites | ADB CMS Consulting Opportunities; UN Women. **DevelopmentAid parked** pending ToS confirmation | Legal/ToS risk on paid aggregator |
| D12 | ADB | **Public-only** (`auth: none`) | No stored ADB credentials |
| D14 | CSV feeds | Sites with `kind: csv_feed` skip discovery/skill files/self-heal/LLM and run a deterministic importer (`src/feeds/`). **grants.gov**: open Search Grants → click "Export results as .csv" → keep file as `data/grants_gov/grants-search-YYYYMMDDHHMM.csv` (run time, Asia/Kolkata) → filter **NGO-eligible** `applicant_types` (nonprofits with/without 501c3, unrestricted) → keyword prefilter on title + categories → expiry on `close_date`, else `forecasted_close_date` (stale forecasts dropped; no date → keep, per D4b) → mandatory check → per-site dedup upsert (D4a). Same-day file already present → site `skipped`, browser never opened. Files older than **10 days** pruned each run; dry run keeps no file. Breakage: button/download missing or a mapped column gone → `drift_stopped`; 0 rows or >20 MB → `error` + `feed_error` attention | One cheap, stable daily export beats page-walking 1,300 items; no tokens |
| D14a | robots.txt exception | simpler.grants.gov `robots.txt` disallows `/api/`; the export button calls it behind the scenes. **Accepted exception** (2026-12-10): one human-equivalent click per day, page navigations still robots-checked. Fallback if the button changes: official Simpler.Grants.gov API with a key via `credential_ref` | User-requested flow; minimal load; decision audited here |
| D4d | Relevance rule | The LLM excludes **only** capital-intensive work (construction/renovation/civil works, heavy machinery, equipment supply or installation). Non-capital services, studies, software, logistics are kept (2026-12-10: the earlier "goods-only procurement" clause made the model drop non-consulting services the context allows) | Prompt must not be stricter than `extractor_context.md` |
| D15 | Run cooldown | **Per site**: a site whose last **successful** (`ok`/`unapproved_recipe`), non-dry run finished < `cooldownHours` (default **10**, `scraper.config.yaml`) ago is `skipped` before any browser/LLM work, logging `last successful run <IST> (<h> ago); cooldown 10h, next allowed after <IST>; skipping`. Failed/drifted/blocked runs don't start the clock (retry right away). Dry runs neither count nor are blocked. `--force` (CLI / `npm run scrape`) or `"force": true` (`POST /runs`) bypasses. Last-run time = `site_runs.finished_at` (UTC), shown in IST | Prevents token burn from repeated manual runs without blocking recovery from failures |
| D13 | Testing | Approval = dry-run sample + counts + fill rates + eyeball-confirmed known items. Regression = offline fixture replay (HAR/HTML) + recorded LLM responses | Zero-token CI |

## 4. Architecture

```
                 ┌──────────────────────── target_scraper (microservice) ────────────────────────┐
 Host Node app ──► REST API (Fastify) ──► RunOrchestrator ──(sequential per site)──► SiteRunner     │
   (API key)     │        ▲                    │                                   │             │
                 │        │               Scheduler (node-cron, lock)              ▼             │
                 │        │                                         ┌──── approved skill? ────┐  │
                 │        │                                         │ yes                  no │  │
                 │        │                                   SkillExecutor          DiscoveryAgent
                 │        │                                         │  ▲ drift               │   │
                 │        │                                         │  └── SelfHealAgent ◄───┘   │
                 │        │                                         ▼                            │
                 │        │             BrowserPool (Playwright) · Fetcher · PdfReader           │
                 │        │                                         ▼                            │
                 │        │      PageCleaner → KeywordPreFilter → LlmExtractor (cheap tier)      │
                 │        │                                         ▼                            │
                 │        │            Normalizer → Validator → ExpiryFilter → Deduper           │
                 │        │                                         ▼                            │
                 │        └──────────── Repository (Postgres, node-pg)      ◄─────────────────────┤
                 │                                                                                │
                 │  Cross-cutting: BudgetGuard · CredentialProvider · SessionStore · AuditLogger │
                 └────────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 Run lifecycle

1. Scheduler (or `POST /runs`) acquires the run lock and creates a `runs` row.
2. For each enabled site, **in sequence**:
   1. Load the latest **approved** skill file. If none exists, run **Discovery** (draft + dry-run) and skip normal extraction for this site; the draft appears in `/attention`.
   2. Execute the skill: authenticate (if needed) → walk listing pages → collect candidate items → stop early when a whole page is known or expired.
   3. For new/changed items: clean page → keyword pre-filter → LLM batch classify + extract → normalize → validate mandatory fields → expiry filter → upsert with dedup.
   4. Optional PDF enrichment (if enabled for the site).
   5. On drift: classify (auth/navigation vs selector). Act per D2a.
   6. BudgetGuard enforces caps throughout; on breach → `budget_exceeded`, move to the next site.
3. Write the run summary; release the lock.

## 5. Skill file concept

A skill file is a YAML document per site, versioned and stored in `skills/<site_id>/v<N>.yaml` with a row in `skill_versions` (status: `draft` | `approved` | `retired`). It holds:

- site metadata and **access tier** (1–4)
- **auth** steps (with `{{cred.*}}` placeholders, never values)
- **listing** definition: entry URL / API endpoint, item selector or JSON path, pagination rule (`next_button`, `url_param`, `load_more`, `scroll` for infinite-scroll lists, `json_offset`, `none`), sort order assumption
- **field mappings**: selector/JSON path per column with a `fallback: llm` option
- **detail page** rules and an optional **attachments** rule
- **budget** overrides (≤ global caps)
- **drift signatures**: expected landmarks (e.g. heading text, minimum item count) used to detect breakage
- **provenance**: who/what generated it, model, date, approval by/at

Deterministic mappings are tried first; the LLM is only used for fields marked `fallback: llm`, for the relevance decision, and for free-text fields such as `expertise`.

## 6. Guardrails (defaults)

| Guardrail | Per site per run | Global hard cap |
|---|---|---|
| Listing pages | 10 | 25 |
| Detail pages | 50 | 150 |
| Navigation/HTTP retries | 2 (backoff 2 s, 8 s) | 3 |
| Login attempts | 1 retry → `auth_failed` | 2 |
| LLM calls (approved skill) | 60 | 200 |
| LLM tokens | 150 k | 500 k per run (all sites) |
| Self-heal attempts | 1 | 1 |
| Discovery | 15 pages / 300 k tokens | — |
| Wall clock | 10 min | 60 min per run |
| Request spacing | 2–3 s (ADB/UN Women) | — |

Token savers: early stop on known/expired pages, content-hash skip of unchanged detail pages, keyword pre-filter, batching (≤10 items per LLM call), cheap tier for routine calls, cleaned/trimmed markdown input, prompt caching of static prompt parts.

## 7. Data model (summary)

- `projects` — **exactly the 12 output columns** plus internal `site_id`, `last_seen_at`, `status` (`active`/`expired`), `content_hash`. Export uses the 12 columns only.
- `project_sources`, `project_versions` — audit trail of where/when a record was seen and how its fields changed.
- `extraction_review` — rejected or uncertain items (missing mandatory fields, schema failures, low-confidence relevance).
- `extraction_log` — per LLM call: run, site, skill version, provider, model, tokens, cost estimate, decision + reason.
- `sites`, `skill_versions`, `runs`, `site_runs`, `attention_items`, `page_cache`.

Full DDL in `SPEC.md` §F4.

## 8. Security and governance

- Credentials: reference-only, runtime resolution, never logged or sent to LLMs; every read logged (site, run, timestamp — no value).
- Session state (`storageState`) encrypted at rest (AES-256-GCM, key from secrets store).
- API protected with an API key (header `x-api-key`); constant-time comparison.
- Skill file approval records who approved, when, and the diff vs the previous version.
- All LLM calls logged with model and token counts for cost governance.
- No CAPTCHA or bot-detection bypass. Sites that require it are marked `needs_manual_login`.
- DevelopmentAid excluded until terms of service permit automated access.

## 9. Phase 1 site notes (to be verified by discovery)

| Site | Expected tier | Auth | Notes |
|---|---|---|---|
| ADB CMS – Consulting Opportunities | 3–4 | none (public-only) | Consulting by nature, so few exclusions. Login-only fields stay null. |
| UN Women – Programme Implementation (current) | 3 | none | Low volume; details mostly in PDFs, so **attachments enabled**. |
| DevelopmentAid | 2 or 4 | membership | **Parked**; bot protection observed; ToS check required. |

### 9.1 grants.gov field mapping (D14)

| Field | CSV source |
|---|---|
| `project_name` | `opportunity_title` |
| `related_url` | `url` (`simpler.grants.gov/opportunity/<uuid>`) |
| `published_date` | `post_date`, else `forecasted_post_date` |
| `deadline` | `close_date`, else `forecasted_close_date` |
| `location` | constant `United States` |
| `sector` | `funding_categories` as readable labels, `; `-joined |
| `expertise` | titles from `opportunity_assistance_listings`, `; `-joined |
| `consultant_type` | constant `ngo` (guaranteed by the eligibility filter) |
| `engagement_period_months` | null |

## 10. Out of scope (Phase 1)

Push notifications, cross-site dedup/merge, OCR, CAPTCHA handling, a UI (the host app consumes the API), DevelopmentAid.

## 11. Open items

- Confirm the host project's secrets store (default provider: env vars).
- Confirm the run frequency (default: daily 06:00 IST).
- Pin the OpenAI model names for the cheap and smart tiers at build time.
- DevelopmentAid ToS / member export options.
