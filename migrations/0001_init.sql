-- LibreTV Admin & Storage Schema for Cloudflare D1 (SQLite)
-- 兼容 Cloudflare D1 与本地 Node.js node:sqlite (DatabaseSync)

CREATE TABLE IF NOT EXISTS permission_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  allowed_source_ids TEXT NOT NULL DEFAULT '["*"]',
  allowed_source_tags TEXT NOT NULL DEFAULT '["*"]',
  allow_adult_sources INTEGER NOT NULL DEFAULT 0,
  feature_overrides TEXT NOT NULL DEFAULT '{}',
  delegated_switches TEXT NOT NULL DEFAULT '[]',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user', -- 'admin' | 'user'
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'disabled'
  group_id TEXT,
  custom_allowed_source_ids TEXT, -- NULL means inherit from group
  custom_allowed_source_tags TEXT, -- NULL means inherit from group
  allow_adult_sources INTEGER, -- NULL means inherit from group, 0/1 overrides
  feature_overrides TEXT NOT NULL DEFAULT '{}',
  delegated_switches TEXT, -- NULL means inherit from group, JSON object/array overrides
  user_preferences TEXT NOT NULL DEFAULT '{}',
  last_login_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (group_id) REFERENCES permission_groups(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  ip_address TEXT DEFAULT '',
  user_agent TEXT DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS data_sources (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  api_url TEXT NOT NULL,
  detail_url TEXT DEFAULT '',
  tags TEXT NOT NULL DEFAULT '["默认"]',
  is_adult INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 100,
  last_checked_at INTEGER,
  last_check_ok INTEGER,
  last_latency_ms INTEGER,
  last_status_code INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  auto_disabled_until INTEGER,
  last_error TEXT DEFAULT '',
  last_error_detail TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS global_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watch_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  show_identifier TEXT NOT NULL,
  vod_id TEXT DEFAULT '',
  title TEXT NOT NULL,
  episode_index INTEGER NOT NULL DEFAULT 0,
  total_episodes INTEGER NOT NULL DEFAULT 1,
  source_code TEXT DEFAULT '',
  source_name TEXT DEFAULT '',
  playback_position REAL NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  play_url TEXT DEFAULT '',
  ip_address TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, show_identifier)
);

CREATE TABLE IF NOT EXISTS search_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  username TEXT NOT NULL DEFAULT 'anonymous',
  keyword TEXT NOT NULL,
  sources_used TEXT NOT NULL DEFAULT '[]',
  result_count INTEGER NOT NULL DEFAULT 0,
  ip_address TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id);
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_data_sources_enabled_sort ON data_sources(enabled, sort_order);
CREATE INDEX IF NOT EXISTS idx_watch_history_updated_at ON watch_history(updated_at);
CREATE INDEX IF NOT EXISTS idx_watch_history_user_updated ON watch_history(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_search_logs_created_at ON search_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_search_logs_user_created ON search_logs(user_id, created_at);
