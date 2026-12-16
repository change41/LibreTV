import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLocalD1Database } from './db.mjs';
import { ensureDatabaseReady } from './db-init.mjs';
import {
  batchImportDataSources,
  getGlobalSettings,
  getAuthStatus,
  setupInitialAdmin,
  loginWithCredentials,
  getSessionUser,
  logoutSession,
  listPermissionGroups,
  createPermissionGroup,
  createUser,
  updateUser,
  getUserEffectiveConfig,
  updateUserPreferences,
  listDataSources,
  listAvailableSourceTags,
  createDataSource,
  updateDataSource,
  batchUpdateDataSources,
  testDataSourceConnectivity,
  runSourceHealthCheckSweep,
  recoverExpiredAutoDisabledSources,
  getSourceHealthStatus,
  exportAdminConfig,
  importAdminConfig,
  recordWatchHistory,
  recordSearchLog,
  listWatchHistory,
  deleteWatchHistoryItem,
  listSearchLogs,
  pruneExpiredLogs,
  clearAllLogs,
  getOverviewStats,
} from './admin-service.mjs';

async function setupMemoryDb() {
  const db = createLocalD1Database(':memory:');
  await ensureDatabaseReady(db);
  return db;
}

test('first-run admin setup works once, blocks duplicate setup, and supports session lifecycle', async () => {
  const db = await setupMemoryDb();

  const statusBefore = await getAuthStatus(db, {});
  assert.equal(statusBefore.needsSetup, true);

  const setupRes = await setupInitialAdmin(db, {}, {
    username: 'admin',
    password: 'StrongPassword123!',
    displayName: '超级管理员',
  });
  assert.equal(setupRes.user.role, 'admin');
  assert.equal(setupRes.user.groupId, 'grp_admin');
  assert.equal(setupRes.user.groupName, '管理员');
  assert.ok(setupRes.token);

  const statusAfter = await getAuthStatus(db, {});
  assert.equal(statusAfter.needsSetup, false);

  await assert.rejects(
    () => setupInitialAdmin(db, {}, { username: 'admin2', password: 'StrongPassword123!' }),
    (err) => err.status === 403
  );

  const sessionUser = await getSessionUser(db, setupRes.token);
  assert.equal(sessionUser.username, 'admin');

  await logoutSession(db, setupRes.token);
  const afterLogout = await getSessionUser(db, setupRes.token);
  assert.equal(afterLogout, null);

  const loginRes = await loginWithCredentials(db, {}, { username: 'admin', password: 'StrongPassword123!' });
  assert.equal(loginRes.user.username, 'admin');
});

