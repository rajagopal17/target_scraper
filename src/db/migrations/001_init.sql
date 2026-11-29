CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, entry_url TEXT NOT NULL, hint TEXT,
  auth TEXT NOT NULL CHECK (auth IN ('none','form','optional')),
  credential_ref TEXT, attachments INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1, budget_overrides TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- Output contract: the first 12 columns, in order
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_hash TEXT NOT NULL UNIQUE,
  project_name TEXT NOT NULL,
  location TEXT, sector TEXT, expertise TEXT, consultant_type TEXT,
  engagement_period_months REAL,
  published_date TEXT,
  deadline TEXT,
  related_url TEXT NOT NULL,
  scraped_at TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES sites(id),
  last_seen_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired'))
);
CREATE INDEX IF NOT EXISTS ix_projects_site ON projects(site_id);
CREATE INDEX IF NOT EXISTS ix_projects_deadline ON projects(deadline);

CREATE TABLE IF NOT EXISTS project_sources (
  project_id INTEGER REFERENCES projects(id), run_id TEXT, url TEXT, seen_at TEXT,
  PRIMARY KEY (project_id, run_id)
);
CREATE TABLE IF NOT EXISTS project_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER REFERENCES projects(id),
  run_id TEXT, changed_fields TEXT NOT NULL,
  changed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS extraction_review (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, site_id TEXT, url TEXT,
  reason TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS extraction_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, site_id TEXT, skill_version INTEGER,
  purpose TEXT,
  provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cached_tokens INTEGER, cost_usd REAL, prompt_hash TEXT,
  decisions TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_versions (
  site_id TEXT REFERENCES sites(id), version INTEGER, status TEXT NOT NULL
    CHECK (status IN ('draft','approved','retired')),
  origin TEXT NOT NULL CHECK (origin IN ('discovery','selfheal','manual')),
  file_path TEXT NOT NULL, file_sha256 TEXT NOT NULL,
  dry_run_report TEXT,
  created_at TEXT NOT NULL, approved_by TEXT, approved_at TEXT, notes TEXT,
  PRIMARY KEY (site_id, version)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, trigger TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0, context_hash TEXT,
  started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL,
  summary TEXT
);
CREATE TABLE IF NOT EXISTS site_runs (
  run_id TEXT REFERENCES runs(id), site_id TEXT REFERENCES sites(id),
  skill_version INTEGER, status TEXT NOT NULL,
  counts TEXT,
  tokens INTEGER, cost_usd REAL, error TEXT,
  started_at TEXT, finished_at TEXT,
  PRIMARY KEY (run_id, site_id)
);
CREATE TABLE IF NOT EXISTS page_cache (
  site_id TEXT, url TEXT, content_hash TEXT, last_fetched_at TEXT,
  PRIMARY KEY (site_id, url)
);
CREATE TABLE IF NOT EXISTS attention_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  site_id TEXT, ref TEXT, message TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, actor TEXT,
  site_id TEXT, run_id TEXT, details TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_lock (id INTEGER PRIMARY KEY CHECK (id=1), run_id TEXT, acquired_at TEXT);
