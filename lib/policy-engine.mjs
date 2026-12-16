/**
 * Pure Policy Resolution & Retention Engine
 * Shared across Node.js server, Cloudflare Pages Functions, and unit tests.
 */

export const FEATURE_SWITCH_KEYS = [
  'yellowFilterEnabled',
  'adFilterEnabled',
  'doubanEnabled',
  'allowViewingHistory',
  'allowSearchHistory',
  'allowDoubanTagManage',
  'allowSourceSelection',
];

export const FEATURE_SWITCH_META = {
  yellowFilterEnabled: {
    label: '黄色内容过滤',
    description: '在搜索与换源中自动过滤成人数据源及伦理片等敏感分类内容',
    defaultValue: true,
    userDelegatable: true,
  },
  adFilterEnabled: {
    label: '分片广告过滤',
    description: '在 HLS 播放流中自动剔除常见插播广告分片',
    defaultValue: true,
    userDelegatable: true,
  },
  doubanEnabled: {
    label: '豆瓣热门推荐',
    description: '首页展示豆瓣热门电影与电视剧推荐榜单',
    defaultValue: true,
    userDelegatable: true,
  },
  allowViewingHistory: {
    label: '观看历史记录',
    description: '允许记录并查看本地与个人播放进度历史',
    defaultValue: true,
    userDelegatable: true,
  },
  allowSearchHistory: {
    label: '搜索历史记录',
    description: '在首页展示最近搜索记录（后端日志默认保留7天）',
    defaultValue: true,
    userDelegatable: true,
  },
  allowDoubanTagManage: {
    label: '自定义豆瓣标签',
    description: '允许用户增删豆瓣热门推荐分类标签',
    defaultValue: false,
    userDelegatable: true,
  },
  allowSourceSelection: {
    label: '自选已授权数据源',
    description: '允许用户在管理员授权的数据源范围内勾选本次搜索使用的源',
    defaultValue: false,
    userDelegatable: true,
  },
};

export const DEFAULT_GLOBAL_SETTINGS = {
  siteName: 'LibreTV',
  siteDescription: '自由观影，畅享精彩',
  yellowFilterEnabled: true,
  adFilterEnabled: true,
  doubanEnabled: true,
  allowViewingHistory: true,
  allowSearchHistory: true,
  allowDoubanTagManage: false,
  allowSourceSelection: false,
  defaultDelegatedSwitches: [],
  watchHistoryRetentionDays: 30,
  searchLogRetentionDays: 7,
  requireLogin: true,
  autoHealthCheckEnabled: true,
  healthCheckIntervalMinutes: 5,
  healthCheckFailureThreshold: 3,
  healthCheckDisableHours: 24,
};

// 默认资源标签：新建或导入数据源未配置标签时自动使用此默认值
export const DEFAULT_SOURCE_TAG = '默认';

// 内置资源站已抽离至项目根目录的独立配置文件 sources.example.json
// 新部署实例默认不包含内置资源站，请在管理后台「数据源管理 -> 批量导入」中自行导入
export const DEFAULT_BUILTIN_SOURCES = [];

