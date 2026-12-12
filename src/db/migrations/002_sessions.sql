-- Encrypted browser sessions for login sites (AES-256-GCM blob, same format as the old data/sessions/<site>.bin files).
CREATE TABLE IF NOT EXISTS sessions (
  site_id TEXT PRIMARY KEY,
  data BYTEA NOT NULL,
  updated_at TEXT NOT NULL
);
