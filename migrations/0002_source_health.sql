-- Incremental migration for existing Cloudflare D1 databases:
-- Adds automatic source health check failure counter and 1-day auto-disable columns.

ALTER TABLE data_sources ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE data_sources ADD COLUMN auto_disabled_until INTEGER;
ALTER TABLE data_sources ADD COLUMN last_error TEXT DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_data_sources_auto_disabled ON data_sources(auto_disabled_until);
