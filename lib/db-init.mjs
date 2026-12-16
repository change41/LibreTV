/**
 * Cross-Runtime D1 SQLite Schema & Seed Initializer
 * Runs on both Cloudflare D1 (env.DB) and local Node.js D1-compatible SQLite adapter.
 */

import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PERMISSION_GROUPS,
} from './policy-engine.mjs';

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS permission_groups (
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
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    group_id TEXT,
    custom_allowed_source_ids TEXT,
    custom_allowed_source_tags TEXT,
    allow_adult_sources INTEGER,
    feature_overrides TEXT NOT NULL DEFAULT '{}',
    delegated_switches TEXT,
    user_preferences TEXT NOT NULL DEFAULT '{}',
    last_login_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (group_id) REFERENCES permission_groups(id) ON DELETE SET NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    ip_address TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS data_sources (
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
  )`,
  `CREATE TABLE IF NOT EXISTS global_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS watch_history (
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
  )`,
  `CREATE TABLE IF NOT EXISTS search_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT NOT NULL DEFAULT 'anonymous',
    keyword TEXT NOT NULL,
    sources_used TEXT NOT NULL DEFAULT '[]',
    result_count INTEGER NOT NULL DEFAULT 0,
    ip_address TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id)`,
  `CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_data_sources_enabled_sort ON data_sources(enabled, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_watch_history_updated_at ON watch_history(updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_watch_history_user_updated ON watch_history(user_id, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_search_logs_created_at ON search_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_search_logs_user_created ON search_logs(user_id, created_at)`,
];

const SCHEMA_VERSION_KEY = '_schemaVersion';
const SCHEMA_VERSION = '2026-12-16-v5';

const initializedLocalDbs = new WeakSet();
let remoteD1Ready = false;
let remoteD1InitPromise = null;

async function runBatch(db, statements) {
  if (!statements.length) return;
  if (typeof db.batch === 'function') {
    await db.batch(statements);
    return;
  }
  for (const stmt of statements) {
    await stmt.run();
  }
}

async function runFullDatabaseInit(db) {
  // Fast-path: if schema version already matches in an existing database, skip all 30+ DDL/seed queries (1 single RTT on cold start)
  try {
    const versionRow = await db
      .prepare('SELECT value FROM global_settings WHERE key = ?')
      .bind(SCHEMA_VERSION_KEY)
      .first();
    if (versionRow && (versionRow.value === SCHEMA_VERSION || versionRow.value === JSON.stringify(SCHEMA_VERSION))) {
      return;
    }
  } catch {
    // global_settings does not exist yet — proceed with full schema initialization
  }

  // Batch all CREATE TABLE / CREATE INDEX statements into a single D1 round-trip
  await runBatch(
    db,
    SCHEMA_STATEMENTS.map((sql) => db.prepare(sql))
  );

  // Idempotent migration for existing databases created before health-check columns existed
  try {
    const tableInfo = await db.prepare('PRAGMA table_info(data_sources)').all();
    const existingCols = new Set((tableInfo?.results || []).map((col) => col.name));
    const alterStatements = [];
    if (!existingCols.has('consecutive_failures')) {
      alterStatements.push(db.prepare('ALTER TABLE data_sources ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0'));
    }
    if (!existingCols.has('auto_disabled_until')) {
      alterStatements.push(db.prepare('ALTER TABLE data_sources ADD COLUMN auto_disabled_until INTEGER'));
    }
    if (!existingCols.has('last_error')) {
      alterStatements.push(db.prepare("ALTER TABLE data_sources ADD COLUMN last_error TEXT DEFAULT ''"));
    }
    if (!existingCols.has('last_latency_ms')) {
      alterStatements.push(db.prepare('ALTER TABLE data_sources ADD COLUMN last_latency_ms INTEGER'));
    }
    if (!existingCols.has('last_status_code')) {
      alterStatements.push(db.prepare('ALTER TABLE data_sources ADD COLUMN last_status_code INTEGER'));
    }
    if (!existingCols.has('last_error_detail')) {
      alterStatements.push(db.prepare("ALTER TABLE data_sources ADD COLUMN last_error_detail TEXT DEFAULT ''"));
    }
    if (!existingCols.has('tags')) {
      alterStatements.push(db.prepare('ALTER TABLE data_sources ADD COLUMN tags TEXT NOT NULL DEFAULT \'["默认"]\''));
    }
    alterStatements.push(
      db.prepare('CREATE INDEX IF NOT EXISTS idx_data_sources_auto_disabled ON data_sources(auto_disabled_until)')
    );

    const groupTableInfo = await db.prepare('PRAGMA table_info(permission_groups)').all();
    const groupCols = new Set((groupTableInfo?.results || []).map((col) => col.name));
    if (!groupCols.has('allowed_source_tags')) {
      alterStatements.push(db.prepare('ALTER TABLE permission_groups ADD COLUMN allowed_source_tags TEXT NOT NULL DEFAULT \'["*"]\''));
    }

    const userTableInfo = await db.prepare('PRAGMA table_info(users)').all();
    const userCols = new Set((userTableInfo?.results || []).map((col) => col.name));
    if (!userCols.has('custom_allowed_source_tags')) {
      alterStatements.push(db.prepare('ALTER TABLE users ADD COLUMN custom_allowed_source_tags TEXT'));
    }

    await runBatch(db, alterStatements);
  } catch {
    // Ignore if already migrated
  }

  const now = Date.now();

  // Check permission group count
  const groupCountRow = await db.prepare('SELECT COUNT(*) AS cnt FROM permission_groups').first();

  const seedStatements = [];

  if (!groupCountRow || Number(groupCountRow.cnt) === 0) {
    for (const grp of DEFAULT_PERMISSION_GROUPS) {
      seedStatements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO permission_groups
             (id, name, description, allowed_source_ids, allow_adult_sources, feature_overrides, delegated_switches, is_default, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            grp.id,
            grp.name,
            grp.description,
            JSON.stringify(grp.allowed_source_ids),
            grp.allow_adult_sources ? 1 : 0,
            JSON.stringify(grp.feature_overrides),
            JSON.stringify(grp.delegated_switches),
            grp.is_default ? 1 : 0,
            now,
            now
          )
      );
    }
  } else {
    try {
      const { results: existingGroups } = await db
        .prepare("SELECT id, name FROM permission_groups WHERE id IN ('grp_standard', 'grp_power', 'grp_restricted', 'grp_admin')")
        .all();
      const groupMap = new Map((existingGroups || []).map((g) => [g.id, g.name]));

      if (groupMap.get('grp_standard') === '默认普通组') {
        const stdDef = DEFAULT_PERMISSION_GROUPS.find((g) => g.id === 'grp_standard');
        seedStatements.push(
          db
            .prepare('UPDATE permission_groups SET name = ?, description = ?, updated_at = ? WHERE id = ?')
            .bind(stdDef.name, stdDef.description, now, 'grp_standard')
        );
      }

      if (groupMap.get('grp_power') === '高级观影组') {
        const pwrDef = DEFAULT_PERMISSION_GROUPS.find((g) => g.id === 'grp_power');
        seedStatements.push(
          db
            .prepare('UPDATE permission_groups SET name = ?, description = ?, updated_at = ? WHERE id = ?')
            .bind(pwrDef.name, pwrDef.description, now, 'grp_power')
        );
      }

      if (groupMap.get('grp_restricted') === '受限访客组' && !groupMap.has('grp_admin')) {
        seedStatements.push(
          db.prepare("UPDATE users SET group_id = 'grp_standard' WHERE group_id = 'grp_restricted'")
        );
        seedStatements.push(db.prepare("DELETE FROM permission_groups WHERE id = 'grp_restricted'"));
        const admDef = DEFAULT_PERMISSION_GROUPS.find((g) => g.id === 'grp_admin');
        seedStatements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO permission_groups
               (id, name, description, allowed_source_ids, allow_adult_sources, feature_overrides, delegated_switches, is_default, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              admDef.id,
              admDef.name,
              admDef.description,
              JSON.stringify(admDef.allowed_source_ids),
              admDef.allow_adult_sources ? 1 : 0,
              JSON.stringify(admDef.feature_overrides),
              JSON.stringify(admDef.delegated_switches),
              admDef.is_default ? 1 : 0,
              now,
              now
            )
        );
      }
    } catch {
      // Ignore if admin customized group names
    }
  }

  // Built-in data sources have been extracted to sources.example.json; fresh installs start clean.

  // Seed default global settings if missing, clean up removed keys, and record schema version
  for (const [key, value] of Object.entries(DEFAULT_GLOBAL_SETTINGS)) {
    seedStatements.push(
      db
        .prepare('INSERT OR IGNORE INTO global_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .bind(key, JSON.stringify(value), now)
    );
  }
  seedStatements.push(
    db.prepare("DELETE FROM global_settings WHERE key IN ('versionRepo', 'versionBranch', 'versionCheckUrl')")
  );
  // Upgrade legacy unmodified default 30-minute health check interval to 5 minutes
  seedStatements.push(
    db
      .prepare("UPDATE global_settings SET value = '5', updated_at = ? WHERE key = 'healthCheckIntervalMinutes' AND value = '30'")
      .bind(now)
  );
  seedStatements.push(
    db
      .prepare(
        `INSERT INTO global_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(SCHEMA_VERSION_KEY, SCHEMA_VERSION, now)
  );

  await runBatch(db, seedStatements);
}

export async function ensureDatabaseReady(db) {
  // Local Node.js SQLite adapter instances (including per-test :memory: DBs) carry `_sqlite`
  const isLocalSqlite = Boolean(db && db._sqlite);
  if (isLocalSqlite) {
    if (initializedLocalDbs.has(db)) return;
    await runFullDatabaseInit(db);
    initializedLocalDbs.add(db);
    return;
  }

  // Remote Cloudflare D1: env.DB is a new wrapper object per request, so cache readiness at isolate level
  if (remoteD1Ready) return;
  if (!remoteD1InitPromise) {
    remoteD1InitPromise = runFullDatabaseInit(db)
      .then(() => {
        remoteD1Ready = true;
      })
      .finally(() => {
        remoteD1InitPromise = null;
      });
  }
  await remoteD1InitPromise;
}