test('permission groups default to 普通, 高级, 管理员 and support per-user delegation & legacy migration', async () => {
  const db = await setupMemoryDb();
  const groups = await listPermissionGroups(db);
  assert.deepEqual(
    groups.map((g) => g.name),
    ['普通', '高级', '管理员']
  );
  assert.equal(groups[0].isDefault, true);
  assert.equal(groups[2].allowAdultSources, true);

  // Verify legacy seeded group names migrate cleanly to 普通 / 高级 / 管理员
  const legacyDb = createLocalD1Database(':memory:');
  const now = Date.now();
  await legacyDb
    .prepare(
      `CREATE TABLE permission_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        allowed_source_ids TEXT NOT NULL DEFAULT '["*"]',
        allow_adult_sources INTEGER NOT NULL DEFAULT 0,
        feature_overrides TEXT NOT NULL DEFAULT '{}',
        delegated_switches TEXT NOT NULL DEFAULT '[]',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`
    )
    .run();
  for (const [id, name, isDef] of [
    ['grp_standard', '默认普通组', 1],
    ['grp_power', '高级观影组', 0],
    ['grp_restricted', '受限访客组', 0],
  ]) {
    await legacyDb
      .prepare(
        `INSERT INTO permission_groups (id, name, description, allowed_source_ids, allow_adult_sources, feature_overrides, delegated_switches, is_default, created_at, updated_at)
         VALUES (?, ?, '', '["*"]', 0, '{}', '[]', ?, ?, ?)`
      )
      .bind(id, name, isDef, now, now)
      .run();
  }
  await ensureDatabaseReady(legacyDb);
  const migratedGroups = await listPermissionGroups(legacyDb);
  assert.deepEqual(
    migratedGroups.map((g) => g.name),
    ['普通', '高级', '管理员']
  );

  const customGroup = await createPermissionGroup(db, null, {
    name: '测试VIP组',
    description: '允许自主切换豆瓣和广告过滤',
    allowAdultSources: false,
    allowedSourceIds: ['*'],
    featureOverrides: { doubanEnabled: true, adFilterEnabled: true, yellowFilterEnabled: true },
    delegatedSwitches: ['doubanEnabled'],
  });

  const alice = await createUser(db, null, {
    username: 'alice',
    displayName: 'Alice',
    password: 'AlicePassword123!',
    role: 'user',
    groupId: customGroup.id,
    delegatedSwitches: { adFilterEnabled: true }, // Per-user delegation!
  });

  // Load raw row via login to pass to getUserEffectiveConfig/updateUserPreferences
  const loginRes = await loginWithCredentials(db, {}, { username: 'alice', password: 'AlicePassword123!' });
  const userRow = await getSessionUser(db, loginRes.token);

  const cfgBefore = await getUserEffectiveConfig(db, null, userRow);
  assert.equal(cfgBefore.delegatedSwitches.doubanEnabled, true);
  assert.equal(cfgBefore.delegatedSwitches.adFilterEnabled, true);
  assert.equal(cfgBefore.delegatedSwitches.yellowFilterEnabled, false);

  // User CAN modify delegated switch
  const updatedCfg = await updateUserPreferences(db, null, userRow, { doubanEnabled: false, adFilterEnabled: false });
  assert.equal(updatedCfg.config.effectiveSettings.doubanEnabled, false);
  assert.equal(updatedCfg.config.effectiveSettings.adFilterEnabled, false);

  // User CANNOT modify admin-locked switch
  await assert.rejects(
    () => updateUserPreferences(db, null, userRow, { yellowFilterEnabled: false }),
    (err) => err.status === 403 && err.code === 'SWITCH_LOCKED'
  );

  // Admin can disable user and invalidate sessions
  await updateUser(db, null, alice.id, { status: 'disabled' }, 'admin_actor');
  const revokedSession = await getSessionUser(db, loginRes.token);
  assert.equal(revokedSession, null);
});

test('data sources start empty, import cleanly from sources.example.json, and support CRUD/batch/v2 export', async () => {
  const db = await setupMemoryDb();
  const initialSources = await listDataSources(db);
  assert.equal(initialSources.length, 0);

  const exampleConfigRaw = fs.readFileSync(new URL('../sources.example.json', import.meta.url), 'utf8');
  const importedExample = await batchImportDataSources(db, null, { rawText: exampleConfigRaw, conflictMode: 'skip' });
  assert.ok(importedExample.created >= 15);
  const afterExampleImport = await listDataSources(db);
  assert.equal(afterExampleImport.length, importedExample.created);

  const added = await createDataSource(db, null, {
    code: 'custom_test',
    name: '自定义测试源',
    apiUrl: 'https://custom-vod.example.com/api.php/provide/vod',
    isAdult: false,
    enabled: true,
    sortOrder: 5,
  });
  assert.equal(added.code, 'custom_test');

  await batchUpdateDataSources(db, null, 'disable_all');
  const allDisabled = await listDataSources(db);
  assert.equal(allDisabled.filter((s) => s.enabled).length, 0);

  await batchUpdateDataSources(db, null, 'enable_normal_only');
  const normalOnly = await listDataSources(db);
  assert.ok(normalOnly.some((s) => s.enabled && !s.isAdult));
  assert.equal(normalOnly.filter((s) => s.enabled && s.isAdult).length, 0);

  const exported = await exportAdminConfig(db);
  assert.equal(exported.version, '2.0.0');
  assert.ok(exported.data.dataSources.some((s) => s.code === 'custom_test'));

  const imported = await importAdminConfig(db, null, {
    ...exported,
    data: {
      ...exported.data,
      globalSettings: { ...exported.data.globalSettings, watchHistoryRetentionDays: 45, searchLogRetentionDays: 14 },
    },
  });
  assert.equal(imported.settingsUpdated, true);
  const updatedGlobal = await getGlobalSettings(db);
  assert.equal(updatedGlobal.watchHistoryRetentionDays, 45);
  assert.equal(updatedGlobal.searchLogRetentionDays, 14);
});