export const DEFAULT_PERMISSION_GROUPS = [
  {
    id: 'grp_standard',
    name: '普通',
    description: '普通用户权限组，使用管理员配置的常规数据源，开放基础广告过滤与豆瓣推荐开关',
    allowed_source_ids: ['*'],
    allow_adult_sources: 0,
    feature_overrides: {
      yellowFilterEnabled: true,
      adFilterEnabled: true,
      doubanEnabled: true,
      allowViewingHistory: true,
      allowSearchHistory: true,
      allowDoubanTagManage: false,
      allowSourceSelection: false,
    },
    delegated_switches: ['adFilterEnabled', 'doubanEnabled'],
    is_default: 1,
  },
  {
    id: 'grp_power',
    name: '高级',
    description: '高级用户权限组，开放数据源自选、广告过滤、豆瓣标签与推荐开关，支持更灵活的个人偏好控制',
    allowed_source_ids: ['*'],
    allow_adult_sources: 0,
    feature_overrides: {
      yellowFilterEnabled: true,
      adFilterEnabled: true,
      doubanEnabled: true,
      allowViewingHistory: true,
      allowSearchHistory: true,
      allowDoubanTagManage: true,
      allowSourceSelection: true,
    },
    delegated_switches: ['adFilterEnabled', 'doubanEnabled', 'allowSourceSelection', 'allowDoubanTagManage'],
    is_default: 0,
  },
  {
    id: 'grp_admin',
    name: '管理员',
    description: '管理员权限组，拥有全部数据源及全部功能开关的自控权限，支持成人数据源访问',
    allowed_source_ids: ['*'],
    allow_adult_sources: 1,
    feature_overrides: {
      yellowFilterEnabled: true,
      adFilterEnabled: true,
      doubanEnabled: true,
      allowViewingHistory: true,
      allowSearchHistory: true,
      allowDoubanTagManage: true,
      allowSourceSelection: true,
    },
    delegated_switches: [
      'yellowFilterEnabled',
      'adFilterEnabled',
      'doubanEnabled',
      'allowViewingHistory',
      'allowSearchHistory',
      'allowDoubanTagManage',
      'allowSourceSelection',
    ],
    is_default: 0,
  },
];

export function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Normalize data source tags into a deduplicated string array.
 * Accepts JSON string, array of strings, or delimited string (comma / Chinese comma / slash / semicolon / whitespace).
 * Falls back to [DEFAULT_SOURCE_TAG] when empty unless fallbackTags is explicitly [].
 */
export function normalizeSourceTags(rawTags, fallbackTags = [DEFAULT_SOURCE_TAG]) {
  let list = [];
  if (Array.isArray(rawTags)) {
    list = rawTags;
  } else if (typeof rawTags === 'string') {
    const trimmed = rawTags.trim();
    if (trimmed) {
      if (trimmed.startsWith('[')) {
        const parsed = safeJsonParse(trimmed, null);
        if (Array.isArray(parsed)) {
          list = parsed;
        }
      } else {
        list = trimmed.split(/[,，、;；/|\s]+/);
      }
    }
  }

  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const tag = String(item ?? '').trim().slice(0, 24);
    if (!tag || tag === '*') continue;
    if (!seen.has(tag)) {
      seen.add(tag);
      normalized.push(tag);
    }
    if (normalized.length >= 10) break;
  }

  if (normalized.length === 0 && Array.isArray(fallbackTags) && fallbackTags.length > 0) {
    return [...fallbackTags];
  }
  return normalized;
}

/**
 * Normalize allowed source tags for permission groups or user overrides.
 * Returns null when unset (for user inheritance), ['*'] for wildcard, or deduplicated tag list.
 */
export function normalizeAllowedSourceTags(rawTags) {
  if (rawTags === null || rawTags === undefined || rawTags === '') return null;
  let list = null;
  if (Array.isArray(rawTags)) {
    list = rawTags;
  } else if (typeof rawTags === 'string') {
    const trimmed = rawTags.trim();
    if (!trimmed) return null;
    if (trimmed === '*') return ['*'];
    if (trimmed.startsWith('[')) {
      const parsed = safeJsonParse(trimmed, null);
      if (Array.isArray(parsed)) list = parsed;
    } else {
      list = trimmed.split(/[,，、;；/|\s]+/);
    }
  }
  if (!Array.isArray(list)) return null;
  if (list.some((item) => String(item ?? '').trim() === '*')) return ['*'];

  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const tag = String(item ?? '').trim().slice(0, 24);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    normalized.push(tag);
  }
  return normalized;
}

/**
 * Normalize a delegation config.
 * Supports either an array of switch keys (e.g. ['adFilterEnabled'])
 * OR an object map of { [key]: true | false | null } for per-user overrides.
 */
