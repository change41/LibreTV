import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_SOURCE_TAG,
  normalizeSourceTags,
  normalizeAllowedSourceTags,
  clampHealthCheckPolicy,
  evaluateSourceHealthTransition,
  shouldAutoReenableSource,
  resolveDelegatedSwitches,
  resolveEffectiveUserConfig,
  sanitizeUserPreferenceUpdate,
  computeRetentionCutoffs,
  normalizeWatchHistoryEntry,
  isSafeExternalUrl,
} from './policy-engine.mjs';

const sampleSources = [
  { id: 's1', code: 'heimuer', name: '黑木耳', api_url: 'https://json.heimuer.xyz/api.php/provide/vod', is_adult: 0, enabled: 1, sort_order: 10 },
  { id: 's2', code: 'ffzy', name: '非凡影视', api_url: 'https://ffzy5.tv/api.php/provide/vod', is_adult: 0, enabled: 1, sort_order: 20 },
  { id: 's3', code: 'adult1', name: '成人测试源', api_url: 'https://adult.example.com/api.php/provide/vod', is_adult: 1, enabled: 1, sort_order: 30 },
  { id: 's4', code: 'disabled1', name: '已停用源', api_url: 'https://disabled.example.com/api.php/provide/vod', is_adult: 0, enabled: 0, sort_order: 40 },
];

test('3-layer policy precedence: global -> group -> user_override -> delegated user_preference', () => {
  const globalSettings = {
    ...DEFAULT_GLOBAL_SETTINGS,
    doubanEnabled: true,
    adFilterEnabled: true,
    yellowFilterEnabled: true,
    defaultDelegatedSwitches: {
      doubanEnabled: false,
      adFilterEnabled: false,
    },
  };

  const group = {
    feature_overrides: JSON.stringify({ doubanEnabled: false, adFilterEnabled: true }),
    delegated_switches: JSON.stringify({ doubanEnabled: true, adFilterEnabled: false }),
    allow_adult_sources: 0,
    allowed_source_ids: JSON.stringify(['*']),
  };

  const user = {
    feature_overrides: JSON.stringify({ adFilterEnabled: false }),
    delegated_switches: JSON.stringify({ adFilterEnabled: true }),
    user_preferences: JSON.stringify({
      doubanEnabled: true, // delegated via group -> should apply
      adFilterEnabled: true, // delegated via per-user override -> should apply
      yellowFilterEnabled: false, // NOT delegated -> must be ignored
    }),
  };

  const delegated = resolveDelegatedSwitches(globalSettings, group, user);
  assert.equal(delegated.doubanEnabled, true);
  assert.equal(delegated.adFilterEnabled, true);
  assert.equal(delegated.yellowFilterEnabled, false);

  const resolved = resolveEffectiveUserConfig({ globalSettings, group, user, allSources: sampleSources });
  assert.equal(resolved.effectiveSettings.doubanEnabled, true);
  assert.equal(resolved.switchSources.doubanEnabled, 'user_preference');
  assert.equal(resolved.effectiveSettings.adFilterEnabled, true);
  assert.equal(resolved.switchSources.adFilterEnabled, 'user_preference');
  assert.equal(resolved.effectiveSettings.yellowFilterEnabled, true);
  assert.equal(resolved.switchSources.yellowFilterEnabled, 'global');
});

test('sanitizeUserPreferenceUpdate rejects locked switches and validates selectedSourceCodes', () => {
  const resolved = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: {
      feature_overrides: JSON.stringify({ allowSourceSelection: true }),
      delegated_switches: JSON.stringify({ doubanEnabled: true, allowSourceSelection: true, yellowFilterEnabled: false }),
      allow_adult_sources: 0,
      allowed_source_ids: JSON.stringify(['heimuer', 'ffzy']),
    },
    user: {},
    allSources: sampleSources,
  });

  const { nextPreferences, rejectedKeys } = sanitizeUserPreferenceUpdate(
    {
      doubanEnabled: false,
      yellowFilterEnabled: false,
      selectedSourceCodes: ['heimuer', 'adult1', 'nonexistent'],
    },
    {},
    resolved
  );

  assert.equal(nextPreferences.doubanEnabled, false);
  assert.deepEqual(nextPreferences.selectedSourceCodes, ['heimuer']);
  assert.deepEqual(rejectedKeys, ['yellowFilterEnabled']);
});

