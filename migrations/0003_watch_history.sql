-- LibreTV Migration 0003: 用户观看历史记录表（默认保留 30 天）
-- 兼容 Cloudflare D1 与本地 Node.js node:sqlite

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

CREATE INDEX IF NOT EXISTS idx_watch_history_updated_at ON watch_history(updated_at);
CREATE INDEX IF NOT EXISTS idx_watch_history_user_updated ON watch_history(user_id, updated_at);