export function resolveDelegatedSwitches(globalSettings, group, user) {
  const result = {};
  const globalDelegated = Array.isArray(globalSettings?.defaultDelegatedSwitches)
    ? globalSettings.defaultDelegatedSwitches
    : [];

  for (const key of FEATURE_SWITCH_KEYS) {
    result[key] = globalDelegated.includes(key);
  }

  // Group overrides global delegation if group exists
  if (group) {
    const groupDelegated = safeJsonParse(group.delegated_switches, []);
    if (Array.isArray(groupDelegated)) {
      for (const key of FEATURE_SWITCH_KEYS) {
        result[key] = groupDelegated.includes(key);
      }
    } else if (groupDelegated && typeof groupDelegated === 'object') {
      for (const key of FEATURE_SWITCH_KEYS) {
        if (typeof groupDelegated[key] === 'boolean') {
          result[key] = groupDelegated[key];
        }
      }
    }
  }

  // User-level delegation overrides (can explicitly grant or revoke per switch)
  if (user && user.delegated_switches !== null && user.delegated_switches !== undefined && user.delegated_switches !== '') {
    const userDelegated = safeJsonParse(user.delegated_switches, null);
    if (Array.isArray(userDelegated)) {
      for (const key of FEATURE_SWITCH_KEYS) {
        result[key] = userDelegated.includes(key);
      }
    } else if (userDelegated && typeof userDelegated === 'object') {
      for (const key of FEATURE_SWITCH_KEYS) {
        if (typeof userDelegated[key] === 'boolean') {
          result[key] = userDelegated[key];
        }
      }
    }
  }

  return result;
}

/**
 * Resolve effective settings, delegated switches, and allowed sources for a user.
 * Precedence:
 *   1. Global default settings
 *   2. Permission group overrides
 *   3. Admin per-user overrides
 *   4. User personal preferences (ONLY for switches where delegatedSwitches[key] === true)
 */
