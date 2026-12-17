/**
 * LibreTV Frontend Auth (30-Day Local Cache + 401 Re-Auth),
 * Optimistic UI with Coalesced Async Settings Sync, and Activity Logging.
 */

(function () {
  'use strict';

  const AUTH_CACHE_KEY = 'libretv_auth_cache_v1';
  const AUTH_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const PREFS_DEBOUNCE_MS = 800;
  const HISTORY_DELETE_DEBOUNCE_MS = 450;
  const CONFIG_SYNC_CHANNEL_NAME = 'libretv_config_sync';
  const CONFIG_SYNC_STORAGE_KEY = 'libretv_config_sync_ts';
  const BG_CONFIG_SYNC_MIN_INTERVAL_MS = 3000;
  const BG_CONFIG_SYNC_POLL_INTERVAL_MS = 60 * 1000;

  const state = {
    initialized: false,
    needsSetup: false,
    authenticated: false,
    user: null,
    group: null,
    siteName: 'LibreTV',
    siteDescription: '自由观影，畅享精彩',
    effectiveSettings: {
      yellowFilterEnabled: true,
      adFilterEnabled: true,
      doubanEnabled: true,
      allowViewingHistory: true,
      allowSearchHistory: true,
      allowDoubanTagManage: false,
      allowSourceSelection: false,
    },
    delegatedSwitches: {},
    switchMeta: {},
    allowedSources: [],
    activeSourceCodes: [],
    retention: { watchHistoryRetentionDays: 30, searchLogRetentionDays: 7 },
    recentSearches: [],
    sourceMetaMap: {},
  };

  // Coalesced async preference queue (merges rapid edits into 1 network request)
  let pendingPrefPatch = {};
  let pendingPrefTimer = null;
  let prefSyncInFlight = false;
  let prefSyncNoticeTimer = null;

  // Coalesced async deletion queues for search history and viewing history
  let searchHistoryVersion = 0;
  let pendingSearchClearAll = false;
  let pendingSearchDeleteKeywords = new Set();
  let pendingSearchDeleteTimer = null;
  let searchDeleteInFlight = false;

  let pendingWatchClearAll = false;
  let pendingWatchDeleteIds = new Set();
  let pendingWatchDeleteTimer = null;
  let watchDeleteInFlight = false;

  // Silent background config sync state (detects admin source/permission updates automatically)
  let bgConfigSyncInFlight = false;
  let bgConfigSyncQueued = false;
  let lastBgConfigSyncAt = 0;
  let currentConfigFingerprint = '';
  let currentSourcesFingerprint = '';
  let configSyncPollTimer = null;
  let configSyncChannel = null;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function buildAuthSnapshotPayload() {
    return {
      authenticated: true,
      user: state.user,
      group: state.group,
      siteName: state.siteName,
      siteDescription: state.siteDescription,
      effectiveSettings: { ...state.effectiveSettings },
      delegatedSwitches: { ...state.delegatedSwitches },
      switchMeta: { ...state.switchMeta },
      allowedSources: state.allowedSources,
      activeSourceCodes: [...state.activeSourceCodes],
      retention: state.retention,
    };
  }

  function saveAuthCache(payload, preserveExpiry = false) {
    try {
      let expiresAt = Date.now() + AUTH_CACHE_TTL_MS;
      if (preserveExpiry) {
        const existing = readAuthCache();
        if (existing && existing.expiresAt > Date.now()) {
          expiresAt = existing.expiresAt;
        }
      }
      localStorage.setItem(
        AUTH_CACHE_KEY,
        JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          expiresAt,
          payload,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  function readAuthCache() {
    try {
      const raw = localStorage.getItem(AUTH_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.payload || !parsed.payload.user) {
        localStorage.removeItem(AUTH_CACHE_KEY);
        return null;
      }
      if (!Number.isFinite(parsed.expiresAt) || Date.now() >= parsed.expiresAt) {
        localStorage.removeItem(AUTH_CACHE_KEY);
        return null;
      }
      return parsed;
    } catch {
      try {
        localStorage.removeItem(AUTH_CACHE_KEY);
      } catch {
        // ignore
      }
      return null;
    }
  }

  function clearAuthCache() {
    try {
      localStorage.removeItem(AUTH_CACHE_KEY);
    } catch {
      // ignore
    }
  }

  function resetPendingAsyncQueues() {
    pendingPrefPatch = {};
    if (pendingPrefTimer) {
      clearTimeout(pendingPrefTimer);
      pendingPrefTimer = null;
    }
    pendingSearchClearAll = false;
    pendingSearchDeleteKeywords.clear();
    if (pendingSearchDeleteTimer) {
      clearTimeout(pendingSearchDeleteTimer);
      pendingSearchDeleteTimer = null;
    }
    pendingWatchClearAll = false;
    pendingWatchDeleteIds.clear();
    if (pendingWatchDeleteTimer) {
      clearTimeout(pendingWatchDeleteTimer);
      pendingWatchDeleteTimer = null;
    }
  }

  function handleUnauthorized() {
    clearAuthCache();
    resetPendingAsyncQueues();
    currentConfigFingerprint = '';
    currentSourcesFingerprint = '';
    state.authenticated = false;
    state.user = null;
    state.group = null;
    document.getElementById('userPrefsPanel')?.classList.remove('show');
    renderTopUserControls();
    showAuthModal('login');
  }

  async function apiFetch(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      'X-Requested-With': 'LibreTV-Client',
      ...(options.headers || {}),
    };
    let body = options.body;
    if (body !== undefined && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }

    const res = await fetch(path, {
      method,
      headers,
      body,
      credentials: 'include',
      keepalive: Boolean(options.keepalive),
    });

    if (res.status === 401 && !options.skipAuthRedirect) {
      handleUnauthorized();
      throw new Error('登录状态已过期，请重新登录');
    }

    const data = await res.json().catch(() => ({ ok: false, error: `请求失败 (${res.status})` }));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function rebuildSourceMetaMap() {
    const map = {};
    for (const src of state.allowedSources || []) {
      if (src && src.code) {
        map[src.code] = src;
      }
    }
    state.sourceMetaMap = map;
  }

  function getVisibleAllowedSources() {
    const list = Array.isArray(state.allowedSources) ? state.allowedSources : [];
    if (state.effectiveSettings && state.effectiveSettings.yellowFilterEnabled) {
      return list.filter((src) => !src.is_adult);
    }
    return list;
  }

  function getEffectiveActiveSourceCodes() {
    const visibleSources = getVisibleAllowedSources();
    const visibleSet = new Set(visibleSources.map((s) => s.code));
    const filtered = (Array.isArray(state.activeSourceCodes) ? state.activeSourceCodes : []).filter((code) =>
      visibleSet.has(code)
    );
    if (filtered.length > 0) return filtered;
    return visibleSources.map((s) => s.code);
  }

  function syncRuntimeGlobalsAndStorage() {
    const visibleSources = getVisibleAllowedSources();
    const effectiveActiveCodes = getEffectiveActiveSourceCodes();
    state.activeSourceCodes = effectiveActiveCodes;

    if (typeof window.API_SITES === 'object' && window.API_SITES !== null) {
      for (const k of Object.keys(window.API_SITES)) {
        delete window.API_SITES[k];
      }
      for (const src of visibleSources) {
        window.API_SITES[src.code] = {
          api: src.api_url,
          name: src.name,
          detail: src.detail_url || undefined,
          adult: Boolean(src.is_adult),
          lastLatencyMs: src.lastLatencyMs ?? null,
          lastCheckOk: src.lastCheckOk ?? null,
          lastCheckedAt: src.lastCheckedAt ?? null,
        };
      }
    }

    if (typeof window.setSelectedAPIsFromServer === 'function') {
      window.setSelectedAPIsFromServer(effectiveActiveCodes);
    } else {
      window._serverSelectedAPIs = [...effectiveActiveCodes];
    }

    try {
      localStorage.setItem('yellowFilterEnabled', String(Boolean(state.effectiveSettings.yellowFilterEnabled)));
      localStorage.setItem('adFilteringEnabled', String(Boolean(state.effectiveSettings.adFilterEnabled)));
      localStorage.setItem('doubanEnabled', String(Boolean(state.effectiveSettings.doubanEnabled)));
      localStorage.setItem('selectedAPIs', JSON.stringify(effectiveActiveCodes));
    } catch {
      // Ignore storage quota errors
    }

    const historyBtnWrap = document.getElementById('historyBtnWrap');
    if (historyBtnWrap) {
      historyBtnWrap.classList.toggle('hidden', !state.effectiveSettings.allowViewingHistory);
    }

    const recentSearchesEl = document.getElementById('recentSearches');
    if (recentSearchesEl) {
      recentSearchesEl.classList.toggle('hidden', !state.effectiveSettings.allowSearchHistory);
    }
  }

  function computeSourcesFingerprint(payload) {
    const allowed = Array.isArray(payload?.allowedSources) ? payload.allowedSources : [];
    const active = Array.isArray(payload?.activeSourceCodes)
      ? payload.activeSourceCodes
      : allowed.map((s) => s.code);
    return JSON.stringify({
      allowed: allowed.map((s) => ({
        code: s.code,
        name: s.name,
        api_url: s.api_url,
        detail_url: s.detail_url || '',
        is_adult: Boolean(s.is_adult),
        tags: Array.isArray(s.tags) ? s.tags : [],
      })),
      active,
    });
  }

  function computeConfigFingerprint(payload) {
    const allowed = Array.isArray(payload?.allowedSources) ? payload.allowedSources : [];
    const active = Array.isArray(payload?.activeSourceCodes)
      ? payload.activeSourceCodes
      : allowed.map((s) => s.code);
    return JSON.stringify({
      user: payload?.user
        ? {
            id: payload.user.id,
            username: payload.user.username,
            displayName: payload.user.displayName,
            role: payload.user.role,
          }
        : null,
      group: payload?.group
        ? {
            id: payload.group.id,
            name: payload.group.name,
            allowedTags: Array.isArray(payload.group.allowedTags) ? payload.group.allowedTags : [],
          }
        : null,
      siteName: payload?.siteName || '',
      siteDescription: payload?.siteDescription || '',
      effectiveSettings: payload?.effectiveSettings || {},
      delegatedSwitches: payload?.delegatedSwitches || {},
      allowed: allowed.map((s) => ({
        code: s.code,
        name: s.name,
        api_url: s.api_url,
        detail_url: s.detail_url || '',
        is_adult: Boolean(s.is_adult),
        tags: Array.isArray(s.tags) ? s.tags : [],
        lastLatencyMs: s.lastLatencyMs ?? null,
        lastCheckOk: s.lastCheckOk ?? null,
      })),
      active,
    });
  }

  function applyEffectiveConfig(
    payload,
    {
      persistCache = true,
      preserveExpiry = false,
      fullRenderPrefs = true,
      emitReady = true,
      emitUpdated = false,
      sourcesChanged = false,
      updateReason = 'apply',
    } = {}
  ) {
    state.authenticated = true;
    state.needsSetup = false;
    state.user = payload.user || state.user;
    state.group = payload.group || state.group;
    if (payload.siteName) state.siteName = payload.siteName;
    if (payload.siteDescription) state.siteDescription = payload.siteDescription;
    state.effectiveSettings = { ...state.effectiveSettings, ...(payload.effectiveSettings || {}) };
    if (payload.delegatedSwitches) state.delegatedSwitches = payload.delegatedSwitches;
    if (payload.switchMeta) state.switchMeta = payload.switchMeta;
    if (Array.isArray(payload.allowedSources)) state.allowedSources = payload.allowedSources;
    state.activeSourceCodes = Array.isArray(payload.activeSourceCodes)
      ? payload.activeSourceCodes
      : state.allowedSources.map((s) => s.code);
    state.retention = payload.retention || state.retention;

    const snapshot = buildAuthSnapshotPayload();
    currentConfigFingerprint = computeConfigFingerprint(snapshot);
    currentSourcesFingerprint = computeSourcesFingerprint(snapshot);

    rebuildSourceMetaMap();
    syncRuntimeGlobalsAndStorage();

    if (persistCache && state.user) {
      saveAuthCache(snapshot, preserveExpiry);
    }

    if (state.siteName) {
      const brandEl = document.getElementById('siteBrandName');
      if (brandEl) brandEl.textContent = state.siteName;
    }
    if (state.siteDescription) {
      const descEl = document.getElementById('siteBrandDesc');
      if (descEl) descEl.textContent = state.siteDescription;
    }

    renderTopUserControls();
    if (fullRenderPrefs) {
      renderUserPrefsPanel();
    } else {
      renderDelegatedSourcePicker();
    }

    if (typeof window.updateDoubanVisibility === 'function') {
      window.updateDoubanVisibility();
    }
    if (typeof window.renderDoubanTags === 'function') {
      window.renderDoubanTags();
    }

    if (emitReady) {
      document.dispatchEvent(new CustomEvent('libretvConfigReady', { detail: state }));
    }
    if (emitUpdated) {
      document.dispatchEvent(
        new CustomEvent('libretvConfigUpdated', {
          detail: {
            state,
            sourcesChanged: Boolean(sourcesChanged),
            reason: updateReason,
          },
        })
      );
    }
  }

  function renderTopUserControls() {
    const adminLink = document.getElementById('adminConsoleLink');
    const userLabel = document.getElementById('currentUserLabel');
    const userMenuBtn = document.getElementById('userMenuBtn');

    if (adminLink) {
      const isAdmin = Boolean(state.authenticated && state.user && state.user.role === 'admin');
      adminLink.classList.toggle('hidden', !isAdmin);
    }

    if (userLabel && state.user) {
      userLabel.textContent = state.user.displayName || state.user.username;
    }

    if (userMenuBtn) {
      userMenuBtn.classList.toggle('hidden', !state.authenticated);
    }
  }

  function ensureSyncStatusBadge() {
    const panel = document.getElementById('userPrefsPanel');
    if (!panel) return null;
    let badge = document.getElementById('prefsAsyncSyncBadge');
    if (!badge) {
      const metaEl = document.getElementById('prefsUserMeta');
      if (metaEl && metaEl.parentElement) {
        badge = document.createElement('div');
        badge.id = 'prefsAsyncSyncBadge';
        badge.className = 'text-[11px] text-slate-400 mt-1 hidden';
        metaEl.parentElement.appendChild(badge);
      }
    }
    return badge;
  }

  function setPrefSyncStatus(text, tone = 'muted') {
    const badge = ensureSyncStatusBadge();
    if (!badge) return;
    if (prefSyncNoticeTimer) {
      clearTimeout(prefSyncNoticeTimer);
      prefSyncNoticeTimer = null;
    }
    if (!text) {
      badge.classList.add('hidden');
      return;
    }
    const colorMap = {
      muted: 'text-slate-400',
      syncing: 'text-sky-400',
      saved: 'text-emerald-400',
      error: 'text-rose-400',
    };
    badge.className = `text-[11px] mt-1 ${colorMap[tone] || colorMap.muted}`;
    badge.textContent = text;
    if (tone === 'saved') {
      prefSyncNoticeTimer = setTimeout(() => {
        badge.classList.add('hidden');
      }, 2200);
    }
  }

  function renderDelegatedSourcePicker() {
    const sourcePickerWrap = document.getElementById('delegatedSourcePickerWrap');
    const sourcePickerTitle = document.getElementById('delegatedSourcePickerTitle');
    const sourcePickerHint = document.getElementById('delegatedSourcePickerHint');
    const sourcePickerList = document.getElementById('delegatedSourcePickerList');
    if (!sourcePickerWrap || !sourcePickerList) return;

    const visibleSources = getVisibleAllowedSources();
    const activeSet = new Set(getEffectiveActiveSourceCodes());
    const canPickSources = Boolean(
      state.delegatedSwitches.allowSourceSelection && state.effectiveSettings.allowSourceSelection
    );

    sourcePickerWrap.classList.remove('hidden');

    if (sourcePickerTitle) {
      const selectedCount = visibleSources.filter((src) => activeSet.has(src.code)).length;
      sourcePickerTitle.textContent =
        visibleSources.length > 0
          ? `已授权数据源自选（${selectedCount}/${visibleSources.length}）`
          : '已授权数据源自选';
    }

    if (sourcePickerHint) {
      sourcePickerHint.textContent = canPickSources ? '' : '管理员锁定';
    }

    if (visibleSources.length === 0) {
      sourcePickerList.innerHTML = '<div class="col-span-2 text-xs text-slate-500 py-1">暂无可用数据源</div>';
      return;
    }

    sourcePickerList.innerHTML = visibleSources
      .map((src) => {
        const isChecked = activeSet.has(src.code);
        const adultMark = src.is_adult
          ? '<span class="text-[10px] px-1 py-0.2 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 shrink-0">成人</span>'
          : '';
        return `
          <label class="flex items-center gap-1.5 min-w-0 text-xs ${canPickSources ? 'text-slate-300 cursor-pointer hover:text-slate-100' : 'text-slate-400 cursor-not-allowed opacity-80'} py-1" title="${escapeHtml(src.name)}">
            <input type="checkbox" class="shrink-0" data-delegated-source="${escapeHtml(src.code)}" ${isChecked ? 'checked' : ''} ${canPickSources ? '' : 'disabled'}>
            <span class="truncate flex-1 min-w-0">${escapeHtml(src.name)}</span>
            ${adultMark}
          </label>`;
      })
      .join('');
  }

  function renderSwitchInfoTipHtml(label, description) {
    if (!description) return '';
    return `
      <button type="button"
        data-pref-tip-btn
        class="w-4 h-4 rounded-full border border-slate-600/90 text-[10px] font-bold leading-none text-slate-400 hover:text-sky-300 hover:border-sky-400/70 focus:outline-none focus:border-sky-400 flex items-center justify-center shrink-0 transition-colors"
        aria-label="${escapeHtml(label)}说明"
        aria-expanded="false">!</button>`;
  }

  function renderUserPrefsPanel() {
    const panel = document.getElementById('userPrefsPanel');
    if (!panel || !state.authenticated || !state.user) return;

    const profileName = document.getElementById('prefsUserName');
    const profileMeta = document.getElementById('prefsUserMeta');
    if (profileName) profileName.textContent = state.user.displayName || state.user.username;
    if (profileMeta) {
      const roleLabel = state.user.role === 'admin' ? '管理员' : '普通用户';
      const grpLabel = state.group?.name || '默认权限组';
      profileMeta.textContent = `@${state.user.username} · ${roleLabel} · ${grpLabel}`;
    }

    const delegatedSection = document.getElementById('delegatedSwitchesSection');
    const delegatedList = document.getElementById('delegatedSwitchesList');
    const lockedSection = document.getElementById('lockedSwitchesSection');
    const lockedList = document.getElementById('lockedSwitchesList');

    const delegatedEntries = [];
    const lockedEntries = [];

    for (const [key, meta] of Object.entries(state.switchMeta)) {
      if (state.delegatedSwitches[key]) {
        delegatedEntries.push([key, meta]);
      } else {
        lockedEntries.push([key, meta]);
      }
    }

    const hasDelegated = delegatedEntries.length > 0;
    if (delegatedSection) {
      delegatedSection.classList.toggle('hidden', !hasDelegated);
    }

    if (delegatedList) {
      if (!hasDelegated) {
        delegatedList.innerHTML = '';
      } else {
        delegatedList.innerHTML = delegatedEntries
          .map(([key, meta]) => {
            const isChecked = Boolean(state.effectiveSettings[key]);
            const desc = meta.description ? escapeHtml(meta.description) : '';
            return `
              <div class="relative flex items-center justify-between gap-3 py-2.5 border-b border-slate-800/80 last:border-b-0" data-pref-tip-row>
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="text-sm font-medium text-slate-200 truncate">${escapeHtml(meta.label)}</span>
                  ${renderSwitchInfoTipHtml(meta.label, meta.description)}
                </div>
                <label class="relative inline-flex items-center cursor-pointer shrink-0">
                  <input type="checkbox" class="sr-only peer" data-delegated-switch="${escapeHtml(key)}" ${isChecked ? 'checked' : ''} aria-label="切换${escapeHtml(meta.label)}">
                  <div class="w-10 h-5 bg-slate-700 rounded-full peer-checked:bg-blue-600 transition-colors"></div>
                  <div class="absolute left-0.5 top-0.5 w-4 h-4 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
                </label>
                ${desc ? `<div role="tooltip" data-pref-tip-pop class="hidden absolute left-0 right-0 top-full mt-1 z-50 px-2.5 py-2 rounded-md bg-slate-950/95 border border-slate-700/90 text-[11px] leading-relaxed text-slate-200 shadow-xl">${desc}</div>` : ''}
              </div>`;
          })
          .join('');
      }
    }

    renderDelegatedSourcePicker();

    if (lockedSection) {
      lockedSection.classList.toggle('hidden', lockedEntries.length === 0);
      lockedSection.classList.add('border-t', 'pt-3', 'border-slate-800');
    }

    if (lockedList) {
      lockedList.innerHTML = lockedEntries
        .map(([key, meta]) => {
          const val = Boolean(state.effectiveSettings[key]);
          const desc = meta.description ? escapeHtml(meta.description) : '';
          return `
            <div class="relative flex items-center justify-between gap-2 py-1.5 text-xs" data-pref-tip-row>
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-slate-400 truncate">${escapeHtml(meta.label)}</span>
                ${renderSwitchInfoTipHtml(meta.label, meta.description)}
              </div>
              <span class="shrink-0 ${val ? 'text-emerald-400' : 'text-slate-500'}">${val ? '已开启' : '已关闭'} · 管理员锁定</span>
              ${desc ? `<div role="tooltip" data-pref-tip-pop class="hidden absolute left-0 right-0 top-full mt-1 z-50 px-2.5 py-2 rounded-md bg-slate-950/95 border border-slate-700/90 text-[11px] leading-relaxed text-slate-200 shadow-xl">${desc}</div>` : ''}
            </div>`;
        })
        .join('');
    }
  }

  /**
   * Optimistically apply preference patch to UI & 30-day cache immediately,
   * then coalesce consecutive adjustments of the same category into a single async PUT.
   */
  function queueDelegatedPreferencePatch(patch, { rebuildSourcePicker = false } = {}) {
    const prevYellowFilter = Boolean(state.effectiveSettings.yellowFilterEnabled);
    const prevSourcesFingerprint = currentSourcesFingerprint;

    // 1. Immediate optimistic UI & local cache update
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'selectedSourceCodes' && Array.isArray(v)) {
        state.activeSourceCodes = [...v];
      } else if (k in state.effectiveSettings && typeof v === 'boolean') {
        state.effectiveSettings[k] = v;
      }
    }

    // When toggling yellowFilterEnabled, immediately filter out or restore authorized adult sources
    if ('yellowFilterEnabled' in patch) {
      const nextYellow = Boolean(state.effectiveSettings.yellowFilterEnabled);
      if (nextYellow) {
        const nonAdultCodes = (state.allowedSources || []).filter((s) => !s.is_adult).map((s) => s.code);
        const nonAdultSet = new Set(nonAdultCodes);
        const kept = state.activeSourceCodes.filter((c) => nonAdultSet.has(c));
        state.activeSourceCodes = kept.length > 0 ? kept : nonAdultCodes;
      } else if (prevYellowFilter && !nextYellow) {
        const adultCodes = (state.allowedSources || []).filter((s) => s.is_adult).map((s) => s.code);
        const mergedSet = new Set([...state.activeSourceCodes, ...adultCodes]);
        state.activeSourceCodes = (state.allowedSources || [])
          .map((s) => s.code)
          .filter((code) => mergedSet.has(code));
        if (
          adultCodes.length > 0 &&
          state.delegatedSwitches.allowSourceSelection &&
          state.effectiveSettings.allowSourceSelection &&
          !('selectedSourceCodes' in patch)
        ) {
          patch = { ...patch, selectedSourceCodes: [...state.activeSourceCodes] };
        }
      }
      rebuildSourcePicker = true;
    }

    syncRuntimeGlobalsAndStorage();
    const snapshot = buildAuthSnapshotPayload();
    currentConfigFingerprint = computeConfigFingerprint(snapshot);
    currentSourcesFingerprint = computeSourcesFingerprint(snapshot);
    saveAuthCache(snapshot, true);

    if (rebuildSourcePicker || 'selectedSourceCodes' in patch) {
      renderDelegatedSourcePicker();
    }

    if ('doubanEnabled' in patch && typeof window.updateDoubanVisibility === 'function') {
      window.updateDoubanVisibility();
    }
    if ('allowDoubanTagManage' in patch && typeof window.renderDoubanTags === 'function') {
      window.renderDoubanTags();
    }

    const sourcesChanged =
      'yellowFilterEnabled' in patch ||
      'selectedSourceCodes' in patch ||
      currentSourcesFingerprint !== prevSourcesFingerprint;
    if (sourcesChanged) {
      document.dispatchEvent(
        new CustomEvent('libretvConfigUpdated', {
          detail: {
            state,
            sourcesChanged: true,
            reason: 'yellowFilterEnabled' in patch ? 'yellow_filter_toggle' : 'user_source_toggle',
          },
        })
      );
    }

    // 2. Coalesce into pending batch queue
    pendingPrefPatch = { ...pendingPrefPatch, ...patch };
    setPrefSyncStatus('待同步到后台...', 'syncing');

    if (pendingPrefTimer) {
      clearTimeout(pendingPrefTimer);
    }
    pendingPrefTimer = setTimeout(() => {
      pendingPrefTimer = null;
      flushPendingPreferences();
    }, PREFS_DEBOUNCE_MS);
  }

  async function flushPendingPreferences({ keepalive = false } = {}) {
    if (!state.authenticated) {
      pendingPrefPatch = {};
      return;
    }
    const keys = Object.keys(pendingPrefPatch);
    if (keys.length === 0) return;

    if (prefSyncInFlight && !keepalive) {
      // Wait and re-flush once in-flight request finishes
      if (!pendingPrefTimer) {
        pendingPrefTimer = setTimeout(() => {
          pendingPrefTimer = null;
          flushPendingPreferences();
        }, 350);
      }
      return;
    }

    const batchPayload = { ...pendingPrefPatch };
    pendingPrefPatch = {};
    prefSyncInFlight = true;
    setPrefSyncStatus('正在后台同步...', 'syncing');

    try {
      const res = await apiFetch('/api/me/preferences', {
        method: 'PUT',
        body: batchPayload,
        keepalive,
      });
      if (!keepalive && res && res.config) {
        // Keep any newer optimistic edits queued while this request was in-flight
        const merged = { ...res.config };
        if (Object.keys(pendingPrefPatch).length > 0) {
          merged.effectiveSettings = { ...(merged.effectiveSettings || {}) };
          for (const [k, v] of Object.entries(pendingPrefPatch)) {
            if (k === 'selectedSourceCodes' && Array.isArray(v)) {
              merged.activeSourceCodes = [...v];
            } else if (typeof v === 'boolean') {
              merged.effectiveSettings[k] = v;
            }
          }
        }
        applyEffectiveConfig(merged, {
          persistCache: true,
          preserveExpiry: true,
          fullRenderPrefs: false,
        });
      }
      setPrefSyncStatus('已自动同步', 'saved');
    } catch (err) {
      setPrefSyncStatus('同步失败', 'error');
      if (!keepalive && state.authenticated) {
        if (typeof window.showToast === 'function') {
          window.showToast(err.message || '设置同步失败，已恢复服务器配置', 'error');
        }
        await refreshSession({ forceNetwork: true });
      }
    } finally {
      prefSyncInFlight = false;
      if (!keepalive && Object.keys(pendingPrefPatch).length > 0 && !pendingPrefTimer) {
        pendingPrefTimer = setTimeout(() => {
          pendingPrefTimer = null;
          flushPendingPreferences();
        }, 300);
      }
    }
  }

  function showAuthModal(mode = 'login') {
    const modal = document.getElementById('authModal');
    if (!modal) return;
    const titleEl = document.getElementById('authModalTitle');
    const subEl = document.getElementById('authModalSubtitle');
    const loginForm = document.getElementById('frontendLoginForm');
    const setupForm = document.getElementById('frontendSetupForm');

    if (mode === 'setup') {
      if (titleEl) titleEl.textContent = '首次初始化管理员账号';
      if (subEl) subEl.textContent = '系统尚未创建管理员账号。请先创建管理员以启用集中后台与用户访问控制。';
      loginForm?.classList.add('hidden');
      setupForm?.classList.remove('hidden');
    } else {
      if (titleEl) titleEl.textContent = '登录 LibreTV';
      if (subEl) subEl.textContent = '请输入管理员为您分配的账号与密码继续观影';
      setupForm?.classList.add('hidden');
      loginForm?.classList.remove('hidden');
    }

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
  }

  function hideAuthModal() {
    const modal = document.getElementById('authModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.style.display = 'none';
  }

  async function loadServerRecentSearches() {
    if (!state.authenticated || !state.effectiveSettings.allowSearchHistory) {
      state.recentSearches = [];
      return [];
    }
    const reqVersion = searchHistoryVersion;
    try {
      const res = await apiFetch('/api/me/searches?limit=8');
      // Ignore stale responses if the user deleted/cleared search history while request was in-flight
      if (reqVersion !== searchHistoryVersion) {
        return state.recentSearches;
      }
      const items = Array.isArray(res.items) ? res.items : [];
      state.recentSearches = pendingSearchClearAll
        ? []
        : items.filter((it) => !pendingSearchDeleteKeywords.has(it.text));
      if (typeof window.renderSearchHistory === 'function') {
        window.renderSearchHistory();
      }
      return state.recentSearches;
    } catch {
      return state.recentSearches;
    }
  }

  async function recordWatchHistory(entry) {
    if (!state.authenticated || !entry || !entry.title) return null;
    try {
      const res = await apiFetch('/api/watch-history', {
        method: 'POST',
        body: entry,
      });
      return res.item || null;
    } catch {
      return null;
    }
  }

  async function logSearch(keyword, sourcesUsed = [], resultCount = 0) {
    if (!state.authenticated || !keyword) return;
    const trimmed = String(keyword).trim();
    if (!trimmed) return;

    // Optimistically update local recent searches immediately
    if (state.effectiveSettings.allowSearchHistory) {
      searchHistoryVersion += 1;
      pendingSearchClearAll = false;
      pendingSearchDeleteKeywords.delete(trimmed);
      const next = [
        { text: trimmed, timestamp: Date.now() },
        ...(state.recentSearches || []).filter((item) => item.text !== trimmed),
      ].slice(0, 8);
      state.recentSearches = next;
      if (typeof window.renderSearchHistory === 'function') {
        window.renderSearchHistory();
      }
    }

    try {
      await apiFetch('/api/logs/search', {
        method: 'POST',
        body: { keyword: trimmed, sourcesUsed, resultCount },
        keepalive: true,
      });
    } catch {
      // Non-blocking search log
    }
  }

  function clearServerSearchHistory(keyword = null) {
    searchHistoryVersion += 1;
    const trimmed = keyword ? String(keyword).trim() : '';

    // 1. Immediate optimistic UI & local memory update (0ms perceived latency)
    if (trimmed) {
      state.recentSearches = (state.recentSearches || []).filter((item) => item.text !== trimmed);
    } else {
      state.recentSearches = [];
    }
    if (typeof window.renderSearchHistory === 'function') {
      window.renderSearchHistory();
    }

    if (!state.authenticated) return;

    // 2. Coalesce rapid single deletions or collapse into a single clearAll async request
    if (!trimmed) {
      pendingSearchClearAll = true;
      pendingSearchDeleteKeywords.clear();
    } else if (!pendingSearchClearAll) {
      pendingSearchDeleteKeywords.add(trimmed);
    }

    if (pendingSearchDeleteTimer) {
      clearTimeout(pendingSearchDeleteTimer);
    }
    pendingSearchDeleteTimer = setTimeout(() => {
      pendingSearchDeleteTimer = null;
      flushPendingSearchHistoryDeletes();
    }, HISTORY_DELETE_DEBOUNCE_MS);
  }

  async function flushPendingSearchHistoryDeletes({ keepalive = false } = {}) {
    if (!state.authenticated) {
      pendingSearchClearAll = false;
      pendingSearchDeleteKeywords.clear();
      return;
    }
    if (!pendingSearchClearAll && pendingSearchDeleteKeywords.size === 0) return;

    if (searchDeleteInFlight && !keepalive) {
      if (!pendingSearchDeleteTimer) {
        pendingSearchDeleteTimer = setTimeout(() => {
          pendingSearchDeleteTimer = null;
          flushPendingSearchHistoryDeletes();
        }, 300);
      }
      return;
    }

    const doClearAll = pendingSearchClearAll;
    const keywords = doClearAll ? [] : Array.from(pendingSearchDeleteKeywords);
    pendingSearchClearAll = false;
    pendingSearchDeleteKeywords.clear();
    searchDeleteInFlight = true;

    try {
      const body = doClearAll ? { clearAll: true } : { keywords };
      await apiFetch('/api/me/searches', {
        method: 'DELETE',
        body,
        keepalive,
      });
    } catch (err) {
      console.warn('后台异步清理搜索记录失败:', err);
    } finally {
      searchDeleteInFlight = false;
      if (!keepalive && (pendingSearchClearAll || pendingSearchDeleteKeywords.size > 0) && !pendingSearchDeleteTimer) {
        pendingSearchDeleteTimer = setTimeout(() => {
          pendingSearchDeleteTimer = null;
          flushPendingSearchHistoryDeletes();
        }, 300);
      }
    }
  }

  function clearServerWatchHistory(showIdentifier = null) {
    if (!state.authenticated) return;
    const trimmed = showIdentifier ? String(showIdentifier).trim() : '';

    if (!trimmed) {
      pendingWatchClearAll = true;
      pendingWatchDeleteIds.clear();
    } else if (!pendingWatchClearAll) {
      pendingWatchDeleteIds.add(trimmed);
    }

    if (pendingWatchDeleteTimer) {
      clearTimeout(pendingWatchDeleteTimer);
    }
    pendingWatchDeleteTimer = setTimeout(() => {
      pendingWatchDeleteTimer = null;
      flushPendingWatchHistoryDeletes();
    }, HISTORY_DELETE_DEBOUNCE_MS);
  }

  async function flushPendingWatchHistoryDeletes({ keepalive = false } = {}) {
    if (!state.authenticated) {
      pendingWatchClearAll = false;
      pendingWatchDeleteIds.clear();
      return;
    }
    if (!pendingWatchClearAll && pendingWatchDeleteIds.size === 0) return;

    if (watchDeleteInFlight && !keepalive) {
      if (!pendingWatchDeleteTimer) {
        pendingWatchDeleteTimer = setTimeout(() => {
          pendingWatchDeleteTimer = null;
          flushPendingWatchHistoryDeletes();
        }, 300);
      }
      return;
    }

    const doClearAll = pendingWatchClearAll;
    const showIdentifiers = doClearAll ? [] : Array.from(pendingWatchDeleteIds);
    pendingWatchClearAll = false;
    pendingWatchDeleteIds.clear();
    watchDeleteInFlight = true;

    try {
      const body = doClearAll ? { clearAll: true } : { showIdentifiers };
      await apiFetch('/api/me/watch-history', {
        method: 'DELETE',
        body,
        keepalive,
      });
    } catch (err) {
      console.warn('后台异步清理观看历史失败:', err);
    } finally {
      watchDeleteInFlight = false;
      if (!keepalive && (pendingWatchClearAll || pendingWatchDeleteIds.size > 0) && !pendingWatchDeleteTimer) {
        pendingWatchDeleteTimer = setTimeout(() => {
          pendingWatchDeleteTimer = null;
          flushPendingWatchHistoryDeletes();
        }, 300);
      }
    }
  }

  function updateCachedSourceSpeeds(speedList) {
    if (!Array.isArray(speedList) || !state.allowedSources.length) return;
    const byCode = new Map(speedList.map((item) => [item.code, item]));
    let changed = false;
    state.allowedSources = state.allowedSources.map((src) => {
      const next = byCode.get(src.code);
      if (!next) return src;
      changed = true;
      return {
        ...src,
        lastLatencyMs: next.lastLatencyMs ?? null,
        lastCheckOk: next.lastCheckOk ?? null,
        lastCheckedAt: next.lastCheckedAt ?? null,
        lastStatusCode: next.lastStatusCode ?? null,
      };
    });
    if (changed) {
      rebuildSourceMetaMap();
      syncRuntimeGlobalsAndStorage();
      const snapshot = buildAuthSnapshotPayload();
      currentConfigFingerprint = computeConfigFingerprint(snapshot);
      saveAuthCache(snapshot, true);
    }
  }

  /**
   * Silently fetch /api/auth/me in background to pick up admin data source, tag,
   * or permission changes without requiring any manual user action.
   * Preserves 30-day local cache on transient network errors; triggers re-login ONLY on 401/unauthenticated.
   */
  async function syncEffectiveConfigInBackground({ force = false, reason = 'auto' } = {}) {
    if (!state.authenticated) return false;
    if (bgConfigSyncInFlight) {
      if (force) bgConfigSyncQueued = true;
      return false;
    }
    const now = Date.now();
    if (!force && now - lastBgConfigSyncAt < BG_CONFIG_SYNC_MIN_INTERVAL_MS) {
      return false;
    }

    bgConfigSyncInFlight = true;
    lastBgConfigSyncAt = now;

    try {
      const res = await fetch('/api/auth/me', {
        method: 'GET',
        headers: { 'X-Requested-With': 'LibreTV-Client' },
        credentials: 'include',
        cache: 'no-store',
      });

      if (res.status === 401) {
        handleUnauthorized();
        return false;
      }
      if (!res.ok) {
        // Ignore transient 5xx/proxy errors to preserve 30-day offline/resilient boot cache
        return false;
      }

      const me = await res.json().catch(() => null);
      if (!me || typeof me !== 'object') return false;

      if (!me.authenticated || !me.user) {
        handleUnauthorized();
        return false;
      }

      // Preserve any unsynced optimistic user preference adjustments
      const merged = { ...me };
      if (Object.keys(pendingPrefPatch).length > 0) {
        merged.effectiveSettings = { ...(merged.effectiveSettings || {}) };
        const allowedSet = new Set((merged.allowedSources || []).map((s) => s.code));
        for (const [k, v] of Object.entries(pendingPrefPatch)) {
          if (k === 'selectedSourceCodes' && Array.isArray(v)) {
            const validSelected = v.filter((code) => allowedSet.has(code));
            if (validSelected.length > 0) {
              merged.activeSourceCodes = validSelected;
            }
          } else if (typeof v === 'boolean') {
            merged.effectiveSettings[k] = v;
          }
        }
      }

      const nextFingerprint = computeConfigFingerprint(merged);
      const nextSourcesFingerprint = computeSourcesFingerprint(merged);
      if (nextFingerprint === currentConfigFingerprint) {
        return false;
      }

      const sourcesChanged = nextSourcesFingerprint !== currentSourcesFingerprint;
      applyEffectiveConfig(merged, {
        persistCache: true,
        preserveExpiry: true,
        fullRenderPrefs: true,
        emitReady: false,
        emitUpdated: true,
        sourcesChanged,
        updateReason: reason,
      });
      return true;
    } catch {
      // Transient network error: keep local 30-day cache intact
      return false;
    } finally {
      bgConfigSyncInFlight = false;
      if (bgConfigSyncQueued) {
        bgConfigSyncQueued = false;
        setTimeout(() => {
          syncEffectiveConfigInBackground({ force: true, reason: 'queued' });
        }, 250);
      }
    }
  }

  function setupAutoConfigSync() {
    // 1. Same-browser instant sync via BroadcastChannel when admin modifies sources/groups/users
    if (typeof BroadcastChannel === 'function' && !configSyncChannel) {
      try {
        configSyncChannel = new BroadcastChannel(CONFIG_SYNC_CHANNEL_NAME);
        configSyncChannel.addEventListener('message', (event) => {
          if (event?.data?.type === 'config-changed') {
            syncEffectiveConfigInBackground({ force: true, reason: event.data.reason || 'admin_broadcast' });
          }
        });
      } catch {
        configSyncChannel = null;
      }
    }

    // 2. Cross-tab fallback via localStorage storage event
    window.addEventListener('storage', (e) => {
      if (e.key === CONFIG_SYNC_STORAGE_KEY && e.newValue) {
        syncEffectiveConfigInBackground({ force: true, reason: 'storage_broadcast' });
      }
    });

    // 3. Re-sync when user switches back to this tab or focuses window (handles cross-device admin changes)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.authenticated) {
        syncEffectiveConfigInBackground({ force: false, reason: 'visibility' });
      }
    });
    window.addEventListener('focus', () => {
      if (state.authenticated) {
        syncEffectiveConfigInBackground({ force: false, reason: 'focus' });
      }
    });

    // 4. Periodic silent check while tab stays open (every 60s)
    if (!configSyncPollTimer) {
      configSyncPollTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && state.authenticated) {
          syncEffectiveConfigInBackground({ force: false, reason: 'poll' });
        }
      }, BG_CONFIG_SYNC_POLL_INTERVAL_MS);
    }
  }

  async function refreshSession({ forceNetwork = false } = {}) {
    // 1. Instant boot from 30-day local cache when available (no blocking network check)
    if (!forceNetwork) {
      const cached = readAuthCache();
      if (cached && cached.payload && cached.payload.user) {
        state.initialized = true;
        hideAuthModal();
        applyEffectiveConfig(cached.payload, { persistCache: false });
        // Non-blocking background sync: immediately pick up any admin source/policy updates
        syncEffectiveConfigInBackground({ force: true, reason: 'boot' }).catch(() => {});
        // Non-blocking background recent searches fetch (will automatically trigger re-login only if 401)
        if (document.getElementById('recentSearches')) {
          loadServerRecentSearches().catch(() => {});
        }
        return true;
      }
    }

    // 2. Network auth check (first login, cache expired after 30 days, or explicit refresh)
    try {
      const [status, me] = await Promise.all([
        apiFetch('/api/auth/status', { skipAuthRedirect: true }),
        apiFetch('/api/auth/me', { skipAuthRedirect: true }),
      ]);

      state.initialized = true;
      state.needsSetup = Boolean(status.needsSetup);

      if (status.needsSetup) {
        clearAuthCache();
        state.authenticated = false;
        showAuthModal('setup');
        return false;
      }

      if (!me.authenticated || !me.user) {
        clearAuthCache();
        state.authenticated = false;
        showAuthModal('login');
        return false;
      }

      hideAuthModal();
      applyEffectiveConfig(me, { persistCache: true, preserveExpiry: false });
      if (document.getElementById('recentSearches')) {
        loadServerRecentSearches().catch(() => {});
      }
      return true;
    } catch (err) {
      console.error('初始化会话失败:', err);
      return false;
    }
  }

  function toggleUserPrefsPanel(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!state.authenticated) {
      showAuthModal(state.needsSetup ? 'setup' : 'login');
      return;
    }
    const panel = document.getElementById('userPrefsPanel');
    if (!panel) return;
    panel.classList.toggle('show');
    const historyPanel = document.getElementById('historyPanel');
    if (historyPanel && historyPanel.classList.contains('show')) {
      historyPanel.classList.remove('show');
    }
  }

  function bindFrontendAuthUi() {
    const loginForm = document.getElementById('frontendLoginForm');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = document.getElementById('frontendLoginError');
        errEl?.classList.add('hidden');
        const username = document.getElementById('frontendLoginUsername')?.value.trim() || '';
        const password = document.getElementById('frontendLoginPassword')?.value || '';
        if (!username || !password) {
          if (errEl) {
            errEl.textContent = '请输入用户名和密码';
            errEl.classList.remove('hidden');
          }
          return;
        }
        try {
          await apiFetch('/api/auth/login', {
            method: 'POST',
            body: { username, password },
            skipAuthRedirect: true,
          });
          await refreshSession({ forceNetwork: true });
          document.dispatchEvent(new CustomEvent('passwordVerified'));
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || '登录失败';
            errEl.classList.remove('hidden');
          }
        }
      });
    }

    const setupForm = document.getElementById('frontendSetupForm');
    if (setupForm) {
      setupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = document.getElementById('frontendSetupError');
        errEl?.classList.add('hidden');
        const username = document.getElementById('frontendSetupUsername')?.value.trim() || '';
        const password = document.getElementById('frontendSetupPassword')?.value || '';
        const confirm = document.getElementById('frontendSetupConfirm')?.value || '';
        if (!username || password.length < 6) {
          if (errEl) {
            errEl.textContent = '请输入用户名与至少 6 位密码';
            errEl.classList.remove('hidden');
          }
          return;
        }
        if (password !== confirm) {
          if (errEl) {
            errEl.textContent = '两次输入的密码不一致';
            errEl.classList.remove('hidden');
          }
          return;
        }
        try {
          await apiFetch('/api/auth/setup', {
            method: 'POST',
            body: { username, displayName: username, password },
            skipAuthRedirect: true,
          });
          await refreshSession({ forceNetwork: true });
          document.dispatchEvent(new CustomEvent('passwordVerified'));
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || '初始化失败';
            errEl.classList.remove('hidden');
          }
        }
      });
    }

    const prefsPanel = document.getElementById('userPrefsPanel');
    if (prefsPanel) {
      const closeAllPrefTips = (exceptRow = null) => {
        prefsPanel.querySelectorAll('[data-pref-tip-row]').forEach((row) => {
          if (row === exceptRow) return;
          const pop = row.querySelector('[data-pref-tip-pop]');
          const btn = row.querySelector('[data-pref-tip-btn]');
          if (pop) {
            delete pop.dataset.pinned;
            if (!pop.dataset.hovered) pop.classList.add('hidden');
          }
          if (btn) btn.setAttribute('aria-expanded', 'false');
        });
      };

      prefsPanel.addEventListener('click', (e) => {
        const tipBtn = e.target.closest('[data-pref-tip-btn]');
        if (tipBtn) {
          e.preventDefault();
          e.stopPropagation();
          const row = tipBtn.closest('[data-pref-tip-row]');
          const pop = row?.querySelector('[data-pref-tip-pop]');
          if (!pop) return;
          const willOpen = pop.dataset.pinned !== '1';
          closeAllPrefTips(row);
          if (willOpen) {
            pop.dataset.pinned = '1';
            pop.classList.remove('hidden');
            tipBtn.setAttribute('aria-expanded', 'true');
          } else {
            delete pop.dataset.pinned;
            pop.classList.add('hidden');
            tipBtn.setAttribute('aria-expanded', 'false');
          }
          return;
        }
        if (!e.target.closest('[data-pref-tip-pop]')) {
          closeAllPrefTips();
        }
      });

      prefsPanel.addEventListener('mouseover', (e) => {
        const tipBtn = e.target.closest('[data-pref-tip-btn]');
        if (!tipBtn) return;
        const row = tipBtn.closest('[data-pref-tip-row]');
        const pop = row?.querySelector('[data-pref-tip-pop]');
        if (pop) {
          pop.dataset.hovered = '1';
          pop.classList.remove('hidden');
        }
      });

      prefsPanel.addEventListener('mouseout', (e) => {
        const tipBtn = e.target.closest('[data-pref-tip-btn]');
        if (!tipBtn) return;
        const row = tipBtn.closest('[data-pref-tip-row]');
        const pop = row?.querySelector('[data-pref-tip-pop]');
        if (pop) {
          delete pop.dataset.hovered;
          if (pop.dataset.pinned !== '1') {
            pop.classList.add('hidden');
          }
        }
      });

      prefsPanel.addEventListener('change', (e) => {
        const switchInput = e.target.closest('[data-delegated-switch]');
        if (switchInput) {
          const key = switchInput.dataset.delegatedSwitch;
          queueDelegatedPreferencePatch(
            { [key]: switchInput.checked },
            { rebuildSourcePicker: key === 'allowSourceSelection' || key === 'yellowFilterEnabled' }
          );
          return;
        }
        const srcCheckbox = e.target.closest('[data-delegated-source]');
        if (srcCheckbox) {
          const checkedCodes = Array.from(
            prefsPanel.querySelectorAll('[data-delegated-source]:checked')
          ).map((cb) => cb.dataset.delegatedSource);
          if (checkedCodes.length === 0) {
            srcCheckbox.checked = true;
            if (typeof window.showToast === 'function') {
              window.showToast('至少需要保留一个数据源', 'warning');
            }
            return;
          }
          queueDelegatedPreferencePatch({ selectedSourceCodes: checkedCodes });
        }
      });

      document.addEventListener('click', (e) => {
        const menuBtn = document.getElementById('userMenuBtn');
        if (!prefsPanel.contains(e.target)) {
          closeAllPrefTips();
        }
        if (
          prefsPanel.classList.contains('show') &&
          !prefsPanel.contains(e.target) &&
          (!menuBtn || !menuBtn.contains(e.target))
        ) {
          prefsPanel.classList.remove('show');
        }
      });
    }

    const logoutBtn = document.getElementById('frontendLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        clearAuthCache();
        resetPendingAsyncQueues();
        currentConfigFingerprint = '';
        currentSourcesFingerprint = '';
        await apiFetch('/api/auth/logout', { method: 'POST', body: {}, skipAuthRedirect: true }).catch(() => {});
        state.authenticated = false;
        state.user = null;
        document.getElementById('userPrefsPanel')?.classList.remove('show');
        renderTopUserControls();
        showAuthModal('login');
      });
    }

    // Flush queued preference & history delete edits before tab hide/navigation
    const flushAllPendingAsync = () => {
      flushPendingPreferences({ keepalive: true });
      flushPendingSearchHistoryDeletes({ keepalive: true });
      flushPendingWatchHistoryDeletes({ keepalive: true });
    };
    window.addEventListener('pagehide', flushAllPendingAsync);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushAllPendingAsync();
      }
    });
  }

  window.LibreAuth = {
    getState: () => state,
    isAuthenticated: () => state.authenticated,
    needsSetup: () => state.needsSetup,
    getSetting: (key, fallback = false) =>
      state.effectiveSettings && key in state.effectiveSettings
        ? Boolean(state.effectiveSettings[key])
        : fallback,
    getRecentSearches: () => state.recentSearches || [],
    getSourceMeta: (code) => state.sourceMetaMap[code] || null,
    getAllowedSources: () => getVisibleAllowedSources(),
    updateCachedSourceSpeeds,
    syncEffectiveConfigInBackground,
    handleUnauthorized,
    clearAuthCache,
    flushPendingPreferences,
    flushPendingSearchHistoryDeletes,
    flushPendingWatchHistoryDeletes,
    showAuthModal,
    hideAuthModal,
    refreshSession,
    toggleUserPrefsPanel,
    recordWatchHistory,
    logSearch,
    clearServerSearchHistory,
    clearServerWatchHistory,
  };

  window.toggleUserPrefsPanel = toggleUserPrefsPanel;

  document.addEventListener('DOMContentLoaded', async () => {
    bindFrontendAuthUi();
    setupAutoConfigSync();
    await refreshSession({ forceNetwork: false });
  });
})();
