/**
 * Core Admin, Auth, Policy, Data Source & Retention Logging Service
 * Works strictly against the Cloudflare D1 prepared-statement interface (+ optional KV cache).
 */

import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_SOURCE_TAG,
  FEATURE_SWITCH_KEYS,
  FEATURE_SWITCH_META,
  clampHealthCheckPolicy,
  clampRetentionDays,
  computeRetentionCutoffs,
  evaluateSourceHealthTransition,
  isSafeExternalUrl,
  normalizeAllowedSourceTags,
  normalizeSourceTags,
  normalizeWatchHistoryEntry,
  resolveEffectiveUserConfig,
  safeJsonParse,
  sanitizeUserPreferenceUpdate,
} from './policy-engine.mjs';
import {
  SESSION_TTL_MS,
  generateId,
  generateSessionToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from './auth.mjs';
import { ensureDatabaseReady } from './db-init.mjs';

const CONFIG_KV_PREFIX = 'user_effective_config:';
const AUTH_STATUS_KV_KEY = 'auth_status:v1';
const HEALTH_META_LAST_RUN_KEY = '_healthCheckLastRunAt';
const HEALTH_META_LAST_SUMMARY_KEY = '_healthCheckLastSummary';
let lastPruneAt = 0;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // throttle automatic prune to once per hour
let healthCheckInFlight = null;

export class HttpError extends Error {
  constructor(status, message, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sanitizeUserRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    status: row.status,
    groupId: row.group_id || null,
    groupName: row.group_name || null,
    customAllowedSourceIds: safeJsonParse(row.custom_allowed_source_ids, null),
    customAllowedSourceTags: normalizeAllowedSourceTags(row.custom_allowed_source_tags),
    allowAdultSources:
      row.allow_adult_sources === null || row.allow_adult_sources === undefined
        ? null
        : Boolean(row.allow_adult_sources),
    featureOverrides: safeJsonParse(row.feature_overrides, {}),
    delegatedSwitches: safeJsonParse(row.delegated_switches, null),
    userPreferences: safeJsonParse(row.user_preferences, {}),
    lastLoginAt: row.last_login_at ? Number(row.last_login_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function sanitizeGroupRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    allowedSourceIds: safeJsonParse(row.allowed_source_ids, ['*']),
    allowedSourceTags: normalizeAllowedSourceTags(row.allowed_source_tags) ?? ['*'],
    allowAdultSources: Boolean(row.allow_adult_sources),
    featureOverrides: safeJsonParse(row.feature_overrides, {}),
    delegatedSwitches: safeJsonParse(row.delegated_switches, []),
    isDefault: Boolean(row.is_default),
    userCount: row.user_count !== undefined ? Number(row.user_count) : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function sanitizeSourceRecord(row, nowMs = Date.now()) {
  if (!row) return null;
  const autoDisabledUntil =
    row.auto_disabled_until !== null && row.auto_disabled_until !== undefined
      ? Number(row.auto_disabled_until)
      : null;
  const enabled = Boolean(row.enabled);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    apiUrl: row.api_url,
    detailUrl: row.detail_url || '',
    tags: normalizeSourceTags(row.tags),
    isAdult: Boolean(row.is_adult),
    isBuiltin: Boolean(row.is_builtin),
    enabled,
    sortOrder: Number(row.sort_order ?? 100),
    lastCheckedAt: row.last_checked_at ? Number(row.last_checked_at) : null,
    lastCheckOk:
      row.last_check_ok === null || row.last_check_ok === undefined
        ? null
        : Boolean(row.last_check_ok),
    lastLatencyMs:
      row.last_latency_ms !== null && row.last_latency_ms !== undefined
        ? Number(row.last_latency_ms)
        : null,
    lastStatusCode:
      row.last_status_code !== null && row.last_status_code !== undefined
        ? Number(row.last_status_code)
        : null,
    consecutiveFailures: Number(row.consecutive_failures || 0),
    autoDisabledUntil,
    isAutoDisabled: Boolean(!enabled && autoDisabledUntil && autoDisabledUntil > nowMs),
    lastError: row.last_error || '',
    lastErrorDetail: safeJsonParse(row.last_error_detail, null),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function getGlobalSettings(db) {
  await ensureDatabaseReady(db);
  const { results } = await db.prepare('SELECT key, value FROM global_settings').all();
  const settings = { ...DEFAULT_GLOBAL_SETTINGS };
  for (const row of results || []) {
    if (String(row.key).startsWith('_')) continue;
    settings[row.key] = safeJsonParse(row.value, row.value);
  }
  settings.watchHistoryRetentionDays = clampRetentionDays(
    settings.watchHistoryRetentionDays ?? settings.accessLogRetentionDays,
    30
  );
  delete settings.accessLogRetentionDays;
  settings.searchLogRetentionDays = clampRetentionDays(settings.searchLogRetentionDays, 7);
  const healthPolicy = clampHealthCheckPolicy(settings);
  settings.autoHealthCheckEnabled = healthPolicy.enabled;
  settings.healthCheckIntervalMinutes = healthPolicy.intervalMinutes;
  settings.healthCheckFailureThreshold = healthPolicy.failureThreshold;
  settings.healthCheckDisableHours = healthPolicy.disableHours;
  return settings;
}

export async function updateGlobalSettings(db, kv, patch) {
  await ensureDatabaseReady(db);
  if (!patch || typeof patch !== 'object') {
    throw new HttpError(400, '无效的设置参数');
  }

  const now = Date.now();
  const allowedKeys = new Set(Object.keys(DEFAULT_GLOBAL_SETTINGS));
  const normalizedPatch = { ...patch };
  if (normalizedPatch.watchHistoryRetentionDays === undefined && normalizedPatch.accessLogRetentionDays !== undefined) {
    normalizedPatch.watchHistoryRetentionDays = normalizedPatch.accessLogRetentionDays;
  }

  for (const [key, rawVal] of Object.entries(normalizedPatch)) {
    if (!allowedKeys.has(key)) continue;

    let value = rawVal;
    if (key === 'watchHistoryRetentionDays') {
      value = clampRetentionDays(rawVal, 30);
    } else if (key === 'searchLogRetentionDays') {
      value = clampRetentionDays(rawVal, 7);
    } else if (key === 'healthCheckIntervalMinutes') {
      value = clampHealthCheckPolicy({ healthCheckIntervalMinutes: rawVal }).intervalMinutes;
    } else if (key === 'healthCheckFailureThreshold') {
      value = clampHealthCheckPolicy({ healthCheckFailureThreshold: rawVal }).failureThreshold;
    } else if (key === 'healthCheckDisableHours') {
      value = clampHealthCheckPolicy({ healthCheckDisableHours: rawVal }).disableHours;
    } else if (key === 'defaultDelegatedSwitches') {
      value = Array.isArray(rawVal)
        ? rawVal.filter((k) => FEATURE_SWITCH_KEYS.includes(k))
        : [];
    } else if (key === 'siteName' || key === 'siteDescription') {
      value = String(rawVal || '').trim().slice(0, 120);
    } else {
      value = Boolean(rawVal);
    }

    await db
      .prepare(
        `INSERT INTO global_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(key, JSON.stringify(value), now)
      .run();
  }

  await invalidateAllConfigCache(db, kv);
  return getGlobalSettings(db);
}

async function invalidateUserConfigCache(kv, userId) {
  if (!kv || !userId) return;
  try {
    await kv.delete(`${CONFIG_KV_PREFIX}${userId}`);
  } catch {
    // Cache invalidation is best-effort
  }
}

async function invalidateAuthStatusCache(kv) {
  if (!kv) return;
  try {
    await kv.delete(AUTH_STATUS_KV_KEY);
  } catch {
    // Best-effort cache invalidation
  }
}

async function invalidateAllConfigCache(db, kv) {
  if (!kv) return;
  try {
    const { results } = await db.prepare('SELECT id FROM users').all();
    await Promise.all([
      invalidateAuthStatusCache(kv),
      ...(results || []).map((r) => invalidateUserConfigCache(kv, r.id)),
    ]);
  } catch {
    // Best-effort
  }
}

// ============================================================================
// Authentication & First-Run Admin Setup
// ============================================================================

export async function getAuthStatus(db, env = {}, kv = null) {
  const envAdminConfigured = Boolean(env?.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim().length > 0);

  // Fast edge KV cache hit: avoids D1 round-trip completely on Cloudflare Pages
  if (kv) {
    try {
      const cachedRaw = await kv.get(AUTH_STATUS_KV_KEY);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        const hasAdmin = Boolean(cached.hasAdmin);
        return {
          needsSetup: !hasAdmin && !envAdminConfigured,
          envAdminConfigured,
          siteName: cached.siteName || DEFAULT_GLOBAL_SETTINGS.siteName,
          siteDescription: cached.siteDescription || DEFAULT_GLOBAL_SETTINGS.siteDescription,
        };
      }
    } catch {
      // Fall through to D1
    }
  }

  await ensureDatabaseReady(db);
  const row = await db
    .prepare(
      `SELECT
         EXISTS(SELECT 1 FROM users WHERE role = 'admin') AS has_admin,
         (SELECT value FROM global_settings WHERE key = 'siteName') AS site_name,
         (SELECT value FROM global_settings WHERE key = 'siteDescription') AS site_description`
    )
    .first();

  const hasAdmin = Boolean(Number(row?.has_admin || 0));
  const siteName = row?.site_name
    ? safeJsonParse(row.site_name, DEFAULT_GLOBAL_SETTINGS.siteName)
    : DEFAULT_GLOBAL_SETTINGS.siteName;
  const siteDescription = row?.site_description
    ? safeJsonParse(row.site_description, DEFAULT_GLOBAL_SETTINGS.siteDescription)
    : DEFAULT_GLOBAL_SETTINGS.siteDescription;

  if (kv) {
    try {
      await kv.put(
        AUTH_STATUS_KV_KEY,
        JSON.stringify({ hasAdmin, siteName, siteDescription }),
        { expirationTtl: 3600 }
      );
    } catch {
      // Best-effort KV cache
    }
  }

  return {
    needsSetup: !hasAdmin && !envAdminConfigured,
    envAdminConfigured,
    siteName,
    siteDescription,
  };
}

export async function setupInitialAdmin(db, env, { username, password, displayName }, meta = {}, kv = null) {
  await ensureDatabaseReady(db);
  const status = await getAuthStatus(db, env);
  if (!status.needsSetup) {
    throw new HttpError(403, '系统已完成初始化，请直接登录', 'ALREADY_INITIALIZED');
  }

  const cleanUsername = String(username || '').trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
    throw new HttpError(400, '管理员用户名需为 3-32 位字母、数字、下划线或连字符');
  }
  if (typeof password !== 'string' || password.length < 6) {
    throw new HttpError(400, '密码长度至少需要 6 位');
  }

  const passwordHash = await hashPassword(password);
  const now = Date.now();
  const adminId = generateId('usr');
  const adminGroup =
    (await db.prepare("SELECT id FROM permission_groups WHERE id = 'grp_admin'").first()) ||
    (await db.prepare("SELECT id FROM permission_groups WHERE id = 'grp_power'").first());

  await db
    .prepare(
      `INSERT INTO users
       (id, username, display_name, password_hash, role, status, group_id, feature_overrides, user_preferences, last_login_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 'active', ?, '{}', '{}', ?, ?, ?)`
    )
    .bind(
      adminId,
      cleanUsername,
      String(displayName || cleanUsername).trim().slice(0, 64),
      passwordHash,
      adminGroup?.id || null,
      now,
      now,
      now
    )
    .run();

  // Create session
  const session = await createSession(db, adminId, meta);
  const userRow = await getUserRowWithGroup(db, adminId);
  await invalidateAuthStatusCache(kv);

  return {
    token: session.token,
    user: sanitizeUserRecord(userRow),
  };
}

async function ensureEnvAdminUser(db, env) {
  const envPassword = env?.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim();
  if (!envPassword) return null;

  const envUsername = (env?.ADMIN_USERNAME && String(env.ADMIN_USERNAME).trim()) || 'admin';
  const existing = await db.prepare('SELECT * FROM users WHERE username = ?').bind(envUsername).first();
  if (existing) {
    return { user: existing, envPassword };
  }

  const now = Date.now();
  const adminId = generateId('usr');
  const passwordHash = await hashPassword(envPassword);
  const adminGroup =
    (await db.prepare("SELECT id FROM permission_groups WHERE id = 'grp_admin'").first()) ||
    (await db.prepare("SELECT id FROM permission_groups WHERE id = 'grp_power'").first());
  await db
    .prepare(
      `INSERT INTO users
       (id, username, display_name, password_hash, role, status, group_id, feature_overrides, user_preferences, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 'active', ?, '{}', '{}', ?, ?)`
    )
    .bind(adminId, envUsername, '系统管理员', passwordHash, adminGroup?.id || null, now, now)
    .run();

  const created = await db.prepare('SELECT * FROM users WHERE id = ?').bind(adminId).first();
  return { user: created, envPassword };
}

export async function loginWithCredentials(db, env, { username, password }, meta = {}) {
  await ensureDatabaseReady(db);
  const cleanUsername = String(username || '').trim();
  if (!cleanUsername || typeof password !== 'string' || password.length === 0) {
    throw new HttpError(400, '请输入用户名和密码');
  }

  // If ADMIN_PASSWORD env var is configured, it always overrides that admin account's password
  const envAdmin = await ensureEnvAdminUser(db, env);
  let userRow = await db.prepare('SELECT * FROM users WHERE username = ?').bind(cleanUsername).first();

  if (!userRow) {
    throw new HttpError(401, '用户名或密码错误', 'INVALID_CREDENTIALS');
  }

  if (userRow.status !== 'active') {
    throw new HttpError(403, '该账号已被管理员禁用', 'USER_DISABLED');
  }

  let valid = false;
  if (envAdmin && userRow.username === envAdmin.user.username) {
    // Compare directly in constant-time via SHA-256 digest equality
    const [a, b] = await Promise.all([sha256Hex(password), sha256Hex(envAdmin.envPassword)]);
    valid = a === b;
  } else {
    valid = await verifyPassword(password, userRow.password_hash);
  }

  if (!valid) {
    throw new HttpError(401, '用户名或密码错误', 'INVALID_CREDENTIALS');
  }

  const now = Date.now();
  await db
    .prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?')
    .bind(now, now, userRow.id)
    .run();

  const session = await createSession(db, userRow.id, meta);
  const fullUser = await getUserRowWithGroup(db, userRow.id);

  return {
    token: session.token,
    user: sanitizeUserRecord(fullUser),
  };
}

export async function createSession(db, userId, meta = {}) {
  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, ip_address, user_agent, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      tokenHash,
      userId,
      String(meta.ipAddress || '').slice(0, 64),
      String(meta.userAgent || '').slice(0, 256),
      expiresAt,
      now
    )
    .run();

  return { token, expiresAt };
}

export async function getSessionUser(db, token) {
  if (!token) return null;
  await ensureDatabaseReady(db);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();

  const row = await db
    .prepare(
      `SELECT u.*, g.name AS group_name, s.expires_at AS session_expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN permission_groups g ON g.id = u.group_id
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first();

  if (!row) return null;
  if (Number(row.session_expires_at) < now) {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  if (row.status !== 'active') return null;
  return row;
}

export async function logoutSession(db, token) {
  if (!token) return;
  await ensureDatabaseReady(db);
  const tokenHash = await sha256Hex(token);
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

async function getUserRowWithGroup(db, userId) {
  return db
    .prepare(
      `SELECT u.*, g.name AS group_name
       FROM users u
       LEFT JOIN permission_groups g ON g.id = u.group_id
       WHERE u.id = ?`
    )
    .bind(userId)
    .first();
}

// ============================================================================
// Effective User Config & Delegated Preferences
// ============================================================================

export async function getUserEffectiveConfig(db, kv, userRow) {
  await ensureDatabaseReady(db);
  const cacheKey = `${CONFIG_KV_PREFIX}${userRow.id}`;

  if (kv) {
    try {
      const cached = await kv.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Fall through to D1
    }
  }

  await recoverExpiredAutoDisabledSources(db, kv);
  const [globalSettings, groupById, defaultGroup, sourcesRes] = await Promise.all([
    getGlobalSettings(db),
    userRow.group_id
      ? db.prepare('SELECT * FROM permission_groups WHERE id = ?').bind(userRow.group_id).first()
      : Promise.resolve(null),
    db.prepare('SELECT * FROM permission_groups WHERE is_default = 1 LIMIT 1').first(),
    db.prepare('SELECT * FROM data_sources ORDER BY sort_order ASC, created_at ASC').all(),
  ]);
  const group = groupById || defaultGroup || null;
  const allSources = sourcesRes?.results || [];

  const resolved = resolveEffectiveUserConfig({
    globalSettings,
    group,
    user: userRow,
    allSources: allSources || [],
  });

  const payload = {
    user: sanitizeUserRecord(userRow),
    group: group ? sanitizeGroupRecord(group) : null,
    switchMeta: FEATURE_SWITCH_META,
    ...resolved,
  };

  if (kv) {
    try {
      await kv.put(cacheKey, JSON.stringify(payload), { expirationTtl: 3600 });
    } catch {
      // Best-effort KV cache
    }
  }

  return payload;
}

export async function updateUserPreferences(db, kv, userRow, incomingPrefs) {
  await ensureDatabaseReady(db);
  const currentResolved = await getUserEffectiveConfig(db, null, userRow);
  const existingPrefs = safeJsonParse(userRow.user_preferences, {});

  const { nextPreferences, rejectedKeys } = sanitizeUserPreferenceUpdate(
    incomingPrefs,
    existingPrefs,
    currentResolved
  );

  if (rejectedKeys.length > 0 && Object.keys(incomingPrefs || {}).length === rejectedKeys.length) {
    throw new HttpError(403, `以下开关由管理员锁定，当前用户无权修改: ${rejectedKeys.join(', ')}`, 'SWITCH_LOCKED');
  }

  const now = Date.now();
  await db
    .prepare('UPDATE users SET user_preferences = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(nextPreferences), now, userRow.id)
    .run();

  await invalidateUserConfigCache(kv, userRow.id);

  const refreshedUser = await getUserRowWithGroup(db, userRow.id);
  const nextConfig = await getUserEffectiveConfig(db, kv, refreshedUser);
  return { config: nextConfig, rejectedKeys };
}

// ============================================================================
// Admin: User Management
// ============================================================================

export async function listUsers(db, { search = '', role = '', groupId = '', status = '' } = {}) {
  await ensureDatabaseReady(db);
  const conditions = [];
  const params = [];

  if (search) {
    conditions.push('(u.username LIKE ? OR u.display_name LIKE ?)');
    const like = `%${search.trim()}%`;
    params.push(like, like);
  }
  if (role && (role === 'admin' || role === 'user')) {
    conditions.push('u.role = ?');
    params.push(role);
  }
  if (groupId) {
    conditions.push('u.group_id = ?');
    params.push(groupId);
  }
  if (status && (status === 'active' || status === 'disabled')) {
    conditions.push('u.status = ?');
    params.push(status);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `
    SELECT u.*, g.name AS group_name
    FROM users u
    LEFT JOIN permission_groups g ON g.id = u.group_id
    ${where}
    ORDER BY u.created_at DESC
  `;

  const { results } = await db.prepare(sql).bind(...params).all();
  return (results || []).map(sanitizeUserRecord);
}

export async function createUser(db, kv, payload) {
  await ensureDatabaseReady(db);
  const username = String(payload?.username || '').trim();
  const displayName = String(payload?.displayName || username).trim().slice(0, 64);
  const password = String(payload?.password || '');
  const role = payload?.role === 'admin' ? 'admin' : 'user';
  const status = payload?.status === 'disabled' ? 'disabled' : 'active';

  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    throw new HttpError(400, '用户名需为 3-32 位字母、数字、下划线或连字符');
  }
  if (password.length < 6) {
    throw new HttpError(400, '初始密码至少需要 6 位');
  }

  const existing = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (existing) {
    throw new HttpError(409, `用户名 "${username}" 已存在`);
  }

  let groupId = payload?.groupId || null;
  if (!groupId) {
    const defGroup = await db.prepare('SELECT id FROM permission_groups WHERE is_default = 1 LIMIT 1').first();
    groupId = defGroup?.id || null;
  } else {
    const grp = await db.prepare('SELECT id FROM permission_groups WHERE id = ?').bind(groupId).first();
    if (!grp) throw new HttpError(400, '指定的权限组不存在');
  }

  const customAllowedSourceIds =
    Array.isArray(payload?.customAllowedSourceIds) ? JSON.stringify(payload.customAllowedSourceIds) : null;
  const normalizedCustomTags = normalizeAllowedSourceTags(payload?.customAllowedSourceTags);
  const customAllowedSourceTags =
    normalizedCustomTags !== null ? JSON.stringify(normalizedCustomTags) : null;
  const allowAdultSources =
    payload?.allowAdultSources === null || payload?.allowAdultSources === undefined
      ? null
      : payload.allowAdultSources ? 1 : 0;
  const featureOverrides =
    payload?.featureOverrides && typeof payload.featureOverrides === 'object'
      ? JSON.stringify(payload.featureOverrides)
      : '{}';
  const delegatedSwitches =
    payload?.delegatedSwitches === null || payload?.delegatedSwitches === undefined
      ? null
      : JSON.stringify(payload.delegatedSwitches);

  const passwordHash = await hashPassword(password);
  const now = Date.now();
  const id = generateId('usr');

  await db
    .prepare(
      `INSERT INTO users
       (id, username, display_name, password_hash, role, status, group_id, custom_allowed_source_ids, custom_allowed_source_tags, allow_adult_sources, feature_overrides, delegated_switches, user_preferences, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`
    )
    .bind(
      id,
      username,
      displayName,
      passwordHash,
      role,
      status,
      groupId,
      customAllowedSourceIds,
      customAllowedSourceTags,
      allowAdultSources,
      featureOverrides,
      delegatedSwitches,
      now,
      now
    )
    .run();

  if (role === 'admin') {
    await invalidateAuthStatusCache(kv);
  }
  const row = await getUserRowWithGroup(db, id);
  return sanitizeUserRecord(row);
}

export async function updateUser(db, kv, userId, payload, actorUserId) {
  await ensureDatabaseReady(db);
  const existing = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!existing) {
    throw new HttpError(404, '用户不存在');
  }

  const nextRole = payload?.role === 'admin' ? 'admin' : payload?.role === 'user' ? 'user' : existing.role;
  const nextStatus = payload?.status === 'disabled' ? 'disabled' : payload?.status === 'active' ? 'active' : existing.status;

  // Prevent locking out the last active admin
  if (existing.role === 'admin' && (nextRole !== 'admin' || nextStatus !== 'active')) {
    const otherAdmins = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?")
      .bind(userId)
      .first();
    if (Number(otherAdmins?.cnt || 0) === 0) {
      throw new HttpError(400, '至少需要保留一名启用状态的管理员账号');
    }
  }

  let nextGroupId = existing.group_id;
  if (payload && 'groupId' in payload) {
    if (!payload.groupId) {
      nextGroupId = null;
    } else {
      const grp = await db.prepare('SELECT id FROM permission_groups WHERE id = ?').bind(payload.groupId).first();
      if (!grp) throw new HttpError(400, '指定的权限组不存在');
      nextGroupId = payload.groupId;
    }
  }

  const nextDisplayName =
    payload && typeof payload.displayName === 'string' && payload.displayName.trim()
      ? payload.displayName.trim().slice(0, 64)
      : existing.display_name;

  const nextCustomSources =
    payload && 'customAllowedSourceIds' in payload
      ? Array.isArray(payload.customAllowedSourceIds)
        ? JSON.stringify(payload.customAllowedSourceIds)
        : null
      : existing.custom_allowed_source_ids;

  const nextCustomTags =
    payload && 'customAllowedSourceTags' in payload
      ? (() => {
          const normalized = normalizeAllowedSourceTags(payload.customAllowedSourceTags);
          return normalized !== null ? JSON.stringify(normalized) : null;
        })()
      : existing.custom_allowed_source_tags;

  const nextAllowAdult =
    payload && 'allowAdultSources' in payload
      ? payload.allowAdultSources === null || payload.allowAdultSources === undefined
        ? null
        : payload.allowAdultSources ? 1 : 0
      : existing.allow_adult_sources;

  const nextFeatureOverrides =
    payload && 'featureOverrides' in payload
      ? JSON.stringify(payload.featureOverrides && typeof payload.featureOverrides === 'object' ? payload.featureOverrides : {})
      : existing.feature_overrides;

  const nextDelegated =
    payload && 'delegatedSwitches' in payload
      ? payload.delegatedSwitches === null || payload.delegatedSwitches === undefined
        ? null
        : JSON.stringify(payload.delegatedSwitches)
      : existing.delegated_switches;

  const now = Date.now();
  await db
    .prepare(
      `UPDATE users SET
         display_name = ?,
         role = ?,
         status = ?,
         group_id = ?,
         custom_allowed_source_ids = ?,
         custom_allowed_source_tags = ?,
         allow_adult_sources = ?,
         feature_overrides = ?,
         delegated_switches = ?,
         updated_at = ?
       WHERE id = ?`
    )
    .bind(
      nextDisplayName,
      nextRole,
      nextStatus,
      nextGroupId,
      nextCustomSources,
      nextCustomTags,
      nextAllowAdult,
      nextFeatureOverrides,
      nextDelegated,
      now,
      userId
    )
    .run();

  if (payload?.password && typeof payload.password === 'string' && payload.password.length > 0) {
    if (payload.password.length < 6) {
      throw new HttpError(400, '新密码长度至少需要 6 位');
    }
    const newHash = await hashPassword(payload.password);
    await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').bind(newHash, now, userId).run();
    if (userId !== actorUserId) {
      await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
    }
  }

  if (nextStatus === 'disabled') {
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
  }

  await invalidateUserConfigCache(kv, userId);
  if (existing.role === 'admin' || nextRole === 'admin') {
    await invalidateAuthStatusCache(kv);
  }
  const updated = await getUserRowWithGroup(db, userId);
  return sanitizeUserRecord(updated);
}

export async function deleteUser(db, kv, userId, actorUserId) {
  await ensureDatabaseReady(db);
  if (userId === actorUserId) {
    throw new HttpError(400, '不能删除当前正在登录的管理员账号');
  }
  const existing = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!existing) throw new HttpError(404, '用户不存在');

  if (existing.role === 'admin') {
    const otherAdmins = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?")
      .bind(userId)
      .first();
    if (Number(otherAdmins?.cnt || 0) === 0) {
      throw new HttpError(400, '至少需要保留一名管理员账号');
    }
  }

  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
  await db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  await invalidateUserConfigCache(kv, userId);
  if (existing.role === 'admin') {
    await invalidateAuthStatusCache(kv);
  }
  return { deleted: true, id: userId };
}

// ============================================================================
// Admin: Permission Group Management
// ============================================================================

export async function listPermissionGroups(db) {
  await ensureDatabaseReady(db);
  const { results } = await db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM users u WHERE u.group_id = g.id) AS user_count
       FROM permission_groups g
       ORDER BY
         CASE g.id
           WHEN 'grp_standard' THEN 1
           WHEN 'grp_power' THEN 2
           WHEN 'grp_admin' THEN 3
           ELSE 4
         END ASC,
         g.is_default DESC,
         g.created_at ASC`
    )
    .all();
  return (results || []).map(sanitizeGroupRecord);
}

export async function createPermissionGroup(db, kv, payload) {
  await ensureDatabaseReady(db);
  const name = String(payload?.name || '').trim().slice(0, 64);
  if (!name) throw new HttpError(400, '请输入权限组名称');

  const existing = await db.prepare('SELECT id FROM permission_groups WHERE name = ?').bind(name).first();
  if (existing) throw new HttpError(409, `权限组 "${name}" 已存在`);

  const id = generateId('grp');
  const now = Date.now();
  const description = String(payload?.description || '').trim().slice(0, 240);
  const allowedSourceIds = Array.isArray(payload?.allowedSourceIds) && payload.allowedSourceIds.length > 0
    ? payload.allowedSourceIds
    : ['*'];
  const allowedSourceTags = normalizeAllowedSourceTags(payload?.allowedSourceTags) ?? ['*'];
  const allowAdultSources = payload?.allowAdultSources ? 1 : 0;
  const featureOverrides = payload?.featureOverrides && typeof payload.featureOverrides === 'object'
    ? payload.featureOverrides
    : {};
  const delegatedSwitches = Array.isArray(payload?.delegatedSwitches)
    ? payload.delegatedSwitches.filter((k) => FEATURE_SWITCH_KEYS.includes(k))
    : [];
  const isDefault = payload?.isDefault ? 1 : 0;

  if (isDefault) {
    await db.prepare('UPDATE permission_groups SET is_default = 0').run();
  }

  await db
    .prepare(
      `INSERT INTO permission_groups
       (id, name, description, allowed_source_ids, allowed_source_tags, allow_adult_sources, feature_overrides, delegated_switches, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      name,
      description,
      JSON.stringify(allowedSourceIds),
      JSON.stringify(allowedSourceTags),
      allowAdultSources,
      JSON.stringify(featureOverrides),
      JSON.stringify(delegatedSwitches),
      isDefault,
      now,
      now
    )
    .run();

  await invalidateAllConfigCache(db, kv);
  const row = await db
    .prepare('SELECT g.*, 0 AS user_count FROM permission_groups g WHERE g.id = ?')
    .bind(id)
    .first();
  return sanitizeGroupRecord(row);
}

export async function updatePermissionGroup(db, kv, groupId, payload) {
  await ensureDatabaseReady(db);
  const existing = await db.prepare('SELECT * FROM permission_groups WHERE id = ?').bind(groupId).first();
  if (!existing) throw new HttpError(404, '权限组不存在');

  const name = payload?.name ? String(payload.name).trim().slice(0, 64) : existing.name;
  if (!name) throw new HttpError(400, '权限组名称不能为空');

  const dup = await db
    .prepare('SELECT id FROM permission_groups WHERE name = ? AND id != ?')
    .bind(name, groupId)
    .first();
  if (dup) throw new HttpError(409, `权限组 "${name}" 已存在`);

  const description =
    payload && typeof payload.description === 'string'
      ? payload.description.trim().slice(0, 240)
      : existing.description;
  const allowedSourceIds =
    payload && Array.isArray(payload.allowedSourceIds)
      ? JSON.stringify(payload.allowedSourceIds)
      : existing.allowed_source_ids;
  const allowedSourceTags =
    payload && 'allowedSourceTags' in payload
      ? JSON.stringify(normalizeAllowedSourceTags(payload.allowedSourceTags) ?? ['*'])
      : existing.allowed_source_tags || '["*"]';
  const allowAdultSources =
    payload && typeof payload.allowAdultSources === 'boolean'
      ? payload.allowAdultSources ? 1 : 0
      : existing.allow_adult_sources;
  const featureOverrides =
    payload && payload.featureOverrides && typeof payload.featureOverrides === 'object'
      ? JSON.stringify(payload.featureOverrides)
      : existing.feature_overrides;
  const delegatedSwitches =
    payload && Array.isArray(payload.delegatedSwitches)
      ? JSON.stringify(payload.delegatedSwitches.filter((k) => FEATURE_SWITCH_KEYS.includes(k)))
      : existing.delegated_switches;
  const isDefault =
    payload && typeof payload.isDefault === 'boolean'
      ? payload.isDefault ? 1 : 0
      : existing.is_default;

  if (isDefault) {
    await db.prepare('UPDATE permission_groups SET is_default = 0 WHERE id != ?').bind(groupId).run();
  }

  const now = Date.now();
  await db
    .prepare(
      `UPDATE permission_groups SET
         name = ?,
         description = ?,
         allowed_source_ids = ?,
         allowed_source_tags = ?,
         allow_adult_sources = ?,
         feature_overrides = ?,
         delegated_switches = ?,
         is_default = ?,
         updated_at = ?
       WHERE id = ?`
    )
    .bind(
      name,
      description,
      allowedSourceIds,
      allowedSourceTags,
      allowAdultSources,
      featureOverrides,
      delegatedSwitches,
      isDefault,
      now,
      groupId
    )
    .run();

  await invalidateAllConfigCache(db, kv);
  const row = await db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM users u WHERE u.group_id = g.id) AS user_count
       FROM permission_groups g WHERE g.id = ?`
    )
    .bind(groupId)
    .first();
  return sanitizeGroupRecord(row);
}

export async function deletePermissionGroup(db, kv, groupId) {
  await ensureDatabaseReady(db);
  const existing = await db.prepare('SELECT * FROM permission_groups WHERE id = ?').bind(groupId).first();
  if (!existing) throw new HttpError(404, '权限组不存在');
  if (existing.is_default) {
    throw new HttpError(400, '默认权限组不可删除，请先将其他权限组设为默认');
  }

  const fallbackDefault = await db
    .prepare('SELECT id FROM permission_groups WHERE is_default = 1 AND id != ? LIMIT 1')
    .bind(groupId)
    .first();

  await db
    .prepare('UPDATE users SET group_id = ? WHERE group_id = ?')
    .bind(fallbackDefault?.id || null, groupId)
    .run();

  await db.prepare('DELETE FROM permission_groups WHERE id = ?').bind(groupId).run();
  await invalidateAllConfigCache(db, kv);
  return { deleted: true, id: groupId };
}

// ============================================================================
// Admin: Data Source Management
// ============================================================================

export async function recoverExpiredAutoDisabledSources(db, kv = null, nowMs = Date.now()) {
  await ensureDatabaseReady(db);
  const { results } = await db
    .prepare('SELECT id FROM data_sources WHERE auto_disabled_until IS NOT NULL AND auto_disabled_until <= ?')
    .bind(nowMs)
    .all();

  const expiredIds = (results || []).map((r) => r.id);
  if (expiredIds.length === 0) return 0;

  await db
    .prepare(
      `UPDATE data_sources
       SET enabled = 1,
           consecutive_failures = 0,
           auto_disabled_until = NULL,
           last_error = '',
           updated_at = ?
       WHERE auto_disabled_until IS NOT NULL AND auto_disabled_until <= ?`
    )
    .bind(nowMs, nowMs)
    .run();

  await invalidateAllConfigCache(db, kv);
  return expiredIds.length;
}

export async function listDataSources(db, { search = '', filter = 'all', tag = '' } = {}) {
  await ensureDatabaseReady(db);
  const now = Date.now();
  await recoverExpiredAutoDisabledSources(db, null, now);

  const conditions = [];
  const params = [];

  if (search) {
    conditions.push('(name LIKE ? OR code LIKE ? OR api_url LIKE ? OR tags LIKE ?)');
    const like = `%${search.trim()}%`;
    params.push(like, like, like, like);
  }
  if (filter === 'enabled') conditions.push('enabled = 1');
  else if (filter === 'disabled') conditions.push('enabled = 0');
  else if (filter === 'auto_disabled') {
    conditions.push('enabled = 0 AND auto_disabled_until IS NOT NULL AND auto_disabled_until > ?');
    params.push(now);
  }
  else if (filter === 'normal') conditions.push('is_adult = 0');
  else if (filter === 'adult') conditions.push('is_adult = 1');

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { results } = await db
    .prepare(`SELECT * FROM data_sources ${where} ORDER BY sort_order ASC, created_at ASC`)
    .bind(...params)
    .all();

  const items = (results || []).map((row) => sanitizeSourceRecord(row, now));
  const cleanTag = String(tag || '').trim();
  if (cleanTag) {
    return items.filter((item) => Array.isArray(item.tags) && item.tags.includes(cleanTag));
  }
  return items;
}

export async function listAvailableSourceTags(db) {
  await ensureDatabaseReady(db);
  const { results } = await db.prepare('SELECT tags, enabled, is_adult FROM data_sources').all();
  const statsMap = new Map();

  for (const row of results || []) {
    const tags = normalizeSourceTags(row.tags);
    const enabled = Boolean(row.enabled);
    const isAdult = Boolean(row.is_adult);
    for (const tag of tags) {
      let entry = statsMap.get(tag);
      if (!entry) {
        entry = { tag, totalCount: 0, enabledCount: 0, adultCount: 0 };
        statsMap.set(tag, entry);
      }
      entry.totalCount += 1;
      if (enabled) entry.enabledCount += 1;
      if (isAdult) entry.adultCount += 1;
    }
  }

  return Array.from(statsMap.values()).sort((a, b) => {
    if (a.tag === DEFAULT_SOURCE_TAG) return -1;
    if (b.tag === DEFAULT_SOURCE_TAG) return 1;
    return b.totalCount - a.totalCount || a.tag.localeCompare(b.tag, 'zh-CN');
  });
}

export async function createDataSource(db, kv, payload) {
  await ensureDatabaseReady(db);
  const name = String(payload?.name || '').trim().slice(0, 64);
  let apiUrl = String(payload?.apiUrl || '').trim();
  const detailUrl = String(payload?.detailUrl || '').trim();
  const rawCode = String(payload?.code || '').trim() || `custom_${Date.now().toString(36)}`;
  const code = rawCode.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);

  if (!name) throw new HttpError(400, '请输入数据源名称');
  if (!code) throw new HttpError(400, '请输入有效的数据源标识代码（字母/数字/下划线）');
  if (!isSafeExternalUrl(apiUrl)) {
    throw new HttpError(400, 'API 地址无效或不安全（仅允许公网 http:// 或 https:// 地址）');
  }
  if (detailUrl && !isSafeExternalUrl(detailUrl)) {
    throw new HttpError(400, 'Detail 地址无效或不安全');
  }
  if (apiUrl.endsWith('/')) apiUrl = apiUrl.slice(0, -1);

  const dup = await db.prepare('SELECT id FROM data_sources WHERE code = ?').bind(code).first();
  if (dup) throw new HttpError(409, `数据源标识 "${code}" 已存在`);

  const id = generateId('src');
  const now = Date.now();
  const tags = normalizeSourceTags(payload?.tags ?? payload?.tag, [DEFAULT_SOURCE_TAG]);
  const isAdult = payload?.isAdult ? 1 : 0;
  const enabled = payload?.enabled === false ? 0 : 1;
  const sortOrder = Number.isFinite(Number(payload?.sortOrder)) ? Number(payload.sortOrder) : 200;

  await db
    .prepare(
      `INSERT INTO data_sources
       (id, code, name, api_url, detail_url, tags, is_adult, is_builtin, enabled, sort_order, consecutive_failures, auto_disabled_until, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, NULL, '', ?, ?)`
    )
    .bind(id, code, name, apiUrl, detailUrl, JSON.stringify(tags), isAdult, enabled, sortOrder, now, now)
    .run();

  await invalidateAllConfigCache(db, kv);
  const row = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(id).first();
  return sanitizeSourceRecord(row);
}

export async function updateDataSource(db, kv, sourceId, payload) {
  await ensureDatabaseReady(db);
  const existing = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(sourceId).first();
  if (!existing) throw new HttpError(404, '数据源不存在');

  const name = payload?.name ? String(payload.name).trim().slice(0, 64) : existing.name;
  let apiUrl = payload?.apiUrl ? String(payload.apiUrl).trim() : existing.api_url;
  const detailUrl = payload && 'detailUrl' in payload ? String(payload.detailUrl || '').trim() : existing.detail_url;

  if (!name) throw new HttpError(400, '数据源名称不能为空');
  if (!isSafeExternalUrl(apiUrl)) {
    throw new HttpError(400, 'API 地址无效或不安全');
  }
  if (detailUrl && !isSafeExternalUrl(detailUrl)) {
    throw new HttpError(400, 'Detail 地址无效或不安全');
  }
  if (apiUrl.endsWith('/')) apiUrl = apiUrl.slice(0, -1);

  const tags =
    payload && ('tags' in payload || 'tag' in payload)
      ? normalizeSourceTags(payload.tags ?? payload.tag, [DEFAULT_SOURCE_TAG])
      : normalizeSourceTags(existing.tags, [DEFAULT_SOURCE_TAG]);
  const isAdult = payload && typeof payload.isAdult === 'boolean' ? (payload.isAdult ? 1 : 0) : existing.is_adult;
  const enabled = payload && typeof payload.enabled === 'boolean' ? (payload.enabled ? 1 : 0) : existing.enabled;
  const sortOrder =
    payload && payload.sortOrder !== undefined && Number.isFinite(Number(payload.sortOrder))
      ? Number(payload.sortOrder)
      : existing.sort_order;

  // When manually re-enabling a source or explicitly resetting health, clear auto-disable lock & failure counter
  const shouldResetHealth = Boolean(payload?.resetHealth) || (enabled === 1 && !existing.enabled);
  const consecutiveFailures = shouldResetHealth ? 0 : Number(existing.consecutive_failures || 0);
  const autoDisabledUntil = shouldResetHealth ? null : (existing.auto_disabled_until ?? null);
  const lastError = shouldResetHealth ? '' : (existing.last_error || '');

  const now = Date.now();
  await db
    .prepare(
      `UPDATE data_sources SET
         name = ?,
         api_url = ?,
         detail_url = ?,
         tags = ?,
         is_adult = ?,
         enabled = ?,
         sort_order = ?,
         consecutive_failures = ?,
         auto_disabled_until = ?,
         last_error = ?,
         updated_at = ?
       WHERE id = ?`
    )
    .bind(name, apiUrl, detailUrl, JSON.stringify(tags), isAdult, enabled, sortOrder, consecutiveFailures, autoDisabledUntil, lastError, now, sourceId)
    .run();

  await invalidateAllConfigCache(db, kv);
  const row = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(sourceId).first();
  return sanitizeSourceRecord(row);
}

export async function batchUpdateDataSources(db, kv, action, payload = {}) {
  await ensureDatabaseReady(db);
  const now = Date.now();
  const ids = Array.isArray(payload?.ids)
    ? payload.ids.map((id) => String(id || '').trim()).filter(Boolean)
    : [];

  if (action === 'enable_all') {
    await db
      .prepare("UPDATE data_sources SET enabled = 1, consecutive_failures = 0, auto_disabled_until = NULL, last_error = '', last_error_detail = '', updated_at = ?")
      .bind(now)
      .run();
  } else if (action === 'disable_all') {
    await db.prepare('UPDATE data_sources SET enabled = 0, updated_at = ?').bind(now).run();
  } else if (action === 'enable_normal_only') {
    await db
      .prepare(
        `UPDATE data_sources
         SET enabled = CASE WHEN is_adult = 0 THEN 1 ELSE 0 END,
             consecutive_failures = CASE WHEN is_adult = 0 THEN 0 ELSE consecutive_failures END,
             auto_disabled_until = CASE WHEN is_adult = 0 THEN NULL ELSE auto_disabled_until END,
             last_error = CASE WHEN is_adult = 0 THEN '' ELSE last_error END,
             last_error_detail = CASE WHEN is_adult = 0 THEN '' ELSE last_error_detail END,
             updated_at = ?`
      )
      .bind(now)
      .run();
  } else if (action === 'enable_selected') {
    if (ids.length === 0) throw new HttpError(400, '请先选择要启用的数据源');
    const placeholders = ids.map(() => '?').join(', ');
    await db
      .prepare(
        `UPDATE data_sources
         SET enabled = 1, consecutive_failures = 0, auto_disabled_until = NULL, last_error = '', last_error_detail = '', updated_at = ?
         WHERE id IN (${placeholders})`
      )
      .bind(now, ...ids)
      .run();
  } else if (action === 'disable_selected') {
    if (ids.length === 0) throw new HttpError(400, '请先选择要停用的数据源');
    const placeholders = ids.map(() => '?').join(', ');
    await db
      .prepare(`UPDATE data_sources SET enabled = 0, updated_at = ? WHERE id IN (${placeholders})`)
      .bind(now, ...ids)
      .run();
  } else if (action === 'set_tags_selected') {
    if (ids.length === 0) throw new HttpError(400, '请先选择要设置标签的数据源');
    const normalizedTags = normalizeSourceTags(payload?.tags, [DEFAULT_SOURCE_TAG]);
    const placeholders = ids.map(() => '?').join(', ');
    await db
      .prepare(`UPDATE data_sources SET tags = ?, updated_at = ? WHERE id IN (${placeholders})`)
      .bind(JSON.stringify(normalizedTags), now, ...ids)
      .run();
  } else if (action === 'delete_selected') {
    if (ids.length === 0) throw new HttpError(400, '请先选择要删除的数据源');
    const placeholders = ids.map(() => '?').join(', ');
    await db
      .prepare(`DELETE FROM data_sources WHERE id IN (${placeholders})`)
      .bind(...ids)
      .run();
  } else if (action === 'patch_states') {
    const changes = Array.isArray(payload?.changes) ? payload.changes : [];
    if (changes.length === 0) throw new HttpError(400, '缺少待更新的数据源状态列表');
    for (const item of changes) {
      const targetId = String(item?.id || '').trim();
      if (!targetId || typeof item?.enabled !== 'boolean') continue;
      if (item.enabled) {
        await db
          .prepare(
            `UPDATE data_sources
             SET enabled = 1, consecutive_failures = 0, auto_disabled_until = NULL, last_error = '', last_error_detail = '', updated_at = ?
             WHERE id = ?`
          )
          .bind(now, targetId)
          .run();
      } else {
        await db
          .prepare('UPDATE data_sources SET enabled = 0, updated_at = ? WHERE id = ?')
          .bind(now, targetId)
          .run();
      }
    }
  } else {
    throw new HttpError(400, '不支持的批量操作');
  }
  await invalidateAllConfigCache(db, kv);
  return listDataSources(db);
}

export async function deleteDataSource(db, kv, sourceId) {
  await ensureDatabaseReady(db);
  const existing = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(sourceId).first();
  if (!existing) throw new HttpError(404, '数据源不存在');
  await db.prepare('DELETE FROM data_sources WHERE id = ?').bind(sourceId).run();
  await invalidateAllConfigCache(db, kv);
  return { deleted: true, id: sourceId };
}

function normalizeSourceApiUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  while (u.endsWith('/')) u = u.slice(0, -1);
  return u;
}

function deriveCodeFromUrlOrName(apiUrl, name, fallbackIndex = 0) {
  try {
    const host = new URL(apiUrl).hostname.toLowerCase().replace(/^www\./, '');
    const main = host.split('.')[0] || 'src';
    const cleaned = main.replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    if (cleaned) return cleaned;
  } catch {
    // ignore
  }
  const fromName = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 20);
  return fromName || `src_${Date.now().toString(36)}_${fallbackIndex}`;
}

function parseBoolFlag(val, fallback = false) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const str = String(val ?? '').trim().toLowerCase();
  if (!str) return fallback;
  if (['1', 'true', 'yes', 'y', 'adult', '成人', '成人源', 'on'].includes(str)) return true;
  if (['0', 'false', 'no', 'n', 'normal', '普通', '普通源', 'off'].includes(str)) return false;
  return fallback;
}

/**
 * Parse data source batch import input supporting BOTH:
 * 1) JSON array / { sources: [...] } / legacy API_SITES object map
 * 2) Multi-line text: "名称,API地址[,标签1/标签2][,成人]", "名称|API地址|标签", "名称 API地址", or bare URL per line
 * Sources without explicit tags automatically receive defaultTags (defaults to ['默认']).
 */
export function parseDataSourcesImportInput(payload = {}) {
  const parsedItems = [];
  const parseErrors = [];
  const defaultTags = normalizeSourceTags(payload?.defaultTags, [DEFAULT_SOURCE_TAG]);

  const isAdultToken = (val) => {
    const str = String(val ?? '').trim().toLowerCase();
    return ['adult', '成人', '成人源', '18+'].includes(str);
  };
  const isNormalToken = (val) => {
    const str = String(val ?? '').trim().toLowerCase();
    return ['normal', '普通', '普通源'].includes(str);
  };

  const parseExtraLineTokens = (tokens = []) => {
    let isAdult = false;
    const extraTags = [];
    for (const rawTok of tokens) {
      const tok = String(rawTok || '').trim();
      if (!tok) continue;
      if (isAdultToken(tok)) {
        isAdult = true;
      } else if (isNormalToken(tok)) {
        isAdult = false;
      } else {
        extraTags.push(...normalizeSourceTags(tok, []));
      }
    }
    return { isAdult, tags: extraTags.length > 0 ? extraTags : null };
  };

  const pushEntry = (raw, lineLabel) => {
    const apiUrl = normalizeSourceApiUrl(raw.apiUrl || raw.api_url || raw.api || raw.url || '');
    if (!apiUrl) {
      parseErrors.push(`${lineLabel}: 缺少 API 地址`);
      return;
    }
    if (!isSafeExternalUrl(apiUrl)) {
      parseErrors.push(`${lineLabel}: API 地址无效或不安全 (${apiUrl})`);
      return;
    }
    let name = String(raw.name || '').trim().slice(0, 64);
    if (!name) {
      try {
        name = new URL(apiUrl).hostname.replace(/^www\./, '');
      } catch {
        name = '未命名数据源';
      }
    }
    const detailUrl = String(raw.detailUrl || raw.detail_url || raw.detail || '').trim();
    if (detailUrl && !isSafeExternalUrl(detailUrl)) {
      parseErrors.push(`${lineLabel}: Detail 地址无效或不安全 (${detailUrl})`);
      return;
    }
    const rawCode = String(raw.code || '').trim();
    const code = rawCode ? rawCode.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : '';
    const isAdult = parseBoolFlag(raw.isAdult ?? raw.is_adult ?? raw.adult ?? raw.category, false);
    const enabled = raw.enabled === undefined ? true : parseBoolFlag(raw.enabled, true);
    const sortOrder = Number.isFinite(Number(raw.sortOrder ?? raw.sort_order))
      ? Number(raw.sortOrder ?? raw.sort_order)
      : 200;
    const rawTagInput = raw.tags ?? raw.tag ?? raw.labels ?? raw.label;
    const tags = normalizeSourceTags(rawTagInput, defaultTags);

    parsedItems.push({ code, name, apiUrl, detailUrl, tags, isAdult, enabled, sortOrder });
  };

  if (Array.isArray(payload?.items)) {
    payload.items.forEach((item, idx) => {
      if (item && typeof item === 'object') pushEntry(item, `第 ${idx + 1} 项`);
    });
    return { items: parsedItems, errors: parseErrors, defaultTags };
  }

  const rawText = String(payload?.rawText ?? payload?.text ?? '').trim();
  if (!rawText) {
    return { items: [], errors: ['导入内容不能为空'], defaultTags };
  }

  // Try JSON first when text looks like JSON array/object
  if (rawText.startsWith('[') || rawText.startsWith('{')) {
    try {
      const json = JSON.parse(rawText);
      if (Array.isArray(json)) {
        json.forEach((item, idx) => {
          if (item && typeof item === 'object') pushEntry(item, `JSON 第 ${idx + 1} 项`);
        });
        return { items: parsedItems, errors: parseErrors, defaultTags };
      }
      if (json && typeof json === 'object') {
        const list = Array.isArray(json.sources)
          ? json.sources
          : Array.isArray(json.items)
            ? json.items
            : null;
        if (list) {
          list.forEach((item, idx) => {
            if (item && typeof item === 'object') pushEntry(item, `JSON 第 ${idx + 1} 项`);
          });
          return { items: parsedItems, errors: parseErrors, defaultTags };
        }
        // Legacy API_SITES object map: { code: { name, api, detail, adult, tags } }
        Object.entries(json).forEach(([codeKey, val]) => {
          if (val && typeof val === 'object' && (val.api || val.apiUrl || val.api_url || val.url)) {
            pushEntry({ code: codeKey, ...val }, `JSON[${codeKey}]`);
          }
        });
        return { items: parsedItems, errors: parseErrors, defaultTags };
      }
    } catch (err) {
      parseErrors.push(`JSON 解析失败: ${err.message}`);
      return { items: [], errors: parseErrors, defaultTags };
    }
  }

  // Multi-line text parsing
  const lines = rawText.split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    const lineLabel = `第 ${idx + 1} 行`;

    // Pure URL line
    if (/^https?:\/\//i.test(line) && !/[\s,|，]/.test(line)) {
      pushEntry({ apiUrl: line }, lineLabel);
      return;
    }

    // Delimited by | , ， or tab
    let parts = [];
    if (line.includes('|')) {
      parts = line.split('|').map((s) => s.trim());
    } else if (line.includes(',') || line.includes('，')) {
      parts = line.split(/[,，]/).map((s) => s.trim());
    } else if (line.includes('\t')) {
      parts = line.split('\t').map((s) => s.trim());
    } else {
      // Space-separated: extract the first http(s) URL and treat preceding text as name
      const urlMatch = line.match(/(https?:\/\/\S+)/i);
      if (urlMatch) {
        const apiUrl = urlMatch[1];
        const before = line.slice(0, urlMatch.index).trim();
        const after = line.slice(urlMatch.index + apiUrl.length).trim();
        parts = [before || '', apiUrl, ...(after ? after.split(/\s+/) : [])];
      }
    }

    if (parts.length >= 2) {
      // Support "名称,URL[,标签/成人...]", "code,名称,URL[,标签/成人...]", or "URL,名称[,标签/成人...]"
      if (/^https?:\/\//i.test(parts[1])) {
        const extra = parseExtraLineTokens(parts.slice(2));
        pushEntry(
          {
            name: parts[0],
            apiUrl: parts[1],
            isAdult: extra.isAdult,
            tags: extra.tags,
          },
          lineLabel
        );
      } else if (parts[2] && /^https?:\/\//i.test(parts[2])) {
        const extra = parseExtraLineTokens(parts.slice(3));
        pushEntry(
          {
            code: parts[0],
            name: parts[1],
            apiUrl: parts[2],
            isAdult: extra.isAdult,
            tags: extra.tags,
          },
          lineLabel
        );
      } else if (/^https?:\/\//i.test(parts[0])) {
        const extra = parseExtraLineTokens(parts.slice(2));
        pushEntry(
          {
            apiUrl: parts[0],
            name: parts[1],
            isAdult: extra.isAdult,
            tags: extra.tags,
          },
          lineLabel
        );
      } else {
        parseErrors.push(`${lineLabel}: 未识别到有效的 http(s) API 地址`);
      }
    } else {
      parseErrors.push(`${lineLabel}: 格式无法识别，请使用「名称,API地址[,标签]」或每行一个 URL`);
    }
  });

  return { items: parsedItems, errors: parseErrors, defaultTags };
}

export async function batchImportDataSources(db, kv, payload = {}) {
  await ensureDatabaseReady(db);
  const conflictMode = payload?.conflictMode === 'overwrite' ? 'overwrite' : 'skip';
  const { items, errors, defaultTags } = parseDataSourcesImportInput(payload);

  if (items.length === 0) {
    throw new HttpError(400, errors[0] || '未解析到任何有效的数据源条目');
  }

  const { results: existingRows } = await db.prepare('SELECT * FROM data_sources').all();
  const byCode = new Map();
  const byUrl = new Map();
  for (const row of existingRows || []) {
    byCode.set(String(row.code).toLowerCase(), row);
    byUrl.set(normalizeSourceApiUrl(row.api_url).toLowerCase(), row);
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const now = Date.now();

  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    const normUrlKey = normalizeSourceApiUrl(entry.apiUrl).toLowerCase();
    const existing =
      (entry.code && byCode.get(entry.code.toLowerCase())) ||
      byUrl.get(normUrlKey) ||
      null;

    if (existing) {
      if (conflictMode === 'overwrite') {
        await db
          .prepare(
            `UPDATE data_sources
             SET name = ?, api_url = ?, detail_url = ?, tags = ?, is_adult = ?, enabled = ?, sort_order = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            entry.name,
            entry.apiUrl,
            entry.detailUrl,
            JSON.stringify(entry.tags),
            entry.isAdult ? 1 : 0,
            entry.enabled ? 1 : 0,
            entry.sortOrder,
            now,
            existing.id
          )
          .run();
        updated += 1;
      } else {
        skipped += 1;
      }
      continue;
    }

    let code = entry.code || deriveCodeFromUrlOrName(entry.apiUrl, entry.name, i);
    let suffix = 1;
    while (byCode.has(code.toLowerCase())) {
      code = `${code.slice(0, 32)}_${suffix++}`;
    }

    const id = generateId('src');
    await db
      .prepare(
        `INSERT INTO data_sources
         (id, code, name, api_url, detail_url, tags, is_adult, is_builtin, enabled, sort_order, consecutive_failures, auto_disabled_until, last_error, last_error_detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, NULL, '', '', ?, ?)`
      )
      .bind(
        id,
        code,
        entry.name,
        entry.apiUrl,
        entry.detailUrl,
        JSON.stringify(entry.tags),
        entry.isAdult ? 1 : 0,
        entry.enabled ? 1 : 0,
        entry.sortOrder,
        now,
        now
      )
      .run();

    const inserted = { id, code, api_url: entry.apiUrl };
    byCode.set(code.toLowerCase(), inserted);
    byUrl.set(normUrlKey, inserted);
    created += 1;
  }

  await invalidateAllConfigCache(db, kv);
  const [allItems, availableTags] = await Promise.all([
    listDataSources(db),
    listAvailableSourceTags(db),
  ]);

  return {
    created,
    updated,
    skipped,
    failed: errors.length,
    errors: errors.slice(0, 20),
    totalParsed: items.length,
    defaultTags,
    items: allItems,
    availableTags,
  };
}

export async function exportDataSources(db, ids = null) {
  await ensureDatabaseReady(db);
  const all = await listDataSources(db);
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
  const filtered = idSet ? all.filter((s) => idSet.has(s.id)) : all;
  return {
    name: 'LibreTV-DataSources',
    version: '1.0.0',
    exportedAt: new Date().toISOString(),
    count: filtered.length,
    sources: filtered.map((s) => ({
      code: s.code,
      name: s.name,
      apiUrl: s.apiUrl,
      detailUrl: s.detailUrl || '',
      tags: Array.isArray(s.tags) && s.tags.length > 0 ? s.tags : [DEFAULT_SOURCE_TAG],
      isAdult: Boolean(s.isAdult),
      enabled: Boolean(s.enabled),
      sortOrder: s.sortOrder,
    })),
  };
}

function buildProbeHeaders(targetUrl, acceptHeader = 'application/json, text/plain, */*', { includeReferer = false } = {}) {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: acceptHeader,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (includeReferer) {
    try {
      headers.Referer = `${new URL(targetUrl).origin}/`;
    } catch {
      // ignore invalid URL
    }
  }
  return headers;
}

function buildProbeFailureHint({ statusCode, serverHeader, cfMitigated, responseSnippet, isTimeout, isParseError }) {
  const lowerSnippet = String(responseSnippet || '').toLowerCase();
  const lowerServer = String(serverHeader || '').toLowerCase();
  const isCloudflareWaf =
    lowerServer.includes('cloudflare') ||
    Boolean(cfMitigated) ||
    lowerSnippet.includes('cloudflare') ||
    lowerSnippet.includes('just a moment') ||
    lowerSnippet.includes('attention required') ||
    lowerSnippet.includes('cf-browser-verification');

  if (isTimeout) {
    return '连接或响应超时，目标采集站响应过慢或当前网络不可达';
  }
  if (statusCode === 403) {
    if (isCloudflareWaf) {
      return '目标站点开启了 Cloudflare WAF / Bot 防护，拦截了云端服务器出口 IP（HTTP 403）；本地住宅 IP 可直连，但云端探测受限';
    }
    return '目标站点拒绝访问（HTTP 403），可能限制了服务器机房 IP、Referer 或抓取请求头';
  }
  if (statusCode === 429) {
    return '请求频率触发目标站点限流（HTTP 429），建议稍后再试或调大巡检间隔';
  }
  if (statusCode === 520 || statusCode === 521 || statusCode === 522 || statusCode === 523 || statusCode === 525 || statusCode === 526 || statusCode === 530) {
    return `云端节点向目标站回源被重置或拦截（Cloudflare HTTP ${statusCode}）；常见于目标站防火墙/CDN 屏蔽了 Cloudflare Workers 出口 IP 或 TLS 握手异常，因此本地可访问但云端测速/代理无法直连`;
  }
  if (statusCode >= 500) {
    return `目标采集站源站返回服务器错误（HTTP ${statusCode}），站点可能正在维护或宕机`;
  }
  if (statusCode >= 400) {
    return `目标接口返回客户端错误（HTTP ${statusCode}），请确认 API 路径是否正确`;
  }
  if (isParseError) {
    return '目标接口返回 200 但响应不是标准苹果 CMS JSON 结构（可能返回了跳转页、防火墙验证页或 XML）';
  }
  return '网络请求异常，请检查域名解析、TLS 证书及源站可用性';
}

function extractBodySnippet(text) {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

async function probeSingleEndpoint(probeUrl, fetchFn, timeoutMs, acceptHeader, headerOptions = {}) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(probeUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: buildProbeHeaders(probeUrl, acceptHeader, headerOptions),
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const statusCode = Number(resp.status) || 0;
    const statusText = String(resp.statusText || '');
    const serverHeader = resp.headers?.get?.('server') || '';
    const cfMitigated = resp.headers?.get?.('cf-mitigated') || '';
    const cfRay = resp.headers?.get?.('cf-ray') || '';
    const contentType = resp.headers?.get?.('content-type') || '';

    let rawText = '';
    try {
      rawText = await resp.text();
    } catch {
      rawText = '';
    }

    if (resp.ok) {
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
      const valid = Boolean(data && (Array.isArray(data.list) || Number(data.code) === 1));
      if (valid) {
        return {
          ok: true,
          probeUrl,
          statusCode,
          statusText,
          latencyMs,
          serverHeader,
          cfMitigated,
          cfRay,
          contentType,
          error: '',
          responseSnippet: '',
          hint: '',
          isTimeout: false,
          isParseError: false,
        };
      }
      const responseSnippet = extractBodySnippet(rawText);
      return {
        ok: false,
        probeUrl,
        statusCode,
        statusText,
        latencyMs,
        serverHeader,
        cfMitigated,
        cfRay,
        contentType,
        error: '返回格式不是有效的采集站 JSON',
        responseSnippet,
        hint: buildProbeFailureHint({
          statusCode,
          serverHeader,
          cfMitigated,
          responseSnippet,
          isTimeout: false,
          isParseError: true,
        }),
        isTimeout: false,
        isParseError: true,
      };
    }

    const responseSnippet = extractBodySnippet(rawText);
    const error = `HTTP ${statusCode}${statusText ? ` ${statusText}` : ''}`.trim();
    return {
      ok: false,
      probeUrl,
      statusCode,
      statusText,
      latencyMs,
      serverHeader,
      cfMitigated,
      cfRay,
      contentType,
      error,
      responseSnippet,
      hint: buildProbeFailureHint({
        statusCode,
        serverHeader,
        cfMitigated,
        responseSnippet,
        isTimeout: false,
        isParseError: false,
      }),
      isTimeout: false,
      isParseError: false,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const isTimeout = err?.name === 'AbortError' || /timeout|aborted/i.test(String(err?.message || ''));
    const error = isTimeout ? `连接超时 (${Math.round(timeoutMs / 1000)}s)` : (err?.message || '请求失败');
    return {
      ok: false,
      probeUrl,
      statusCode: 0,
      statusText: '',
      latencyMs,
      serverHeader: '',
      cfMitigated: '',
      cfRay: '',
      contentType: '',
      error,
      responseSnippet: String(err?.cause?.message || err?.message || '').slice(0, 300),
      hint: buildProbeFailureHint({
        statusCode: 0,
        serverHeader: '',
        cfMitigated: '',
        responseSnippet: '',
        isTimeout,
        isParseError: false,
      }),
      isTimeout,
      isParseError: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function testDataSourceConnectivity(db, sourceId, { kv = null, fetchFn = fetch, nowMs = null, timeoutMs = 5000 } = {}) {
  await ensureDatabaseReady(db);
  const source = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(sourceId).first();
  if (!source) throw new HttpError(404, '数据源不存在');
  if (!isSafeExternalUrl(source.api_url)) {
    throw new HttpError(400, '该数据源地址不安全，已阻止探测');
  }

  const settings = await getGlobalSettings(db);
  const baseUrl = normalizeSourceApiUrl(source.api_url);
  const sep = baseUrl.includes('?') ? '&' : '?';

  // Primary lightweight probe (?ac=list&pg=1 hits CDN cache & avoids heavy search WAF rules)
  let probe = await probeSingleEndpoint(`${baseUrl}${sep}ac=list&pg=1`, fetchFn, timeoutMs, 'application/json, text/plain, */*', {
    includeReferer: false,
  });

  // Fallback to ?ac=videolist&pg=1 (upgrading http->https if applicable, and adding Referer on 403)
  if (!probe.ok && !probe.isTimeout) {
    const fallbackBase = baseUrl.startsWith('http://') ? `https://${baseUrl.slice(7)}` : baseUrl;
    const fallbackSep = fallbackBase.includes('?') ? '&' : '?';
    const fallback = await probeSingleEndpoint(`${fallbackBase}${fallbackSep}ac=videolist&pg=1`, fetchFn, timeoutMs, '*/*', {
      includeReferer: probe.statusCode === 403,
    });
    if (fallback.ok) {
      probe = fallback;
    } else if (probe.statusCode === 0 && fallback.statusCode > 0) {
      probe = fallback;
    }
  }

  const now = nowMs ?? Date.now();
  const transition = evaluateSourceHealthTransition(source, { ok: probe.ok, error: probe.error }, now, settings);
  const diagnostics = probe.ok
    ? null
    : {
        probeUrl: probe.probeUrl,
        statusCode: probe.statusCode,
        statusText: probe.statusText,
        latencyMs: probe.latencyMs,
        server: probe.serverHeader || null,
        cfMitigated: probe.cfMitigated || null,
        cfRay: probe.cfRay || null,
        contentType: probe.contentType || null,
        responseSnippet: probe.responseSnippet || null,
        hint: probe.hint || null,
        checkedAt: now,
      };

  await db
    .prepare(
      `UPDATE data_sources
       SET enabled = ?,
           last_checked_at = ?,
           last_check_ok = ?,
           last_latency_ms = ?,
           last_status_code = ?,
           consecutive_failures = ?,
           auto_disabled_until = ?,
           last_error = ?,
           last_error_detail = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .bind(
      transition.enabled ? 1 : 0,
      transition.lastCheckedAt,
      transition.lastCheckOk ? 1 : 0,
      probe.latencyMs,
      probe.statusCode,
      transition.consecutiveFailures,
      transition.autoDisabledUntil,
      transition.lastError,
      diagnostics ? JSON.stringify(diagnostics) : '',
      now,
      sourceId
    )
    .run();

  if (transition.autoDisabledTriggered || transition.recovered) {
    await invalidateAllConfigCache(db, kv);
  }

  return {
    id: sourceId,
    code: source.code,
    name: source.name,
    ok: probe.ok,
    statusCode: probe.statusCode,
    latencyMs: probe.latencyMs,
    probeUrl: probe.probeUrl,
    error: probe.error || null,
    diagnostics,
    checkedAt: now,
    enabled: transition.enabled,
    consecutiveFailures: transition.consecutiveFailures,
    autoDisabledUntil: transition.autoDisabledUntil,
    autoDisabledTriggered: transition.autoDisabledTriggered,
    recovered: transition.recovered,
  };
}

export async function batchTestDataSources(db, kv, ids = [], { fetchFn = fetch, timeoutMs = 5000, concurrency = 4 } = {}) {
  await ensureDatabaseReady(db);
  const cleanIds = Array.isArray(ids) ? ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
  if (cleanIds.length === 0) {
    throw new HttpError(400, '请先选择要测试的数据源');
  }
  const results = [];
  const safeConcurrency = Math.max(1, Math.min(Number(concurrency) || 4, 6));
  let cursor = 0;

  async function runWorker() {
    while (cursor < cleanIds.length) {
      const idx = cursor++;
      const sourceId = cleanIds[idx];
      try {
        const res = await testDataSourceConnectivity(db, sourceId, { kv: null, fetchFn, timeoutMs });
        results.push(res);
      } catch (err) {
        results.push({
          id: sourceId,
          ok: false,
          statusCode: 0,
          latencyMs: 0,
          error: err?.message || '检测失败',
          diagnostics: null,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(safeConcurrency, cleanIds.length) }, () => runWorker()));
  if (results.some((r) => r.autoDisabledTriggered || r.recovered)) {
    await invalidateAllConfigCache(db, kv);
  }
  const items = await listDataSources(db);
  return {
    checked: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    items,
  };
}

export async function listAllowedSourceSpeeds(db, sessionUser) {
  await ensureDatabaseReady(db);
  const effective = await getUserEffectiveConfig(db, null, sessionUser);
  const healthStatus = await getSourceHealthStatus(db);
  return {
    lastRunAt: healthStatus.lastRunAt,
    intervalMinutes: healthStatus.policy?.intervalMinutes || 5,
    sources: (effective.allowedSources || []).map((s) => ({
      code: s.code,
      name: s.name,
      lastLatencyMs: s.lastLatencyMs,
      lastCheckOk: s.lastCheckOk,
      lastCheckedAt: s.lastCheckedAt,
      lastStatusCode: s.lastStatusCode,
    })),
  };
}

export async function getSourceHealthStatus(db) {
  await ensureDatabaseReady(db);
  const now = Date.now();
  const settings = await getGlobalSettings(db);
  const policy = clampHealthCheckPolicy(settings);

  const [lastRunRow, lastSummaryRow, autoDisabledRow] = await Promise.all([
    db.prepare('SELECT value FROM global_settings WHERE key = ?').bind(HEALTH_META_LAST_RUN_KEY).first(),
    db.prepare('SELECT value FROM global_settings WHERE key = ?').bind(HEALTH_META_LAST_SUMMARY_KEY).first(),
    db
      .prepare('SELECT COUNT(*) AS cnt FROM data_sources WHERE enabled = 0 AND auto_disabled_until IS NOT NULL AND auto_disabled_until > ?')
      .bind(now)
      .first(),
  ]);

  const lastRunAt = lastRunRow ? Number(safeJsonParse(lastRunRow.value, 0)) || null : null;
  const lastSummary = lastSummaryRow ? safeJsonParse(lastSummaryRow.value, null) : null;

  return {
    policy,
    lastRunAt,
    lastSummary,
    autoDisabledCount: Number(autoDisabledRow?.cnt || 0),
    running: Boolean(healthCheckInFlight),
  };
}

/**
 * Background automatic health check sweep across all enabled data sources.
 * - First automatically re-enables any source whose 1-day auto-disable window has expired.
 * - Checks enabled sources with bounded concurrency.
 * - Any source failing >= failureThreshold (default 3) times consecutively is auto-disabled for disableHours (default 24h = 1 day).
 */
export async function runSourceHealthCheckSweep(
  db,
  kv = null,
  {
    force = false,
    nowMs = null,
    concurrency = 4,
    fetchFn = fetch,
    timeoutMs = 5000,
    ids = null,
    maxBatchSize = null,
    updateMeta = true,
    aggregateSummary = null,
  } = {}
) {
  const isChunkedRequest = Array.isArray(ids) && ids.length > 0;
  if (healthCheckInFlight && !force && !isChunkedRequest) {
    return healthCheckInFlight;
  }

  const exec = async () => {
    await ensureDatabaseReady(db);
    const now = nowMs ?? Date.now();
    const recovered = isChunkedRequest ? 0 : await recoverExpiredAutoDisabledSources(db, kv, now);

    const settings = await getGlobalSettings(db);
    const policy = clampHealthCheckPolicy(settings);

    const lastRunRow = await db
      .prepare('SELECT value FROM global_settings WHERE key = ?')
      .bind(HEALTH_META_LAST_RUN_KEY)
      .first();
    const lastRunAt = lastRunRow ? Number(safeJsonParse(lastRunRow.value, 0)) || 0 : 0;

    if (!force && !isChunkedRequest) {
      if (!policy.enabled) {
        return { skipped: true, reason: 'disabled', recovered, lastRunAt: lastRunAt || null, policy };
      }
      if (lastRunAt > 0 && now - lastRunAt < policy.intervalMinutes * 60 * 1000) {
        return { skipped: true, reason: 'interval_not_elapsed', recovered, lastRunAt, policy };
      }
    }

    // Reserve timestamp before probing so overlapping Workers requests won't duplicate sweeps
    if (updateMeta) {
      await db
        .prepare(
          `INSERT INTO global_settings (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind(HEALTH_META_LAST_RUN_KEY, JSON.stringify(now), now)
        .run();
    }

    let targets = [];
    if (isChunkedRequest) {
      const cleanIds = ids.map((id) => String(id || '').trim()).filter(Boolean);
      if (cleanIds.length > 0) {
        const placeholders = cleanIds.map(() => '?').join(', ');
        const { results } = await db
          .prepare(`SELECT * FROM data_sources WHERE id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`)
          .bind(...cleanIds)
          .all();
        targets = results || [];
      }
    } else if (Number.isFinite(Number(maxBatchSize)) && Number(maxBatchSize) > 0) {
      const limit = Math.max(1, Math.min(Math.floor(Number(maxBatchSize)), 20));
      const { results } = await db
        .prepare(
          `SELECT * FROM data_sources
           WHERE enabled = 1
           ORDER BY COALESCE(last_checked_at, 0) ASC, sort_order ASC, created_at ASC
           LIMIT ?`
        )
        .bind(limit)
        .all();
      targets = results || [];
    } else {
      const { results: enabledRows } = await db
        .prepare('SELECT * FROM data_sources WHERE enabled = 1 ORDER BY sort_order ASC, created_at ASC')
        .all();
      targets = enabledRows || [];
    }

    const checkResults = [];
    const safeConcurrency = Math.max(1, Math.min(Number(concurrency) || 4, 6));
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length) {
        const idx = cursor++;
        const src = targets[idx];
        try {
          const res = await testDataSourceConnectivity(db, src.id, { kv: null, fetchFn, nowMs: now, timeoutMs });
          checkResults.push(res);
        } catch (err) {
          checkResults.push({
            id: src.id,
            code: src.code,
            name: src.name,
            ok: false,
            error: err?.message || '检测异常',
            autoDisabledTriggered: false,
          });
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(safeConcurrency, Math.max(targets.length, 1)) }, () => worker()));

    const passed = checkResults.filter((r) => r.ok).length;
    const failed = checkResults.filter((r) => !r.ok).length;
    const autoDisabled = checkResults.filter((r) => r.autoDisabledTriggered).length;

    const summary = {
      skipped: false,
      checked: checkResults.length,
      passed,
      failed,
      autoDisabled,
      recovered,
      checkedAt: now,
    };

    if (updateMeta) {
      const persistedSummary =
        aggregateSummary && typeof aggregateSummary === 'object'
          ? {
              skipped: false,
              checked: Number(aggregateSummary.checked || 0) + summary.checked,
              passed: Number(aggregateSummary.passed || 0) + summary.passed,
              failed: Number(aggregateSummary.failed || 0) + summary.failed,
              autoDisabled: Number(aggregateSummary.autoDisabled || 0) + summary.autoDisabled,
              recovered: Number(aggregateSummary.recovered || 0) + summary.recovered,
              checkedAt: now,
            }
          : summary;

      await db
        .prepare(
          `INSERT INTO global_settings (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind(HEALTH_META_LAST_SUMMARY_KEY, JSON.stringify(persistedSummary), now)
        .run();

      // Only invalidate KV user config cache when source enabled status actually changed (saves KV free-tier quota)
      if (Number(persistedSummary.autoDisabled || 0) > 0 || Number(persistedSummary.recovered || 0) > 0) {
        await invalidateAllConfigCache(db, kv);
      }
    }

    return { ...summary, results: checkResults, policy };
  };

  const promise = exec().finally(() => {
    if (healthCheckInFlight === promise) {
      healthCheckInFlight = null;
    }
  });
  if (!force) {
    healthCheckInFlight = promise;
  }
  return promise;
}

// ============================================================================
// Admin: Config Import / Export (Migrated from Frontend Settings)
// ============================================================================

export async function exportAdminConfig(db) {
  await ensureDatabaseReady(db);
  const [globalSettings, sources, groups] = await Promise.all([
    getGlobalSettings(db),
    listDataSources(db),
    listPermissionGroups(db),
  ]);

  return {
    name: 'LibreTV-Admin-Config',
    version: '2.0.0',
    exportedAt: new Date().toISOString(),
    data: {
      globalSettings,
      dataSources: sources.map(({ id, lastCheckedAt, lastCheckOk, createdAt, updatedAt, ...rest }) => rest),
      permissionGroups: groups.map(({ userCount, createdAt, updatedAt, ...rest }) => rest),
    },
  };
}

export async function importAdminConfig(db, kv, configPayload) {
  await ensureDatabaseReady(db);
  if (!configPayload || typeof configPayload !== 'object') {
    throw new HttpError(400, '配置文件格式无效');
  }

  const now = Date.now();
  const imported = { settingsUpdated: false, sourcesUpserted: 0, groupsUpserted: 0 };

  // Support both new LibreTV-Admin-Config (v2) and legacy LibreTV-Settings (v1)
  if (configPayload.name === 'LibreTV-Settings' && configPayload.data) {
    const legacy = configPayload.data;
    const settingsPatch = {};
    if (legacy.yellowFilterEnabled !== undefined) {
      settingsPatch.yellowFilterEnabled = legacy.yellowFilterEnabled === 'true' || legacy.yellowFilterEnabled === true;
    }
    if (legacy.adFilteringEnabled !== undefined) {
      settingsPatch.adFilterEnabled = legacy.adFilteringEnabled !== 'false' && legacy.adFilteringEnabled !== false;
    }
    if (legacy.doubanEnabled !== undefined) {
      settingsPatch.doubanEnabled = legacy.doubanEnabled === 'true' || legacy.doubanEnabled === true;
    }
    if (Object.keys(settingsPatch).length > 0) {
      await updateGlobalSettings(db, kv, settingsPatch);
      imported.settingsUpdated = true;
    }

    const customApis = safeJsonParse(legacy.customAPIs, []);
    if (Array.isArray(customApis)) {
      for (let i = 0; i < customApis.length; i++) {
        const item = customApis[i];
        if (!item?.name || !item?.url || !isSafeExternalUrl(item.url)) continue;
        const code = `legacy_${i}_${String(item.name).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'src'}`;
        await db
          .prepare(
            `INSERT INTO data_sources
             (id, code, name, api_url, detail_url, is_adult, is_builtin, enabled, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 1, 300, ?, ?)
             ON CONFLICT(code) DO UPDATE SET name = excluded.name, api_url = excluded.api_url, detail_url = excluded.detail_url, is_adult = excluded.is_adult, updated_at = excluded.updated_at`
          )
          .bind(generateId('src'), code, String(item.name).slice(0, 64), String(item.url), String(item.detail || ''), item.isAdult ? 1 : 0, now, now)
          .run();
        imported.sourcesUpserted++;
      }
    }
    await invalidateAllConfigCache(db, kv);
    return imported;
  }

  if (configPayload.name !== 'LibreTV-Admin-Config' || !configPayload.data) {
    throw new HttpError(400, '无法识别的配置文件格式（支持 LibreTV-Admin-Config v2 或旧版 LibreTV-Settings JSON）');
  }

  const { globalSettings, dataSources, permissionGroups } = configPayload.data;

  if (globalSettings && typeof globalSettings === 'object') {
    await updateGlobalSettings(db, kv, globalSettings);
    imported.settingsUpdated = true;
  }

  if (Array.isArray(dataSources)) {
    for (const src of dataSources) {
      if (!src?.code || !src?.name || !isSafeExternalUrl(src.apiUrl)) continue;
      const code = String(src.code).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      if (!code) continue;
      const tags = normalizeSourceTags(src.tags ?? src.tag, [DEFAULT_SOURCE_TAG]);
      await db
        .prepare(
          `INSERT INTO data_sources
           (id, code, name, api_url, detail_url, tags, is_adult, is_builtin, enabled, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             name = excluded.name,
             api_url = excluded.api_url,
             detail_url = excluded.detail_url,
             tags = excluded.tags,
             is_adult = excluded.is_adult,
             enabled = excluded.enabled,
             sort_order = excluded.sort_order,
             updated_at = excluded.updated_at`
        )
        .bind(
          generateId('src'),
          code,
          String(src.name).slice(0, 64),
          String(src.apiUrl),
          String(src.detailUrl || ''),
          JSON.stringify(tags),
          src.isAdult ? 1 : 0,
          src.isBuiltin ? 1 : 0,
          src.enabled === false ? 0 : 1,
          Number.isFinite(Number(src.sortOrder)) ? Number(src.sortOrder) : 100,
          now,
          now
        )
        .run();
      imported.sourcesUpserted++;
    }
  }

  if (Array.isArray(permissionGroups)) {
    for (const grp of permissionGroups) {
      if (!grp?.name) continue;
      const id = grp.id ? String(grp.id).slice(0, 64) : generateId('grp');
      const allowedTags = normalizeAllowedSourceTags(grp.allowedSourceTags) ?? ['*'];
      await db
        .prepare(
          `INSERT INTO permission_groups
           (id, name, description, allowed_source_ids, allowed_source_tags, allow_adult_sources, feature_overrides, delegated_switches, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description = excluded.description,
             allowed_source_ids = excluded.allowed_source_ids,
             allowed_source_tags = excluded.allowed_source_tags,
             allow_adult_sources = excluded.allow_adult_sources,
             feature_overrides = excluded.feature_overrides,
             delegated_switches = excluded.delegated_switches,
             updated_at = excluded.updated_at`
        )
        .bind(
          id,
          String(grp.name).slice(0, 64),
          String(grp.description || '').slice(0, 240),
          JSON.stringify(Array.isArray(grp.allowedSourceIds) ? grp.allowedSourceIds : ['*']),
          JSON.stringify(allowedTags),
          grp.allowAdultSources ? 1 : 0,
          JSON.stringify(grp.featureOverrides || {}),
          JSON.stringify(Array.isArray(grp.delegatedSwitches) ? grp.delegatedSwitches : []),
          grp.isDefault ? 1 : 0,
          now,
          now
        )
        .run();
      imported.groupsUpserted++;
    }
  }

  await invalidateAllConfigCache(db, kv);
  return imported;
}

// ============================================================================
// Watch History (30 days default) & Search Logs (7 days default)
// ============================================================================

function formatWatchHistoryRow(r) {
  const playbackPosition = Number(r.playback_position || 0);
  const duration = Number(r.duration || 0);
  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, Math.round((playbackPosition / duration) * 100))) : 0;
  return {
    id: r.id,
    userId: r.user_id,
    username: r.username,
    showIdentifier: r.show_identifier,
    vodId: r.vod_id || '',
    title: r.title,
    episodeIndex: Number(r.episode_index || 0),
    totalEpisodes: Math.max(1, Number(r.total_episodes || 1)),
    sourceCode: r.source_code || '',
    sourceName: r.source_name || r.source_code || '',
    playbackPosition,
    duration,
    progressPercent,
    playUrl: r.play_url || '',
    ipAddress: r.ip_address || '',
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export async function pruneExpiredLogs(db, nowMs = Date.now(), force = false) {
  await ensureDatabaseReady(db);
  if (!force && nowMs - lastPruneAt < PRUNE_INTERVAL_MS) {
    return { skipped: true, deletedWatchHistory: 0, deletedSearchLogs: 0 };
  }
  lastPruneAt = nowMs;

  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(nowMs, settings);

  const watchRes = await db
    .prepare('DELETE FROM watch_history WHERE updated_at < ?')
    .bind(cutoffs.watchCutoffMs)
    .run();

  const searchRes = await db
    .prepare('DELETE FROM search_logs WHERE created_at < ?')
    .bind(cutoffs.searchCutoffMs)
    .run();

  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowMs).run();

  return {
    skipped: false,
    watchDays: cutoffs.watchDays,
    searchDays: cutoffs.searchDays,
    deletedWatchHistory: Number(watchRes?.meta?.changes || 0),
    deletedSearchLogs: Number(searchRes?.meta?.changes || 0),
  };
}

export async function clearAllLogs(db, scope = 'all') {
  await ensureDatabaseReady(db);
  const normalizedScope = scope === 'watch' || scope === 'search' ? scope : 'all';

  let deletedWatchHistory = 0;
  let deletedSearchLogs = 0;

  if (normalizedScope === 'all' || normalizedScope === 'watch') {
    const watchRes = await db.prepare('DELETE FROM watch_history').run();
    deletedWatchHistory = Number(watchRes?.meta?.changes || 0);
  }

  if (normalizedScope === 'all' || normalizedScope === 'search') {
    const searchRes = await db.prepare('DELETE FROM search_logs').run();
    deletedSearchLogs = Number(searchRes?.meta?.changes || 0);
  }

  return {
    scope: normalizedScope,
    deletedWatchHistory,
    deletedSearchLogs,
  };
}

export async function recordWatchHistory(db, entry) {
  await ensureDatabaseReady(db);
  const userId = String(entry?.userId || '').trim();
  const username = String(entry?.username || '').trim().slice(0, 64);
  const normalized = normalizeWatchHistoryEntry(entry);

  if (!userId || !username || !normalized.title) {
    return null;
  }

  const now = Number(entry?.updatedAt || entry?.createdAt) || Date.now();
  const id = generateId('wh');
  const ipAddress = String(entry?.ipAddress || '').slice(0, 64);

  await db
    .prepare(
      `INSERT INTO watch_history
       (id, user_id, username, show_identifier, vod_id, title, episode_index, total_episodes,
        source_code, source_name, playback_position, duration, play_url, ip_address, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, show_identifier) DO UPDATE SET
         username = excluded.username,
         vod_id = CASE WHEN excluded.vod_id != '' THEN excluded.vod_id ELSE watch_history.vod_id END,
         title = excluded.title,
         episode_index = excluded.episode_index,
         total_episodes = CASE WHEN excluded.total_episodes > watch_history.total_episodes THEN excluded.total_episodes ELSE watch_history.total_episodes END,
         source_code = CASE WHEN excluded.source_code != '' THEN excluded.source_code ELSE watch_history.source_code END,
         source_name = CASE WHEN excluded.source_name != '' THEN excluded.source_name ELSE watch_history.source_name END,
         playback_position = CASE
           WHEN excluded.episode_index = watch_history.episode_index AND excluded.playback_position <= 0 THEN watch_history.playback_position
           ELSE excluded.playback_position
         END,
         duration = CASE
           WHEN excluded.duration > 0 THEN excluded.duration
           WHEN excluded.episode_index = watch_history.episode_index THEN watch_history.duration
           ELSE 0
         END,
         play_url = CASE WHEN excluded.play_url != '' THEN excluded.play_url ELSE watch_history.play_url END,
         ip_address = CASE WHEN excluded.ip_address != '' THEN excluded.ip_address ELSE watch_history.ip_address END,
         updated_at = excluded.updated_at`
    )
    .bind(
      id,
      userId,
      username,
      normalized.showIdentifier,
      normalized.vodId,
      normalized.title,
      normalized.episodeIndex,
      normalized.totalEpisodes,
      normalized.sourceCode,
      normalized.sourceName,
      normalized.playbackPosition,
      normalized.duration,
      normalized.playUrl,
      ipAddress,
      now,
      now
    )
    .run();

  const row = await db
    .prepare('SELECT * FROM watch_history WHERE user_id = ? AND show_identifier = ?')
    .bind(userId, normalized.showIdentifier)
    .first();

  await pruneExpiredLogs(db, now, false).catch(() => {});
  return row ? formatWatchHistoryRow(row) : null;
}

export async function recordSearchLog(db, entry) {
  await ensureDatabaseReady(db);
  const keyword = String(entry?.keyword || '').trim().slice(0, 120);
  if (!keyword) return null;

  const now = entry?.createdAt || Date.now();
  const id = generateId('srch');
  const sourcesUsed = Array.isArray(entry?.sourcesUsed) ? entry.sourcesUsed.slice(0, 50) : [];
  const resultCount = Math.max(0, Number.parseInt(entry?.resultCount, 10) || 0);

  await db
    .prepare(
      `INSERT INTO search_logs (id, user_id, username, keyword, sources_used, result_count, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      entry?.userId || null,
      String(entry?.username || 'anonymous').slice(0, 64),
      keyword,
      JSON.stringify(sourcesUsed),
      resultCount,
      String(entry?.ipAddress || '').slice(0, 64),
      now
    )
    .run();

  await pruneExpiredLogs(db, now, false).catch(() => {});
  return { id, keyword, resultCount, createdAt: now };
}

export async function listWatchHistory(db, { username = '', title = '', sourceCode = '', limit = 50, offset = 0 } = {}) {
  await ensureDatabaseReady(db);
  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(Date.now(), settings);

  const conditions = ['updated_at >= ?'];
  const params = [cutoffs.watchCutoffMs];

  if (username) {
    conditions.push('username LIKE ?');
    params.push(`%${username.trim()}%`);
  }
  if (title) {
    conditions.push('title LIKE ?');
    params.push(`%${title.trim()}%`);
  }
  if (sourceCode) {
    conditions.push('(source_code = ? OR source_name LIKE ?)');
    params.push(sourceCode.trim(), `%${sourceCode.trim()}%`);
  }

  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const where = `WHERE ${conditions.join(' AND ')}`;

  const totalRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM watch_history ${where}`).bind(...params).first();
  const { results } = await db
    .prepare(`SELECT * FROM watch_history ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, safeLimit, safeOffset)
    .all();

  return {
    total: Number(totalRow?.cnt || 0),
    retentionDays: cutoffs.watchDays,
    items: (results || []).map(formatWatchHistoryRow),
  };
}

export async function listUserWatchHistory(db, userId, limit = 50) {
  await ensureDatabaseReady(db);
  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(Date.now(), settings);
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 100);

  const { results } = await db
    .prepare(
      `SELECT * FROM watch_history
       WHERE user_id = ? AND updated_at >= ?
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(userId, cutoffs.watchCutoffMs, safeLimit)
    .all();

  return (results || []).map(formatWatchHistoryRow);
}

export async function deleteWatchHistoryItem(db, id) {
  await ensureDatabaseReady(db);
  await db.prepare('DELETE FROM watch_history WHERE id = ?').bind(id).run();
  return { deleted: true, id };
}

export async function clearUserWatchHistory(db, userId) {
  await ensureDatabaseReady(db);
  await db.prepare('DELETE FROM watch_history WHERE user_id = ?').bind(userId).run();
  return { cleared: true };
}

export async function deleteUserSingleWatchHistory(db, userId, showIdentifier) {
  await ensureDatabaseReady(db);
  await db
    .prepare('DELETE FROM watch_history WHERE user_id = ? AND show_identifier = ?')
    .bind(userId, showIdentifier)
    .run();
  return { deleted: true };
}

export async function listSearchLogs(db, { username = '', keyword = '', limit = 50, offset = 0 } = {}) {
  await ensureDatabaseReady(db);
  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(Date.now(), settings);

  const conditions = ['created_at >= ?'];
  const params = [cutoffs.searchCutoffMs];

  if (username) {
    conditions.push('username LIKE ?');
    params.push(`%${username.trim()}%`);
  }
  if (keyword) {
    conditions.push('keyword LIKE ?');
    params.push(`%${keyword.trim()}%`);
  }

  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const where = `WHERE ${conditions.join(' AND ')}`;

  const totalRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM search_logs ${where}`).bind(...params).first();
  const { results } = await db
    .prepare(`SELECT * FROM search_logs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, safeLimit, safeOffset)
    .all();

  return {
    total: Number(totalRow?.cnt || 0),
    retentionDays: cutoffs.searchDays,
    items: (results || []).map((r) => ({
      id: r.id,
      userId: r.user_id,
      username: r.username,
      keyword: r.keyword,
      sourcesUsed: safeJsonParse(r.sources_used, []),
      resultCount: Number(r.result_count || 0),
      ipAddress: r.ip_address || '',
      createdAt: Number(r.created_at),
    })),
  };
}

export async function listUserRecentSearches(db, userId, limit = 10) {
  await ensureDatabaseReady(db);
  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(Date.now(), settings);
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 30);

  const { results } = await db
    .prepare(
      `SELECT keyword, MAX(created_at) AS last_searched_at
       FROM search_logs
       WHERE user_id = ? AND created_at >= ?
       GROUP BY keyword
       ORDER BY last_searched_at DESC
       LIMIT ?`
    )
    .bind(userId, cutoffs.searchCutoffMs, safeLimit)
    .all();

  return (results || []).map((r) => ({
    text: r.keyword,
    timestamp: Number(r.last_searched_at),
  }));
}

export async function clearUserSearchHistory(db, userId) {
  await ensureDatabaseReady(db);
  await db.prepare('DELETE FROM search_logs WHERE user_id = ?').bind(userId).run();
  return { cleared: true };
}

export async function deleteUserSingleSearchHistory(db, userId, keyword) {
  await ensureDatabaseReady(db);
  await db.prepare('DELETE FROM search_logs WHERE user_id = ? AND keyword = ?').bind(userId, keyword).run();
  return { deleted: true };
}

export async function getOverviewStats(db, storageMeta = {}) {
  await ensureDatabaseReady(db);
  const settings = await getGlobalSettings(db);
  const cutoffs = computeRetentionCutoffs(Date.now(), settings);

  const [
    userTotal,
    activeUsers,
    groupTotal,
    sourceTotal,
    enabledSources,
    watchCount,
    searchCount,
    recentWatch,
    topKeywords,
  ] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS cnt FROM users').first(),
    db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE status = 'active'").first(),
    db.prepare('SELECT COUNT(*) AS cnt FROM permission_groups').first(),
    db.prepare('SELECT COUNT(*) AS cnt FROM data_sources').first(),
    db.prepare('SELECT COUNT(*) AS cnt FROM data_sources WHERE enabled = 1').first(),
    db.prepare('SELECT COUNT(*) AS cnt FROM watch_history WHERE updated_at >= ?').bind(cutoffs.watchCutoffMs).first(),
    db.prepare('SELECT COUNT(*) AS cnt FROM search_logs WHERE created_at >= ?').bind(cutoffs.searchCutoffMs).first(),
    db.prepare('SELECT * FROM watch_history WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 8').bind(cutoffs.watchCutoffMs).all(),
    db.prepare(
      `SELECT keyword, COUNT(*) AS hits, MAX(created_at) AS last_at
       FROM search_logs
       WHERE created_at >= ?
       GROUP BY keyword
       ORDER BY hits DESC, last_at DESC
       LIMIT 8`
    ).bind(cutoffs.searchCutoffMs).all(),
  ]);

  return {
    metrics: {
      totalUsers: Number(userTotal?.cnt || 0),
      activeUsers: Number(activeUsers?.cnt || 0),
      totalGroups: Number(groupTotal?.cnt || 0),
      totalSources: Number(sourceTotal?.cnt || 0),
      enabledSources: Number(enabledSources?.cnt || 0),
      watchHistoryInWindow: Number(watchCount?.cnt || 0),
      searchLogsInWindow: Number(searchCount?.cnt || 0),
    },
    retention: {
      watchHistoryRetentionDays: cutoffs.watchDays,
      searchLogRetentionDays: cutoffs.searchDays,
    },
    storage: {
      engine: storageMeta.engine || 'Cloudflare D1 (SQLite)',
      kvCacheEnabled: Boolean(storageMeta.kvCacheEnabled),
      kvCacheLabel:
        storageMeta.kvCacheLabel ||
        (storageMeta.kvCacheEnabled ? '已启用 Workers KV 缓存加速' : '未绑定（直连 D1）'),
      description:
        storageMeta.description ||
        '使用 Cloudflare D1 SQLite 存储用户、权限、数据源、观看历史（默认30天）与搜索记录（默认7天），支持可选 Workers KV 缓存加速',
    },
    recentWatchHistory: (recentWatch?.results || []).map(formatWatchHistoryRow),
    topKeywords: (topKeywords?.results || []).map((r) => ({
      keyword: r.keyword,
      hits: Number(r.hits || 0),
      lastAt: Number(r.last_at || 0),
    })),
  };
}