export function resolveEffectiveUserConfig({ globalSettings, group, user, allSources }) {
  const mergedGlobal = { ...DEFAULT_GLOBAL_SETTINGS, ...(globalSettings || {}) };
  const groupOverrides = safeJsonParse(group?.feature_overrides, {}) || {};
  const userOverrides = safeJsonParse(user?.feature_overrides, {}) || {};
  const userPrefs = safeJsonParse(user?.user_preferences, {}) || {};

  const delegatedSwitches = resolveDelegatedSwitches(mergedGlobal, group, user);

  // Admin-level effective baseline (before user self-service preference)
  const adminLockedSettings = {};
  const effectiveSettings = {};
  const switchSources = {}; // tracks where the value came from: 'global' | 'group' | 'user_override' | 'user_preference'

  for (const key of FEATURE_SWITCH_KEYS) {
    let val = Boolean(mergedGlobal[key]);
    let origin = 'global';

    if (typeof groupOverrides[key] === 'boolean') {
      val = groupOverrides[key];
      origin = 'group';
    }
    if (typeof userOverrides[key] === 'boolean') {
      val = userOverrides[key];
      origin = 'user_override';
    }

    adminLockedSettings[key] = val;

    if (delegatedSwitches[key] && typeof userPrefs[key] === 'boolean') {
      effectiveSettings[key] = userPrefs[key];
      origin = 'user_preference';
    } else {
      effectiveSettings[key] = val;
    }
    switchSources[key] = origin;
  }

  // Adult source permission: user override -> group -> false
  let allowAdultSources = Boolean(group?.allow_adult_sources);
  if (user && (user.allow_adult_sources === 0 || user.allow_adult_sources === 1 || typeof user.allow_adult_sources === 'boolean')) {
    allowAdultSources = Boolean(user.allow_adult_sources);
  }

  // If adult sources are NOT allowed, force yellowFilterEnabled unless explicitly delegated and user allowed adult
  if (!allowAdultSources && !delegatedSwitches.yellowFilterEnabled) {
    // Keep admin/group value
  }

  // Allowed source codes/ids (direct allowlist, default ['*'])
  const userSourceIds = safeJsonParse(user?.custom_allowed_source_ids, null);
  const groupSourceIds = safeJsonParse(group?.allowed_source_ids, ['*']);
  const allowlist = Array.isArray(userSourceIds) ? userSourceIds : (Array.isArray(groupSourceIds) ? groupSourceIds : ['*']);
  const allowAllEnabled = allowlist.includes('*');

  // Allowed source tags (tag-based auto-filter: user override -> group -> ['*'])
  const userSourceTags = normalizeAllowedSourceTags(user?.custom_allowed_source_tags);
  const groupSourceTags = normalizeAllowedSourceTags(group?.allowed_source_tags) ?? ['*'];
  const allowedSourceTags = userSourceTags !== null ? userSourceTags : groupSourceTags;
  const allowAllTags = allowedSourceTags.includes('*');
  const allowedTagSet = allowAllTags ? null : new Set(allowedSourceTags);

  const enabledSources = (allSources || [])
    .filter((src) => Boolean(src.enabled))
    .sort((a, b) => (a.sort_order ?? 100) - (b.sort_order ?? 100));

  const allowedSources = enabledSources.filter((src) => {
    if (Boolean(src.is_adult) && !allowAdultSources) {
      return false;
    }
    if (!allowAllTags) {
      const srcTags = normalizeSourceTags(src.tags);
      if (!srcTags.some((t) => allowedTagSet.has(t))) {
        return false;
      }
    }
    if (allowAllEnabled) return true;
    return allowlist.includes(src.code) || allowlist.includes(src.id);
  });

  // When yellowFilterEnabled is ON, adult sources must be excluded from active sources even if user has allowAdultSources
  const usableSources = effectiveSettings.yellowFilterEnabled
    ? allowedSources.filter((s) => !s.is_adult)
    : allowedSources;

  // If user has allowSourceSelection delegated, respect their selectedSourceCodes subset within usableSources
  let activeSourceCodes = usableSources.map((s) => s.code);
  if (delegatedSwitches.allowSourceSelection && effectiveSettings.allowSourceSelection && Array.isArray(userPrefs.selectedSourceCodes)) {
    const usableSet = new Set(activeSourceCodes);
    const filtered = userPrefs.selectedSourceCodes.filter((code) => usableSet.has(code));
    if (filtered.length > 0) {
      activeSourceCodes = filtered;
    }
  }

  return {
    siteName: mergedGlobal.siteName || 'LibreTV',
    siteDescription: mergedGlobal.siteDescription || '自由观影，畅享精彩',
    effectiveSettings,
    adminBaselineSettings: adminLockedSettings,
    delegatedSwitches,
    switchSources,
    allowAdultSources,
    allowedSourceTags,
    allowedSources: allowedSources.map((s) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      api_url: s.api_url,
      detail_url: s.detail_url || '',
      tags: normalizeSourceTags(s.tags),
      is_adult: Boolean(s.is_adult),
      lastLatencyMs:
        s.last_latency_ms !== null && s.last_latency_ms !== undefined
          ? Number(s.last_latency_ms)
          : null,
      lastCheckOk:
        s.last_check_ok === null || s.last_check_ok === undefined
          ? null
          : Boolean(s.last_check_ok),
      lastCheckedAt: s.last_checked_at ? Number(s.last_checked_at) : null,
      lastStatusCode:
        s.last_status_code !== null && s.last_status_code !== undefined
          ? Number(s.last_status_code)
          : null,
    })),
    activeSourceCodes,
    retention: {
      watchHistoryRetentionDays: clampRetentionDays(
        mergedGlobal.watchHistoryRetentionDays ?? mergedGlobal.accessLogRetentionDays,
        30
      ),
      searchLogRetentionDays: clampRetentionDays(mergedGlobal.searchLogRetentionDays, 7),
    },
  };
}

/**
 * Filter a user's preference update payload so ONLY delegated switches (and allowed sources) can be modified.
 */
export function sanitizeUserPreferenceUpdate(incomingPrefs, existingPrefs, resolvedConfig) {
  const next = { ...(existingPrefs || {}) };
  const rejectedKeys = [];

  if (!incomingPrefs || typeof incomingPrefs !== 'object') {
    return { nextPreferences: next, rejectedKeys };
  }

  for (const [key, value] of Object.entries(incomingPrefs)) {
    if (key === 'selectedSourceCodes') {
      if (resolvedConfig.delegatedSwitches.allowSourceSelection && resolvedConfig.effectiveSettings.allowSourceSelection && Array.isArray(value)) {
        const allowedSet = new Set(resolvedConfig.allowedSources.map((s) => s.code));
        next.selectedSourceCodes = value.filter((c) => typeof c === 'string' && allowedSet.has(c));
      } else {
        rejectedKeys.push(key);
      }
      continue;
    }

    if (!FEATURE_SWITCH_KEYS.includes(key)) {
      rejectedKeys.push(key);
      continue;
    }

    if (resolvedConfig.delegatedSwitches[key] && typeof value === 'boolean') {
      next[key] = value;
    } else {
      rejectedKeys.push(key);
    }
  }

  return { nextPreferences: next, rejectedKeys };
}