test('watch history (30d) upsert, filtering, deletion, and retention pruning alongside search logs (7d)', async () => {
  const db = await setupMemoryDb();
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  const { user } = await setupInitialAdmin(db, {}, { username: 'admin', password: 'AdminPassword123!' });

  // First play event (no duration yet)
  const first = await recordWatchHistory(db, {
    userId: user.id,
    username: user.username,
    vodId: '888',
    title: '三体',
    episodeIndex: 0,
    totalEpisodes: 30,
    sourceCode: 'ffzy',
    sourceName: '非凡影视',
    playbackPosition: 0,
    duration: 0,
    ipAddress: '127.0.0.1',
    updatedAt: now - 5000,
  });
  assert.equal(first.title, '三体');
  assert.equal(first.progressPercent, 0);

  // Progress update on the same show -> upserts single row instead of duplicating
  const updated = await recordWatchHistory(db, {
    userId: user.id,
    username: user.username,
    vodId: '888',
    title: '三体',
    episodeIndex: 2,
    totalEpisodes: 30,
    sourceCode: 'ffzy',
    sourceName: '非凡影视',
    playbackPosition: 1350,
    duration: 2700,
    ipAddress: '127.0.0.1',
    updatedAt: now,
  });
  assert.equal(updated.episodeIndex, 2);
  assert.equal(updated.progressPercent, 50);

  // Insert an expired watch history entry (35 days old > 30d default)
  await db
    .prepare(
      `INSERT INTO watch_history
       (id, user_id, username, show_identifier, vod_id, title, episode_index, total_episodes, source_code, source_name, playback_position, duration, play_url, ip_address, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('wh_old', user.id, user.username, 'ffzy_old', 'old', '过期影片', 0, 1, 'ffzy', '非凡影视', 600, 3600, '', '127.0.0.1', now - 35 * DAY, now - 35 * DAY)
    .run();

  // Insert one recent and one expired search log (10 days old > 7d default)
  await recordSearchLog(db, {
    userId: user.id,
    username: user.username,
    keyword: '星际穿越',
    sourcesUsed: ['heimuer'],
    resultCount: 12,
    ipAddress: '127.0.0.1',
  });
  await db
    .prepare(
      `INSERT INTO search_logs (id, user_id, username, keyword, sources_used, result_count, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('srch_old', user.id, user.username, '过期关键词', '["heimuer"]', 2, '127.0.0.1', now - 10 * DAY)
    .run();

  const pruneResult = await pruneExpiredLogs(db, now, true);
  assert.equal(pruneResult.deletedWatchHistory, 1);
  assert.equal(pruneResult.deletedSearchLogs, 1);

  const watchList = await listWatchHistory(db, { title: '三体' });
  assert.equal(watchList.total, 1);
  assert.equal(watchList.items[0].title, '三体');
  assert.equal(watchList.items[0].episodeIndex, 2);
  assert.equal(watchList.items[0].progressPercent, 50);

  const searchList = await listSearchLogs(db, {});
  assert.equal(searchList.total, 1);
  assert.equal(searchList.items[0].keyword, '星际穿越');

  const overview = await getOverviewStats(db, { engine: 'SQLite' });
  assert.equal(overview.metrics.watchHistoryInWindow, 1);
  assert.equal(overview.metrics.searchLogsInWindow, 1);
  assert.equal(overview.recentWatchHistory.length, 1);
  assert.equal(overview.recentWatchHistory[0].title, '三体');

  await deleteWatchHistoryItem(db, watchList.items[0].id);
  const afterDelete = await listWatchHistory(db, {});
  assert.equal(afterDelete.total, 0);

  // Verify clearAllLogs clears non-expired records across watch / search / all scopes
  await recordWatchHistory(db, {
    userId: user.id,
    username: user.username,
    showIdentifier: 'heimuer_clear_test',
    vodId: 'c1',
    title: '流浪地球',
    episodeIndex: 0,
    totalEpisodes: 1,
    sourceCode: 'heimuer',
    sourceName: '黑木耳',
    playbackPosition: 100,
    duration: 200,
  });
  const clearSearchOnly = await clearAllLogs(db, 'search');
  assert.equal(clearSearchOnly.deletedSearchLogs, 1);
  assert.equal(clearSearchOnly.deletedWatchHistory, 0);
  assert.equal((await listWatchHistory(db, {})).total, 1);

  const clearAllRes = await clearAllLogs(db, 'all');
  assert.equal(clearAllRes.deletedWatchHistory, 1);
  assert.equal((await listWatchHistory(db, {})).total, 0);
  assert.equal((await listSearchLogs(db, {})).total, 0);
});

test('background source health check disables after 3 failures for 1 day and auto-recovers after 24h', async () => {
  const db = await setupMemoryDb();
  const HOUR = 60 * 60 * 1000;
  const baseTime = Date.UTC(2026, 5, 15, 10, 0, 0);

  // Keep only 2 sources enabled for a clean, deterministic sweep
  await batchUpdateDataSources(db, null, 'disable_all');
  const goodSrc = await createDataSource(db, null, {
    code: 'good_src',
    name: '稳定健康源',
    apiUrl: 'https://good.example.com/api.php/provide/vod',
    enabled: true,
    sortOrder: 1,
  });
  const badSrc = await createDataSource(db, null, {
    code: 'bad_src',
    name: '故障测试源',
    apiUrl: 'https://bad.example.com/api.php/provide/vod',
    enabled: true,
    sortOrder: 2,
  });

  const mockFetch = async (url) => {
    if (String(url).includes('good.example.com')) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ list: [{ vod_id: 1 }] }),
        json: async () => ({ list: [{ vod_id: 1 }] }),
      };
    }
    return {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'upstream unavailable',
      json: async () => ({}),
    };
  };

  // Sweep 1: badSrc fails (1/3) -> still enabled
  const s1 = await runSourceHealthCheckSweep(db, null, { force: true, nowMs: baseTime, fetchFn: mockFetch });
  assert.equal(s1.checked, 2);
  assert.equal(s1.passed, 1);
  assert.equal(s1.failed, 1);
  assert.equal(s1.autoDisabled, 0);

  // Sweep 2: badSrc fails (2/3) -> still enabled
  const s2 = await runSourceHealthCheckSweep(db, null, { force: true, nowMs: baseTime + HOUR, fetchFn: mockFetch });
  assert.equal(s2.autoDisabled, 0);

  // Sweep 3: badSrc fails (3/3) -> auto-disabled for 24h (1 day)
  const t3 = baseTime + 2 * HOUR;
  const s3 = await runSourceHealthCheckSweep(db, null, { force: true, nowMs: t3, fetchFn: mockFetch });
  assert.equal(s3.autoDisabled, 1);

  const badRowAfter3 = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(badSrc.id).first();
  assert.equal(Number(badRowAfter3.enabled), 0);
  assert.equal(Number(badRowAfter3.consecutive_failures), 3);
  assert.equal(Number(badRowAfter3.auto_disabled_until), t3 + 24 * HOUR);

  // Verify interval throttling when force: false (default interval is 5 minutes, so 2 minutes must skip)
  const skipped = await runSourceHealthCheckSweep(db, null, { force: false, nowMs: t3 + 2 * 60 * 1000, fetchFn: mockFetch });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'interval_not_elapsed');

  // Verify goodSrc remained enabled & healthy
  const goodRow = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(goodSrc.id).first();
  assert.equal(Number(goodRow.enabled), 1);
  assert.equal(Number(goodRow.consecutive_failures), 0);

  // Verify status endpoint counts and recovery after 24 hours
  const statusBefore = await getSourceHealthStatus(db);
  assert.equal(statusBefore.lastSummary.autoDisabled, 1);

  const recoveredBefore = await recoverExpiredAutoDisabledSources(db, null, t3 + 23 * HOUR);
  assert.equal(recoveredBefore, 0);

  const recoveredAfter = await recoverExpiredAutoDisabledSources(db, null, t3 + 24 * HOUR + 1);
  assert.equal(recoveredAfter, 1);

  const badRowRecovered = await db.prepare('SELECT * FROM data_sources WHERE id = ?').bind(badSrc.id).first();
  assert.equal(Number(badRowRecovered.enabled), 1);
  assert.equal(Number(badRowRecovered.consecutive_failures), 0);
  assert.equal(badRowRecovered.auto_disabled_until, null);

  // Verify manual re-enable clears auto-disable immediately
  await testDataSourceConnectivity(db, badSrc.id, { fetchFn: mockFetch, nowMs: t3 + 25 * HOUR });
  await testDataSourceConnectivity(db, badSrc.id, { fetchFn: mockFetch, nowMs: t3 + 26 * HOUR });
  const thirdFail = await testDataSourceConnectivity(db, badSrc.id, { fetchFn: mockFetch, nowMs: t3 + 27 * HOUR });
  assert.equal(thirdFail.autoDisabledTriggered, true);

  const restored = await updateDataSource(db, null, badSrc.id, { enabled: true });
  assert.equal(restored.enabled, true);
  assert.equal(restored.consecutiveFailures, 0);
  assert.equal(restored.autoDisabledUntil, null);
});