test('adult sources are excluded unless group or user explicitly allows them', () => {
  const withoutAdult = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: { allow_adult_sources: 0, allowed_source_ids: JSON.stringify(['*']) },
    user: {},
    allSources: sampleSources,
  });
  assert.deepEqual(
    withoutAdult.allowedSources.map((s) => s.code),
    ['heimuer', 'ffzy']
  );

  const withUserAdultOverride = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: { allow_adult_sources: 0, allowed_source_ids: JSON.stringify(['*']) },
    user: { allow_adult_sources: 1 },
    allSources: sampleSources,
  });
  assert.deepEqual(
    withUserAdultOverride.allowedSources.map((s) => s.code),
    ['heimuer', 'ffzy', 'adult1']
  );
  // yellowFilterEnabled defaults to true -> adult1 must be excluded from activeSourceCodes
  assert.deepEqual(withUserAdultOverride.activeSourceCodes, ['heimuer', 'ffzy']);

  // Turning yellowFilterEnabled off unlocks adult1 in activeSourceCodes
  const withYellowFilterOff = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: {
      allow_adult_sources: 1,
      allowed_source_ids: JSON.stringify(['*']),
      delegated_switches: JSON.stringify(['yellowFilterEnabled', 'allowSourceSelection']),
      feature_overrides: JSON.stringify({ allowSourceSelection: true }),
    },
    user: {
      user_preferences: JSON.stringify({
        yellowFilterEnabled: false,
        selectedSourceCodes: ['heimuer', 'adult1'],
      }),
    },
    allSources: sampleSources,
  });
  assert.deepEqual(withYellowFilterOff.activeSourceCodes, ['heimuer', 'adult1']);

  // Turning yellowFilterEnabled back ON filters adult1 out even if previously selected in user preferences
  const withYellowFilterBackOn = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: {
      allow_adult_sources: 1,
      allowed_source_ids: JSON.stringify(['*']),
      delegated_switches: JSON.stringify(['yellowFilterEnabled', 'allowSourceSelection']),
      feature_overrides: JSON.stringify({ allowSourceSelection: true }),
    },
    user: {
      user_preferences: JSON.stringify({
        yellowFilterEnabled: true,
        selectedSourceCodes: ['heimuer', 'adult1'],
      }),
    },
    allSources: sampleSources,
  });
  assert.deepEqual(withYellowFilterBackOn.activeSourceCodes, ['heimuer']);
});

test('computeRetentionCutoffs enforces 30-day watch history and 7-day search defaults and clamps invalid input', () => {
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  const DAY = 24 * 60 * 60 * 1000;

  const defaults = computeRetentionCutoffs(now);
  assert.equal(defaults.watchDays, 30);
  assert.equal(defaults.searchDays, 7);
  assert.equal(defaults.watchCutoffMs, now - 30 * DAY);
  assert.equal(defaults.searchCutoffMs, now - 7 * DAY);

  const clamped = computeRetentionCutoffs(now, { watchHistoryRetentionDays: -5, searchLogRetentionDays: 99999 });
  assert.equal(clamped.watchDays, 30);
  assert.equal(clamped.searchDays, 3650);
});

test('normalizeWatchHistoryEntry calculates progressPercent, clamps bounds, and derives showIdentifier', () => {
  const entry = normalizeWatchHistoryEntry({
    title: '流浪地球2',
    vodId: '10086',
    sourceCode: 'ffzy',
    sourceName: '非凡影视',
    episodeIndex: 2,
    totalEpisodes: 12,
    playbackPosition: 900,
    duration: 3600,
  });
  assert.equal(entry.showIdentifier, 'ffzy_10086');
  assert.equal(entry.episodeIndex, 2);
  assert.equal(entry.totalEpisodes, 12);
  assert.equal(entry.progressPercent, 25);

  const overflow = normalizeWatchHistoryEntry({
    title: '三体',
    playbackPosition: 5000,
    duration: 2700,
  });
  assert.equal(overflow.playbackPosition, 2700);
  assert.equal(overflow.progressPercent, 100);
  assert.equal(overflow.showIdentifier, 'default_三体');
});

test('isSafeExternalUrl blocks loopback, private IPs, cloud metadata, and non-http schemes', () => {
  assert.equal(isSafeExternalUrl('https://json.heimuer.xyz/api.php/provide/vod'), true);
  assert.equal(isSafeExternalUrl('http://ffzy5.tv/api.php/provide/vod'), true);

  assert.equal(isSafeExternalUrl('http://localhost:3000/api/auth/status'), false);
  assert.equal(isSafeExternalUrl('http://127.0.0.1/secret'), false);
  assert.equal(isSafeExternalUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafeExternalUrl('http://10.0.0.5/internal'), false);
  assert.equal(isSafeExternalUrl('http://172.16.0.1/internal'), false);
  assert.equal(isSafeExternalUrl('http://192.168.1.1/router'), false);
  assert.equal(isSafeExternalUrl('http://metadata.google.internal/computeMetadata/v1/'), false);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
});