export function clampRetentionDays(value, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 3650);
}

/**
 * Compute cutoff timestamps for watch history & search log retention cleanup.
 * Default: watch history = 30 days, search logs = 7 days.
 */
export function computeRetentionCutoffs(
  nowMs,
  { watchHistoryRetentionDays, accessLogRetentionDays, searchLogRetentionDays = 7 } = {}
) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const safeWatchDays = clampRetentionDays(watchHistoryRetentionDays ?? accessLogRetentionDays, 30);
  const safeSearchDays = clampRetentionDays(searchLogRetentionDays, 7);
  return {
    watchDays: safeWatchDays,
    searchDays: safeSearchDays,
    watchCutoffMs: nowMs - safeWatchDays * DAY_MS,
    searchCutoffMs: nowMs - safeSearchDays * DAY_MS,
  };
}

/**
 * Pure normalizer for watch history records synced from player/app.
 */
export function normalizeWatchHistoryEntry(entry = {}) {
  const title = String(entry.title || '').trim().slice(0, 160);
  const vodId = String(entry.vodId ?? entry.vod_id ?? '').trim().slice(0, 128);
  const sourceCode = String(entry.sourceCode ?? entry.source_code ?? '').trim().slice(0, 64);
  const sourceName = String(entry.sourceName ?? entry.source_name ?? sourceCode).trim().slice(0, 80);
  const playUrl = String(entry.playUrl ?? entry.play_url ?? entry.url ?? '').trim().slice(0, 512);

  const rawEpIndex = Number.parseInt(entry.episodeIndex ?? entry.episode_index, 10);
  const episodeIndex = Number.isFinite(rawEpIndex) && rawEpIndex >= 0 ? rawEpIndex : 0;

  const rawTotalEps = Number.parseInt(entry.totalEpisodes ?? entry.total_episodes, 10);
  const totalEpisodes = Number.isFinite(rawTotalEps) && rawTotalEps >= 1
    ? Math.max(rawTotalEps, episodeIndex + 1)
    : episodeIndex + 1;

  const rawDuration = Number(entry.duration);
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 10) / 10 : 0;

  const rawPos = Number(entry.playbackPosition ?? entry.playback_position);
  let playbackPosition = Number.isFinite(rawPos) && rawPos > 0 ? Math.round(rawPos * 10) / 10 : 0;
  if (duration > 0 && playbackPosition > duration) {
    playbackPosition = duration;
  }

  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, Math.round((playbackPosition / duration) * 100))) : 0;

  let showIdentifier = String(entry.showIdentifier ?? entry.show_identifier ?? '').trim().slice(0, 200);
  if (!showIdentifier) {
    if (sourceCode && vodId) {
      showIdentifier = `${sourceCode}_${vodId}`;
    } else if (sourceName && vodId) {
      showIdentifier = `${sourceName}_${vodId}`;
    } else {
      showIdentifier = `${sourceCode || sourceName || 'default'}_${title}`;
    }
  }

  return {
    showIdentifier,
    vodId,
    title,
    episodeIndex,
    totalEpisodes,
    sourceCode,
    sourceName,
    playbackPosition,
    duration,
    progressPercent,
    playUrl,
  };
}

export function clampHealthCheckPolicy(settings = {}) {
  const intervalRaw = Number.parseInt(settings.healthCheckIntervalMinutes, 10);
  const thresholdRaw = Number.parseInt(settings.healthCheckFailureThreshold, 10);
  const disableHoursRaw = Number.parseInt(settings.healthCheckDisableHours, 10);

  return {
    enabled: settings.autoHealthCheckEnabled !== false,
    intervalMinutes: Number.isFinite(intervalRaw) ? Math.min(Math.max(intervalRaw, 5), 1440) : 5,
    failureThreshold: Number.isFinite(thresholdRaw) ? Math.min(Math.max(thresholdRaw, 1), 20) : 3,
    disableHours: Number.isFinite(disableHoursRaw) ? Math.min(Math.max(disableHoursRaw, 1), 168) : 24,
  };
}