test('data source tags default on import/create and drive automatic group/user authorization filtering', async () => {
  const db = await setupMemoryDb();

  // Creating a source without tags falls back to ['默认']
  const untagged = await createDataSource(db, null, {
    code: 'no_tag_src',
    name: '无标签源',
    apiUrl: 'https://notag.example.com/api.php/provide/vod',
    enabled: true,
    sortOrder: 10,
  });
  assert.deepEqual(untagged.tags, ['默认']);

  // Batch text import: explicit tags kept, missing tags use defaultTags (defaults to '默认')
  const importRes = await batchImportDataSources(db, null, {
    rawText: [
      '影视站A,https://movie-a.example.com/api.php/provide/vod,影视/常规',
      '短剧站B|https://short-b.example.com/api.php/provide/vod|常规|短剧',
      '普通站C,https://plain-c.example.com/api.php/provide/vod',
    ].join('\n'),
    conflictMode: 'skip',
  });
  assert.equal(importRes.created, 3);
  assert.deepEqual(importRes.defaultTags, ['默认']);

  // Batch JSON import with custom defaultTags for untagged items
  const jsonImport = await batchImportDataSources(db, null, {
    rawText: JSON.stringify([
      { name: '动漫站D', code: 'anime_d', apiUrl: 'https://anime-d.example.com/api.php/provide/vod' },
    ]),
    defaultTags: ['动漫'],
    conflictMode: 'skip',
  });
  assert.equal(jsonImport.created, 1);

  const animeSources = await listDataSources(db, { tag: '动漫' });
  assert.deepEqual(
    animeSources.map((s) => s.code),
    ['anime_d']
  );

  const tagStats = await listAvailableSourceTags(db);
  assert.ok(tagStats.some((t) => t.tag === '默认' && t.totalCount === 2));
  assert.ok(tagStats.some((t) => t.tag === '影视' && t.totalCount === 1));

  // Create permission group authorized by tag '影视'
  const movieGroup = await createPermissionGroup(db, null, {
    name: '影视专享组',
    allowedSourceIds: ['*'],
    allowedSourceTags: ['影视'],
    allowAdultSources: false,
  });

  await createUser(db, null, {
    username: 'bob',
    displayName: 'Bob',
    password: 'BobPassword123!',
    role: 'user',
    groupId: movieGroup.id,
  });
  const bobLogin = await loginWithCredentials(db, {}, { username: 'bob', password: 'BobPassword123!' });
  const bobRow = await getSessionUser(db, bobLogin.token);

  const cfgInitial = await getUserEffectiveConfig(db, null, bobRow);
  assert.deepEqual(cfgInitial.allowedSourceTags, ['影视']);
  assert.deepEqual(
    cfgInitial.allowedSources.map((s) => s.name),
    ['影视站A']
  );

  // Batch-assign tag '影视' to '无标签源' -> Bob automatically gains access without editing group/user
  await batchUpdateDataSources(db, null, 'set_tags_selected', {
    ids: [untagged.id],
    tags: ['影视', '新增'],
  });
  const cfgAfterRetag = await getUserEffectiveConfig(db, null, bobRow);
  assert.deepEqual(
    cfgAfterRetag.allowedSources.map((s) => s.code),
    ['no_tag_src', cfgInitial.allowedSources[0].code]
  );

  // Override Bob directly with customAllowedSourceTags = ['短剧', '动漫']
  await updateUser(db, null, bobRow.id, {
    customAllowedSourceIds: ['*'],
    customAllowedSourceTags: ['短剧', '动漫'],
  });
  const bobRowUpdated = await getSessionUser(db, bobLogin.token);
  const cfgUserOverride = await getUserEffectiveConfig(db, null, bobRowUpdated);
  assert.deepEqual(cfgUserOverride.allowedSourceTags, ['短剧', '动漫']);
  assert.deepEqual(
    cfgUserOverride.allowedSources.map((s) => s.name).sort(),
    ['动漫站D', '短剧站B'].sort()
  );
});