test('evaluateSourceHealthTransition disables source for 1 day after 3 consecutive failures and resets on success', () => {
  const HOUR = 60 * 60 * 1000;
  const t0 = Date.UTC(2026, 5, 15, 8, 0, 0);
  const policy = clampHealthCheckPolicy({});
  assert.equal(policy.failureThreshold, 3);
  assert.equal(policy.disableHours, 24);

  let src = { enabled: 1, consecutive_failures: 0, auto_disabled_until: null };

  // Failure 1 -> stays enabled
  const r1 = evaluateSourceHealthTransition(src, { ok: false, error: 'HTTP 502' }, t0, policy);
  assert.equal(r1.enabled, true);
  assert.equal(r1.consecutiveFailures, 1);
  assert.equal(r1.autoDisabledTriggered, false);
  assert.equal(r1.autoDisabledUntil, null);

  // Failure 2 -> stays enabled
  src = { enabled: 1, consecutive_failures: r1.consecutiveFailures, auto_disabled_until: r1.autoDisabledUntil };
  const r2 = evaluateSourceHealthTransition(src, { ok: false, error: '连接超时' }, t0 + HOUR, policy);
  assert.equal(r2.enabled, true);
  assert.equal(r2.consecutiveFailures, 2);
  assert.equal(r2.autoDisabledTriggered, false);
  assert.equal(r2.autoDisabledUntil, null);

  // Failure 3 -> auto-disables for 24h (1 day)
  src = { enabled: 1, consecutive_failures: r2.consecutiveFailures, auto_disabled_until: r2.autoDisabledUntil };
  const t3 = t0 + 2 * HOUR;
  const r3 = evaluateSourceHealthTransition(src, { ok: false, error: 'HTTP 503' }, t3, policy);
  assert.equal(r3.enabled, false);
  assert.equal(r3.consecutiveFailures, 3);
  assert.equal(r3.autoDisabledTriggered, true);
  assert.equal(r3.autoDisabledUntil, t3 + 24 * HOUR);

  // Auto-recovery check before vs after 24h
  assert.equal(shouldAutoReenableSource({ auto_disabled_until: r3.autoDisabledUntil }, t3 + 23 * HOUR), false);
  assert.equal(shouldAutoReenableSource({ auto_disabled_until: r3.autoDisabledUntil }, t3 + 24 * HOUR), true);

  // Success resets failure count and clears auto-disable
  const okRes = evaluateSourceHealthTransition(
    { enabled: 0, consecutive_failures: 3, auto_disabled_until: r3.autoDisabledUntil },
    { ok: true },
    t3 + 25 * HOUR,
    policy
  );
  assert.equal(okRes.enabled, true);
  assert.equal(okRes.consecutiveFailures, 0);
  assert.equal(okRes.autoDisabledUntil, null);
  assert.equal(okRes.recovered, true);
});

test('normalizeSourceTags falls back to 默认 and deduplicates mixed delimiters', () => {
  assert.deepEqual(normalizeSourceTags(undefined), [DEFAULT_SOURCE_TAG]);
  assert.deepEqual(normalizeSourceTags(''), [DEFAULT_SOURCE_TAG]);
  assert.deepEqual(normalizeSourceTags([]), [DEFAULT_SOURCE_TAG]);
  assert.deepEqual(normalizeSourceTags(null, ['影视']), ['影视']);
  assert.deepEqual(normalizeSourceTags('影视, 短剧/影视；动漫 *'), ['影视', '短剧', '动漫']);
  assert.deepEqual(normalizeAllowedSourceTags(['*']), ['*']);
  assert.deepEqual(normalizeAllowedSourceTags(['影视', '短剧', '影视']), ['影视', '短剧']);
});

test('resolveEffectiveUserConfig filters sources automatically by group and user allowed_source_tags', () => {
  const taggedSources = [
    { id: 't1', code: 'movie1', name: '影视A', api_url: 'https://a.example.com/vod', is_adult: 0, enabled: 1, sort_order: 10, tags: JSON.stringify(['影视', '常规']) },
    { id: 't2', code: 'anime1', name: '动漫B', api_url: 'https://b.example.com/vod', is_adult: 0, enabled: 1, sort_order: 20, tags: JSON.stringify(['动漫']) },
    { id: 't3', code: 'default1', name: '无标签源', api_url: 'https://c.example.com/vod', is_adult: 0, enabled: 1, sort_order: 30, tags: '' },
    { id: 't4', code: 'adult_tag', name: '成人源', api_url: 'https://d.example.com/vod', is_adult: 1, enabled: 1, sort_order: 40, tags: JSON.stringify(['影视', '成人']) },
  ];

  // Group restricted to tag '影视' without adult access -> only movie1
  const groupFiltered = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: {
      allow_adult_sources: 0,
      allowed_source_ids: JSON.stringify(['*']),
      allowed_source_tags: JSON.stringify(['影视']),
    },
    user: {},
    allSources: taggedSources,
  });
  assert.deepEqual(groupFiltered.allowedSourceTags, ['影视']);
  assert.deepEqual(
    groupFiltered.allowedSources.map((s) => s.code),
    ['movie1']
  );

  // User overrides group with custom tags ['动漫', '默认'] -> picks up anime1 and untagged default1
  const userTagOverride = resolveEffectiveUserConfig({
    globalSettings: DEFAULT_GLOBAL_SETTINGS,
    group: {
      allow_adult_sources: 0,
      allowed_source_ids: JSON.stringify(['*']),
      allowed_source_tags: JSON.stringify(['影视']),
    },
    user: {
      custom_allowed_source_tags: JSON.stringify(['动漫', '默认']),
    },
    allSources: taggedSources,
  });
  assert.deepEqual(userTagOverride.allowedSourceTags, ['动漫', '默认']);
  assert.deepEqual(
    userTagOverride.allowedSources.map((s) => s.code),
    ['anime1', 'default1']
  );
  assert.deepEqual(userTagOverride.allowedSources[1].tags, ['默认']);
});