/**
 * Pure state machine for data source health check results.
 * - On success: resets consecutive failures, clears auto_disabled_until, keeps/restores enabled when recovering.
 * - On failure: increments consecutive_failures; once consecutive_failures >= failureThreshold (default 3),
 *   automatically disables the source for disableHours (default 24h = 1 day).
 */
export function evaluateSourceHealthTransition(source, checkResult, nowMs = Date.now(), policyInput = {}) {
  const policy = clampHealthCheckPolicy(policyInput);
  const currentEnabled = Boolean(source?.enabled);
  const prevFailures = Math.max(0, Number(source?.consecutive_failures ?? source?.consecutiveFailures ?? 0) || 0);
  const prevDisabledUntil = source?.auto_disabled_until ?? source?.autoDisabledUntil ?? null;

  if (checkResult && checkResult.ok) {
    return {
      enabled: prevDisabledUntil ? true : currentEnabled,
      consecutiveFailures: 0,
      autoDisabledUntil: null,
      lastCheckedAt: nowMs,
      lastCheckOk: true,
      lastError: '',
      autoDisabledTriggered: false,
      recovered: Boolean(prevDisabledUntil),
    };
  }

  const nextFailures = prevFailures + 1;
  const shouldAutoDisable = nextFailures >= policy.failureThreshold;
  const disableDurationMs = policy.disableHours * 60 * 60 * 1000;

  return {
    enabled: shouldAutoDisable ? false : currentEnabled,
    consecutiveFailures: nextFailures,
    autoDisabledUntil: shouldAutoDisable ? nowMs + disableDurationMs : (prevDisabledUntil ? Number(prevDisabledUntil) : null),
    lastCheckedAt: nowMs,
    lastCheckOk: false,
    lastError: String(checkResult?.error || '连通性检测失败').slice(0, 160),
    autoDisabledTriggered: shouldAutoDisable,
    recovered: false,
  };
}

/**
 * Returns true if an auto-disabled source has passed its cool-down window (default 1 day)
 * and should be automatically re-enabled.
 */
export function shouldAutoReenableSource(source, nowMs = Date.now()) {
  const until = source?.auto_disabled_until ?? source?.autoDisabledUntil ?? null;
  if (until === null || until === undefined) return false;
  const untilMs = Number(until);
  return Number.isFinite(untilMs) && untilMs > 0 && nowMs >= untilMs;
}

/**
 * Validate outbound HTTP/HTTPS URLs and block SSRF targets (loopback, RFC1918, link-local, metadata).
 */
export function isSafeExternalUrl(urlString, blockedHosts = [], blockedPrefixes = []) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname) return false;

    const defaultBlockedHosts = [
      'localhost',
      '127.0.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'metadata.google.internal',
      'metadata',
    ];
    if (defaultBlockedHosts.includes(hostname)) return false;
    if (blockedHosts.some((h) => h && hostname === h.trim().toLowerCase())) return false;

    // Block private IPv4 and link-local ranges
    const ipv4Match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const octets = ipv4Match.slice(1).map((n) => parseInt(n, 10));
      if (octets.some((o) => o < 0 || o > 255)) return false;
      const [a, b] = octets;
      if (a === 10 || a === 127 || a === 0) return false;
      if (a === 169 && b === 254) return false;
      if (a === 192 && b === 168) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 100 && b >= 64 && b <= 127) return false;
    }

    // Block IPv6 private/link-local/loopback
    if (hostname.includes(':')) {
      if (hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80') || hostname === '::1') {
        return false;
      }
    }

    for (const prefix of blockedPrefixes) {
      const trimmed = prefix.trim().toLowerCase();
      if (trimmed && hostname.startsWith(trimmed)) return false;
    }

    return true;
  } catch {
    return false;
  }
}
