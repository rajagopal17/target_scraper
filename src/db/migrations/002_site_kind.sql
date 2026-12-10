-- Source type per site: 'skill' (skill-file scraping) or 'csv_feed' (deterministic CSV export import).
ALTER TABLE sites ADD COLUMN kind TEXT NOT NULL DEFAULT 'skill' CHECK (kind IN ('skill','csv_feed'));
