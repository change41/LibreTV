/**
 * LibreTV Admin Control Plane Client Application
 * Communicates with /api/* (backed by Cloudflare D1 SQLite or local Node SQLite D1 adapter).
 */

(function () {
  'use strict';

  const TAB_TITLES = {
    overview: '概览仪表盘',
    users: '用户管理',
    groups: '权限组与开关授权',
    sources: '数据源管理',
    settings: '全局设置与存储',
    logs: '观看与搜索记录',
  };

  const AUTH_CACHE_KEY = 'libretv_auth_cache_v1';
  const AUTH_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const ASYNC_SYNC_DEBOUNCE_MS = 400;
  const HEALTH_CHECK_CHUNK_SIZE = 10;
  const DEFAULT_SOURCE_TAG = '默认';

  const state = {
    currentUser: null,
    activeTab: 'overview',
    switchMeta: {},
    groups: [],
    sources: [],
    allSources: [],
    availableTags: [],
    users: [],
    globalSettings: null,
    sourceFilter: 'all',
    sourceTagFilter: '',
    selectedSourceIds: new Set(),
    importTab: 'text',
    detailModalSourceId: null,
    logTab: 'watch',
    logOffset: 0,
    logLimit: 25,
    logTotal: 0,
  };

  // Coalesced serialized async queues for admin settings & source enable toggles
  const pendingSourceStateMap = new Map();
  const inFlightSourceStateMap = new Map();
  let sourceStateFlushInFlight = false;
  let sourceLoadSeq = 0;
  let pendingSourceStateTimer = null;
  let pendingSettingsTimer = null;
  let settingsStatusHideTimer = null;
  let sourceStatusHideTimer = null;

  function readAdminAuthCache() {
    try {
      const raw = localStorage.getItem(AUTH_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.payload || !parsed.payload.user) return null;
      if (!Number.isFinite(parsed.expiresAt) || Date.now() >= parsed.expiresAt) {
        localStorage.removeItem(AUTH_CACHE_KEY);
        return null;
      }
      return parsed.payload;
    } catch {
      return null;
    }
  }

  function saveAdminAuthCache(payload) {
    try {
      localStorage.setItem(
        AUTH_CACHE_KEY,
        JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
          payload,
        })
      );
    } catch {
      // ignore
    }
  }

  function clearAdminAuthCache() {
    try {
      localStorage.removeItem(AUTH_CACHE_KEY);
    } catch {
      // ignore
    }
  }

  // ---- Safe HTML escaping & formatting ----
  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(ms) {
    if (!ms) return '—';
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatDuration(seconds) {
    const s = Math.floor(Number(seconds) || 0);
    if (s <= 0) return '00:00';
    const hours = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function formatEpisodeLabel(row) {
    const total = Number(row.totalEpisodes || 1);
    const idx = Number(row.episodeIndex || 0);
    if (total > 1) {
      return `第 ${idx + 1} / ${total} 集`;
    }
    return idx > 0 ? `第 ${idx + 1} 集` : '正片';
  }

  function renderProgressCell(row) {
    const pos = Number(row.playbackPosition || 0);
    const dur = Number(row.duration || 0);
    const pct = Number(row.progressPercent || 0);
    if (dur > 0) {
      return `
        <div class="min-w-[130px]">
          <div class="flex items-center justify-between text-xs tabular-nums mb-1">
            <span class="text-slate-200">${formatDuration(pos)} / ${formatDuration(dur)}</span>
            <span class="text-sky-400 font-medium">${pct}%</span>
          </div>
          <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div class="h-full bg-sky-500 rounded-full" style="width: ${pct}%"></div>
          </div>
        </div>`;
    }
    if (pos > 0) {
      return `<span class="text-xs text-slate-300 tabular-nums">已看 ${formatDuration(pos)}</span>`;
    }
    return `<span class="text-xs text-dim">刚开始观看</span>`;
  }

  let toastTimer = null;
  function showToast(msg, type = 'info') {
    const el = document.getElementById('adminToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden', 'text-ok', 'text-danger', 'text-warn');
    if (type === 'success') el.classList.add('text-ok');
    else if (type === 'error') el.classList.add('text-danger');
    else if (type === 'warning') el.classList.add('text-warn');

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3200);
  }

  const CONFIG_SYNC_CHANNEL_NAME = 'libretv_config_sync';
  const CONFIG_SYNC_STORAGE_KEY = 'libretv_config_sync_ts';
  let adminConfigSyncChannel = null;

  function notifyFrontendConfigChanged(reason = 'admin_update') {
    const ts = Date.now();
    try {
      if (typeof BroadcastChannel === 'function') {
        if (!adminConfigSyncChannel) {
          adminConfigSyncChannel = new BroadcastChannel(CONFIG_SYNC_CHANNEL_NAME);
        }
        adminConfigSyncChannel.postMessage({ type: 'config-changed', reason, at: ts });
      }
    } catch {
      // Ignore BroadcastChannel errors
    }
    try {
      localStorage.setItem(CONFIG_SYNC_STORAGE_KEY, String(ts));
    } catch {
      // Ignore storage quota errors
    }
  }

  function shouldNotifyFrontendForPath(path, method) {
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
    return (
      path.startsWith('/api/admin/sources') ||
      path.startsWith('/api/admin/groups') ||
      path.startsWith('/api/admin/users') ||
      path.startsWith('/api/admin/settings') ||
      path.startsWith('/api/admin/config/import')
    );
  }

  async function apiRequest(path, options = {}) {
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
      clearAdminAuthCache();
      state.currentUser = null;
      showAdminAuthGate('login', '登录状态已过期，请重新登录管理后台。');
      const err = new Error('登录状态已过期，请重新登录');
      err.status = 401;
      throw err;
    }

    const data = await res.json().catch(() => ({ ok: false, error: `请求失败 (${res.status})` }));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    if (shouldNotifyFrontendForPath(path, method)) {
      notifyFrontendConfigChanged(`${method}:${path}`);
    }
    return data;
  }

  function showAdminAuthGate(mode, subtitleText = '') {
    const authGate = document.getElementById('authGate');
    const adminApp = document.getElementById('adminApp');
    const setupForm = document.getElementById('setupForm');
    const loginForm = document.getElementById('loginForm');
    const forbiddenNotice = document.getElementById('forbiddenNotice');
    const titleEl = document.getElementById('authGateTitle');
    const subEl = document.getElementById('authGateSubtitle');

    setupForm.classList.add('hidden');
    loginForm.classList.add('hidden');
    forbiddenNotice.classList.add('hidden');
    authGate.classList.remove('hidden');
    adminApp.classList.add('hidden');

    if (mode === 'setup') {
      titleEl.textContent = '初始化管理员账号';
      subEl.textContent = subtitleText || '首次启动 LibreTV 管理后台，请先创建首个管理员账号。创建后该引导页将自动锁定。';
      setupForm.classList.remove('hidden');
    } else if (mode === 'forbidden') {
      titleEl.textContent = '权限不足';
      subEl.textContent = subtitleText;
      forbiddenNotice.classList.remove('hidden');
    } else {
      titleEl.textContent = '管理员登录';
      subEl.textContent = subtitleText || '请输入管理员账号与密码进入集中控制台。';
      loginForm.classList.remove('hidden');
    }
  }

  // ---- Auth Bootstrap & Gate (30-Day Local Cache Instant Boot + 401 Re-Auth) ----
  async function bootstrapAuth({ forceNetwork = false } = {}) {
    const authGate = document.getElementById('authGate');
    const adminApp = document.getElementById('adminApp');

    if (!forceNetwork) {
      const cached = readAdminAuthCache();
      if (cached && cached.user && cached.user.role === 'admin') {
        state.currentUser = cached.user;
        state.switchMeta = cached.switchMeta || {};
        document.getElementById('sidebarAdminName').textContent = `${cached.user.displayName || cached.user.username}（管理员）`;
        authGate.classList.add('hidden');
        adminApp.classList.remove('hidden');
        try {
          await loadInitialData();
          switchTab(state.activeTab);
        } catch (err) {
          if (err?.status !== 401) {
            showToast(err.message || '加载后台数据失败', 'error');
          }
        }
        return;
      }
    }

    try {
      const [status, me] = await Promise.all([
        apiRequest('/api/auth/status', { skipAuthRedirect: true }),
        apiRequest('/api/auth/me', { skipAuthRedirect: true }),
      ]);

      if (status.needsSetup) {
        clearAdminAuthCache();
        showAdminAuthGate('setup');
        return;
      }

      if (!me.authenticated || !me.user) {
        clearAdminAuthCache();
        showAdminAuthGate('login');
        return;
      }

      if (me.user.role !== 'admin') {
        showAdminAuthGate('forbidden', `当前登录用户：${me.user.displayName || me.user.username}`);
        return;
      }

      saveAdminAuthCache(me);
      state.currentUser = me.user;
      state.switchMeta = me.switchMeta || {};
      document.getElementById('sidebarAdminName').textContent = `${me.user.displayName || me.user.username}（管理员）`;
      authGate.classList.add('hidden');
      adminApp.classList.remove('hidden');

      await loadInitialData();
      switchTab(state.activeTab);
    } catch (err) {
      showAdminAuthGate('login', err.message || '无法连接后台服务，请检查后端服务与数据库配置。');
    }
  }

  async function loadInitialData() {
    const [groupsRes, sourcesRes, settingsRes] = await Promise.all([
      apiRequest('/api/admin/groups'),
      apiRequest('/api/admin/sources'),
      apiRequest('/api/admin/settings'),
    ]);
    state.groups = groupsRes.items || [];
    state.switchMeta = groupsRes.switchMeta || settingsRes.switchMeta || state.switchMeta;
    state.sources = sourcesRes.items || [];
    state.allSources = sourcesRes.items || [];
    state.availableTags = sourcesRes.availableTags || [];
    state.globalSettings = settingsRes.settings || {};
    populateGroupFilterSelect();
    populateSourceTagFilter();
  }

  function parseTagInput(raw, fallbackToDefault = false) {
    const rawStr = Array.isArray(raw) ? raw.join(',') : String(raw ?? '');
    const seen = new Set();
    const list = [];
    for (const part of rawStr.split(/[,，;；、/|\s]+/)) {
      const cleaned = part.trim().slice(0, 24);
      if (!cleaned || cleaned === '*' || seen.has(cleaned)) continue;
      seen.add(cleaned);
      list.push(cleaned);
    }
    if (list.length === 0 && fallbackToDefault) {
      return [DEFAULT_SOURCE_TAG];
    }
    return list;
  }

  function getCatalogSources() {
    return state.allSources.length > 0 ? state.allSources : state.sources;
  }

  function getAvailableTagEntries(extraTags = []) {
    const map = new Map();
    for (const entry of state.availableTags || []) {
      if (!entry || !entry.tag) continue;
      map.set(entry.tag, {
        tag: entry.tag,
        totalCount: Number(entry.totalCount || 0),
        enabledCount: Number(entry.enabledCount || 0),
      });
    }
    if (map.size === 0) {
      for (const src of getCatalogSources()) {
        const tags = Array.isArray(src.tags) && src.tags.length > 0 ? src.tags : [DEFAULT_SOURCE_TAG];
        for (const tag of tags) {
          if (!map.has(tag)) map.set(tag, { tag, totalCount: 0, enabledCount: 0 });
          const item = map.get(tag);
          item.totalCount += 1;
          if (src.enabled) item.enabledCount += 1;
        }
      }
    }
    for (const extra of extraTags || []) {
      const t = String(extra || '').trim();
      if (t && t !== '*' && !map.has(t)) {
        map.set(t, { tag: t, totalCount: 0, enabledCount: 0 });
      }
    }
    if (!map.has(DEFAULT_SOURCE_TAG)) {
      map.set(DEFAULT_SOURCE_TAG, { tag: DEFAULT_SOURCE_TAG, totalCount: 0, enabledCount: 0 });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.tag === DEFAULT_SOURCE_TAG) return -1;
      if (b.tag === DEFAULT_SOURCE_TAG) return 1;
      return b.totalCount - a.totalCount || a.tag.localeCompare(b.tag, 'zh-CN');
    });
  }

  function populateSourceTagFilter() {
    const select = document.getElementById('sourceTagFilter');
    if (!select) return;
    const current = state.sourceTagFilter || '';
    const entries = getAvailableTagEntries(current ? [current] : []).filter(
      (e) => e.totalCount > 0 || e.tag === current
    );
    select.innerHTML =
      '<option value="">全部标签</option>' +
      entries
        .map(
          (e) =>
            `<option value="${escapeHtml(e.tag)}">${escapeHtml(e.tag)} (${e.totalCount})</option>`
        )
        .join('');
    select.value = current;
  }

  function renderTagSuggestions(containerId, inputId) {
    const wrap = document.getElementById(containerId);
    const input = document.getElementById(inputId);
    if (!wrap || !input) return;
    const entries = getAvailableTagEntries();
    const activeSet = new Set(parseTagInput(input.value, false));
    wrap.innerHTML =
      '<span class="text-[11px] text-slate-500">快捷标签：</span>' +
      entries
        .slice(0, 14)
        .map((e) => {
          const isSelected = activeSet.has(e.tag);
          const cls = isSelected
            ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
            : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-slate-500 hover:text-white';
          return `<button type="button" data-quick-tag="${escapeHtml(e.tag)}" data-target-input="${escapeHtml(inputId)}" data-suggestions-box="${escapeHtml(containerId)}" class="px-2 py-0.5 rounded-sm border text-[11px] transition-colors ${cls}">${escapeHtml(e.tag)}${e.totalCount ? ` <span class="text-slate-400">${e.totalCount}</span>` : ''}</button>`;
        })
        .join('');
  }

  function countMatchingEnabledSourcesByTags(selectedTags, allowAdult) {
    const tagSet = new Set(Array.isArray(selectedTags) ? selectedTags : []);
    if (tagSet.size === 0) return 0;
    let count = 0;
    for (const src of getCatalogSources()) {
      if (!src.enabled) continue;
      if (src.isAdult && !allowAdult) continue;
      const srcTags = Array.isArray(src.tags) && src.tags.length > 0 ? src.tags : [DEFAULT_SOURCE_TAG];
      if (srcTags.some((t) => tagSet.has(t))) count += 1;
    }
    return count;
  }

  function renderTagCheckboxes(listId, previewId, selectedTags, allowAdult) {
    const wrap = document.getElementById(listId);
    if (!wrap) return;
    const selectedSet = new Set(
      (Array.isArray(selectedTags) ? selectedTags : []).filter((t) => t && t !== '*')
    );
    const entries = getAvailableTagEntries(Array.from(selectedSet));
    wrap.innerHTML = entries
      .map(
        (entry) => `
        <label class="flex items-center justify-between gap-2 text-xs text-slate-300 cursor-pointer bg-slate-900/70 border border-slate-800/80 rounded px-2 py-1.5 hover:border-slate-700">
          <span class="inline-flex items-center gap-2 min-w-0">
            <input type="checkbox" value="${escapeHtml(entry.tag)}" ${selectedSet.has(entry.tag) ? 'checked' : ''}>
            <span class="truncate">${escapeHtml(entry.tag)}</span>
          </span>
          <span class="text-[11px] text-slate-500 tabular-nums shrink-0">${entry.enabledCount}/${entry.totalCount}</span>
        </label>`
      )
      .join('');
    updateTagMatchPreview(listId, previewId, allowAdult);
  }

  function updateTagMatchPreview(listId, previewId, allowAdult) {
    const previewEl = document.getElementById(previewId);
    if (!previewEl) return;
    const checkedTags = Array.from(
      document.querySelectorAll(`#${listId} input[type="checkbox"]:checked`)
    ).map((cb) => cb.value);
    if (checkedTags.length === 0) {
      previewEl.textContent = '请至少勾选 1 个标签';
      previewEl.className = 'text-amber-400 tabular-nums';
      return;
    }
    const matched = countMatchingEnabledSourcesByTags(checkedTags, allowAdult);
    previewEl.textContent = `已选 ${checkedTags.length} 个标签 · 当前自动匹配 ${matched} 个已启用数据源`;
    previewEl.className = 'text-sky-400 tabular-nums';
  }

  function resolveUserModalEffectiveAllowAdult() {
    const adultVal = document.getElementById('userFormAllowAdult')?.value || 'inherit';
    if (adultVal === 'allow') return true;
    if (adultVal === 'deny') return false;
    const groupId = document.getElementById('userFormGroup')?.value;
    const grp = state.groups.find((g) => g.id === groupId);
    return Boolean(grp?.allowAdultSources);
  }

  async function refreshAllSourcesCatalog() {
    try {
      const data = await apiRequest('/api/admin/sources');
      state.allSources = data.items || [];
      if (Array.isArray(data.availableTags)) {
        state.availableTags = data.availableTags;
      }
      populateSourceTagFilter();
    } catch {
      // ignore background refresh errors
    }
  }

  function populateGroupFilterSelect() {
    const select = document.getElementById('userGroupFilter');
    if (!select) return;
    const currentVal = select.value;
    select.innerHTML = '<option value="">全部权限组</option>' +
      state.groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');
    select.value = currentVal;
  }

  // ---- Navigation ----
  function switchTab(tabName) {
    if (!TAB_TITLES[tabName]) tabName = 'overview';
    state.activeTab = tabName;

    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });

    Object.keys(TAB_TITLES).forEach((key) => {
      const sec = document.getElementById(`tab-${key}`);
      if (sec) sec.classList.toggle('hidden', key !== tabName);
    });

    document.getElementById('topbarBreadcrumb').textContent = TAB_TITLES[tabName];
    closeMobileSidebar();

    if (tabName === 'overview') loadOverview();
    else if (tabName === 'users') loadUsers();
    else if (tabName === 'groups') loadGroups();
    else if (tabName === 'sources') loadSources();
    else if (tabName === 'settings') loadSettings();
    else if (tabName === 'logs') loadLogs();
  }

  function closeMobileSidebar() {
    document.getElementById('adminSidebar')?.classList.remove('open');
    document.getElementById('sidebarScrim')?.classList.remove('open');
  }

  // ---- Tab 1: Overview ----
  async function loadOverview() {
    try {
      const data = await apiRequest('/api/admin/overview');
      const m = data.metrics || {};
      const r = data.retention || {};
      const s = data.storage || {};

      document.getElementById('kpiTotalUsers').textContent = m.totalUsers ?? 0;
      document.getElementById('kpiActiveUsersSub').textContent = `启用账号 ${m.activeUsers ?? 0} · 权限组 ${m.totalGroups ?? 0}`;
      document.getElementById('kpiEnabledSources').textContent = m.enabledSources ?? 0;
      document.getElementById('kpiTotalSourcesSub').textContent = `总计 ${m.totalSources ?? 0} 个数据源`;
      document.getElementById('kpiWatchHistory').textContent = m.watchHistoryInWindow ?? 0;
      document.getElementById('kpiWatchRetentionSub').textContent = `当前策略保留 ${r.watchHistoryRetentionDays ?? 30} 天`;
      document.getElementById('kpiSearchLogs').textContent = m.searchLogsInWindow ?? 0;
      document.getElementById('kpiSearchRetentionSub').textContent = `当前策略保留 ${r.searchLogRetentionDays ?? 7} 天`;

      document.getElementById('overviewStorageEngine').textContent = s.engine || 'Cloudflare D1 (SQLite)';
      document.getElementById('overviewStorageDesc').textContent = s.description || '';
      document.getElementById('overviewKvStatus').textContent =
        s.kvCacheLabel || (s.kvCacheEnabled ? '已启用 Workers KV 缓存加速' : '未绑定（直连 SQLite/D1）');
      document.getElementById('overviewRetentionText').textContent = `观看历史 ${r.watchHistoryRetentionDays ?? 30} 天 · 搜索 ${r.searchLogRetentionDays ?? 7} 天`;

      const watchBody = document.getElementById('overviewRecentWatchBody');
      if (!data.recentWatchHistory || data.recentWatchHistory.length === 0) {
        watchBody.innerHTML = '<tr><td colspan="4" class="text-center text-slate-500 py-8">暂无观看历史记录，用户开始播放影片后将自动记录</td></tr>';
      } else {
        watchBody.innerHTML = data.recentWatchHistory
          .map(
            (row) => `
            <tr>
              <td class="font-medium">${escapeHtml(row.username)}</td>
              <td class="max-w-[220px]">
                <div class="text-slate-100 truncate" title="${escapeHtml(row.title)}">${escapeHtml(row.title)}</div>
                <div class="text-xs text-dim mt-0.5">${escapeHtml(formatEpisodeLabel(row))}${row.sourceName ? ` · ${escapeHtml(row.sourceName)}` : ''}</div>
              </td>
              <td>${renderProgressCell(row)}</td>
              <td class="num-col text-dim whitespace-nowrap">${escapeHtml(formatTime(row.updatedAt))}</td>
            </tr>`
          )
          .join('');
      }

      const kwBody = document.getElementById('overviewTopKeywordsBody');
      if (!data.topKeywords || data.topKeywords.length === 0) {
        kwBody.innerHTML = '<tr><td colspan="3" class="text-center text-slate-500 py-8">近 7 天暂无搜索记录</td></tr>';
      } else {
        kwBody.innerHTML = data.topKeywords
          .map(
            (row) => `
            <tr>
              <td class="font-medium">${escapeHtml(row.keyword)}</td>
              <td class="num-col">${row.hits}</td>
              <td class="num-col text-dim">${escapeHtml(formatTime(row.lastAt))}</td>
            </tr>`
          )
          .join('');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ---- Tab 2: Users ----
  async function loadUsers() {
    const search = document.getElementById('userSearchInput').value.trim();
    const role = document.getElementById('userRoleFilter').value;
    const groupId = document.getElementById('userGroupFilter').value;
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (role) params.set('role', role);
    if (groupId) params.set('groupId', groupId);

    try {
      const data = await apiRequest(`/api/admin/users?${params.toString()}`);
      state.users = data.items || [];
      renderUsersTable();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function summarizeUserOverrides(user) {
    const parts = [];
    const overrides = user.featureOverrides || {};
    const overrideCount = Object.keys(overrides).filter((k) => typeof overrides[k] === 'boolean').length;
    if (overrideCount > 0) parts.push(`${overrideCount} 项开关覆盖`);

    if (user.delegatedSwitches && typeof user.delegatedSwitches === 'object') {
      const customDel = Array.isArray(user.delegatedSwitches)
        ? user.delegatedSwitches.length
        : Object.values(user.delegatedSwitches).filter((v) => typeof v === 'boolean').length;
      if (customDel > 0) parts.push(`${customDel} 项定向自控权`);
    }

    if (Array.isArray(user.customAllowedSourceTags) && !user.customAllowedSourceTags.includes('*')) {
      const tagSummary =
        user.customAllowedSourceTags.length > 0
          ? user.customAllowedSourceTags.slice(0, 3).join('、') +
            (user.customAllowedSourceTags.length > 3 ? ` 等 ${user.customAllowedSourceTags.length} 个` : '')
          : '空标签';
      parts.push(`按标签：${tagSummary}`);
    } else if (Array.isArray(user.customAllowedSourceIds)) {
      parts.push(user.customAllowedSourceIds.includes('*') ? '全部启用源' : `${user.customAllowedSourceIds.length} 个指定源`);
    }
    if (user.allowAdultSources !== null && user.allowAdultSources !== undefined) {
      parts.push(user.allowAdultSources ? '允许成人源' : '禁止成人源');
    }

    return parts.length > 0 ? parts.join(' · ') : '完全继承权限组';
  }

  function renderUsersTable() {
    const tbody = document.getElementById('usersTableBody');
    if (state.users.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center text-slate-500 py-8">未找到符合条件的用户，可点击右上角“新建用户”创建</td></tr>';
      return;
    }

    tbody.innerHTML = state.users
      .map((u) => {
        const isSelf = state.currentUser && u.id === state.currentUser.id;
        const statusText = u.status === 'active'
          ? '<span class="text-ok">正常启用</span>'
          : '<span class="text-danger">已禁用</span>';
        const roleText = u.role === 'admin' ? '管理员' : '普通用户';
        const overrideSummary = summarizeUserOverrides(u);

        return `
          <tr>
            <td>
              <div class="font-medium text-slate-100">${escapeHtml(u.displayName || u.username)}</div>
              <div class="text-xs text-dim tabular-nums">@${escapeHtml(u.username)}</div>
            </td>
            <td class="text-muted-soft">${roleText}</td>
            <td class="text-muted-soft">${escapeHtml(u.groupName || '默认组')}</td>
            <td class="text-xs ${overrideSummary === '完全继承权限组' ? 'text-dim' : 'text-warn'}">${escapeHtml(overrideSummary)}</td>
            <td>${statusText}</td>
            <td class="num-col text-dim">${escapeHtml(formatTime(u.lastLoginAt))}</td>
            <td class="text-right whitespace-nowrap">
              <button type="button" class="btn-text" data-edit-user="${escapeHtml(u.id)}">策略与编辑</button>
              ${!isSelf ? `<button type="button" class="btn-text" data-toggle-user-status="${escapeHtml(u.id)}">${u.status === 'active' ? '禁用' : '启用'}</button>` : ''}
              ${!isSelf ? `<button type="button" class="btn-danger-ghost" data-delete-user="${escapeHtml(u.id)}">删除</button>` : ''}
            </td>
          </tr>`;
      })
      .join('');
  }

  function renderSourceCheckboxes(containerId, selectedList) {
    const wrap = document.getElementById(containerId);
    const set = new Set(Array.isArray(selectedList) ? selectedList : []);
    const catalog = getCatalogSources();
    if (catalog.length === 0) {
      wrap.innerHTML = '<div class="col-span-full text-xs text-slate-500 py-2">暂无可选数据源，请先在「数据源管理」中导入或新增</div>';
      return;
    }
    wrap.innerHTML = catalog
      .map((src) => {
        const tags = Array.isArray(src.tags) && src.tags.length > 0 ? src.tags : [DEFAULT_SOURCE_TAG];
        return `
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer truncate" title="${escapeHtml(src.name)} [${escapeHtml(tags.join(', '))}]">
          <input type="checkbox" value="${escapeHtml(src.code)}" ${set.has(src.code) ? 'checked' : ''}>
          <span class="truncate ${src.isAdult ? 'text-rose-300' : ''}">${escapeHtml(src.name)}${src.isAdult ? ' (成人)' : ''}</span>
        </label>`;
      })
      .join('');
  }

  function openUserModal(user = null) {
    const isEdit = Boolean(user);
    document.getElementById('userModalTitle').textContent = isEdit ? `编辑用户与定向权限：${user.username}` : '新建用户';
    document.getElementById('userEditId').value = isEdit ? user.id : '';
    const usernameInput = document.getElementById('userFormUsername');
    usernameInput.value = isEdit ? user.username : '';
    usernameInput.disabled = isEdit;
    document.getElementById('userFormDisplayName').value = isEdit ? (user.displayName || '') : '';
    const pwdInput = document.getElementById('userFormPassword');
    pwdInput.value = '';
    pwdInput.required = !isEdit;
    document.getElementById('userPasswordHint').textContent = isEdit ? '(留空表示不修改密码)' : '(至少 6 位)';
    document.getElementById('userFormRole').value = isEdit ? user.role : 'user';
    document.getElementById('userFormStatus').value = isEdit ? user.status : 'active';

    const groupSelect = document.getElementById('userFormGroup');
    groupSelect.innerHTML = state.groups
      .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}${g.isDefault ? '（默认）' : ''}</option>`)
      .join('');
    if (isEdit && user.groupId) {
      groupSelect.value = user.groupId;
    } else {
      const def = state.groups.find((g) => g.isDefault) || state.groups[0];
      if (def) groupSelect.value = def.id;
    }

    // Per-user switch override rows
    const overrides = (isEdit && user.featureOverrides) || {};
    const delegatedRaw = isEdit ? user.delegatedSwitches : null;
    const delegatedMap = {};
    if (Array.isArray(delegatedRaw)) {
      Object.keys(state.switchMeta).forEach((k) => {
        delegatedMap[k] = delegatedRaw.includes(k);
      });
    } else if (delegatedRaw && typeof delegatedRaw === 'object') {
      Object.assign(delegatedMap, delegatedRaw);
    }

    const container = document.getElementById('userSwitchOverridesContainer');
    container.innerHTML = Object.entries(state.switchMeta)
      .map(([key, meta]) => {
        const valState = typeof overrides[key] === 'boolean' ? (overrides[key] ? 'on' : 'off') : 'inherit';
        const delState = typeof delegatedMap[key] === 'boolean' ? (delegatedMap[key] ? 'allow' : 'lock') : 'inherit';
        return `
          <div class="py-3 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
            <div class="md:col-span-5">
              <div class="text-sm font-medium text-slate-200">${escapeHtml(meta.label)}</div>
              <div class="text-xs text-dim">${escapeHtml(meta.description)}</div>
            </div>
            <div class="md:col-span-3">
              <select class="field-select text-xs" data-user-override-val="${escapeHtml(key)}" aria-label="${escapeHtml(meta.label)} 开关默认值">
                <option value="inherit" ${valState === 'inherit' ? 'selected' : ''}>状态：继承权限组</option>
                <option value="on" ${valState === 'on' ? 'selected' : ''}>状态：默认开启</option>
                <option value="off" ${valState === 'off' ? 'selected' : ''}>状态：默认关闭</option>
              </select>
            </div>
            <div class="md:col-span-4">
              <select class="field-select text-xs" data-user-override-del="${escapeHtml(key)}" aria-label="${escapeHtml(meta.label)} 自控权限">
                <option value="inherit" ${delState === 'inherit' ? 'selected' : ''}>自控权：继承权限组</option>
                <option value="allow" ${delState === 'allow' ? 'selected' : ''}>自控权：开放给该用户自控</option>
                <option value="lock" ${delState === 'lock' ? 'selected' : ''}>自控权：由管理员锁定</option>
              </select>
            </div>
          </div>`;
      })
      .join('');

    // Adult source override
    const adultSelect = document.getElementById('userFormAllowAdult');
    if (!isEdit || user.allowAdultSources === null || user.allowAdultSources === undefined) {
      adultSelect.value = 'inherit';
    } else {
      adultSelect.value = user.allowAdultSources ? 'allow' : 'deny';
    }

    // Source scope override (inherit / tags / all / custom)
    const sourceMode = document.getElementById('userFormSourceMode');
    const customWrap = document.getElementById('userCustomSourcesWrap');
    const customTagsWrap = document.getElementById('userCustomTagsWrap');
    const hasCustomTags =
      isEdit && Array.isArray(user.customAllowedSourceTags) && !user.customAllowedSourceTags.includes('*');
    const hasCustomIds = isEdit && Array.isArray(user.customAllowedSourceIds);
    const effectiveAllowAdult = resolveUserModalEffectiveAllowAdult();

    if (hasCustomTags) {
      sourceMode.value = 'tags';
      customTagsWrap.classList.remove('hidden');
      customWrap.classList.add('hidden');
      renderTagCheckboxes('userCustomTagsList', 'userTagMatchPreview', user.customAllowedSourceTags, effectiveAllowAdult);
      renderSourceCheckboxes('userCustomSourcesWrap', []);
    } else if (!hasCustomIds) {
      sourceMode.value = 'inherit';
      customTagsWrap.classList.add('hidden');
      customWrap.classList.add('hidden');
      renderTagCheckboxes('userCustomTagsList', 'userTagMatchPreview', [DEFAULT_SOURCE_TAG], effectiveAllowAdult);
      renderSourceCheckboxes('userCustomSourcesWrap', []);
    } else if (user.customAllowedSourceIds.includes('*')) {
      sourceMode.value = 'all';
      customTagsWrap.classList.add('hidden');
      customWrap.classList.add('hidden');
      renderTagCheckboxes('userCustomTagsList', 'userTagMatchPreview', [DEFAULT_SOURCE_TAG], effectiveAllowAdult);
      renderSourceCheckboxes('userCustomSourcesWrap', []);
    } else {
      sourceMode.value = 'custom';
      customTagsWrap.classList.add('hidden');
      customWrap.classList.remove('hidden');
      renderTagCheckboxes('userCustomTagsList', 'userTagMatchPreview', [DEFAULT_SOURCE_TAG], effectiveAllowAdult);
      renderSourceCheckboxes('userCustomSourcesWrap', user.customAllowedSourceIds);
    }

    document.getElementById('userFormError').classList.add('hidden');
    document.getElementById('userModal').classList.remove('hidden');
  }

  async function submitUserForm(e) {
    e.preventDefault();
    const errorEl = document.getElementById('userFormError');
    errorEl.classList.add('hidden');

    const editId = document.getElementById('userEditId').value;
    const username = document.getElementById('userFormUsername').value.trim();
    const displayName = document.getElementById('userFormDisplayName').value.trim();
    const password = document.getElementById('userFormPassword').value;
    const role = document.getElementById('userFormRole').value;
    const status = document.getElementById('userFormStatus').value;
    const groupId = document.getElementById('userFormGroup').value || null;

    if (!editId && (!username || password.length < 6)) {
      errorEl.textContent = '请填写用户名及至少 6 位的初始密码';
      errorEl.classList.remove('hidden');
      return;
    }

    const featureOverrides = {};
    document.querySelectorAll('[data-user-override-val]').forEach((sel) => {
      const k = sel.dataset.userOverrideVal;
      if (sel.value === 'on') featureOverrides[k] = true;
      else if (sel.value === 'off') featureOverrides[k] = false;
    });

    const delegatedObj = {};
    let hasCustomDelegation = false;
    document.querySelectorAll('[data-user-override-del]').forEach((sel) => {
      const k = sel.dataset.userOverrideDel;
      if (sel.value === 'allow') {
        delegatedObj[k] = true;
        hasCustomDelegation = true;
      } else if (sel.value === 'lock') {
        delegatedObj[k] = false;
        hasCustomDelegation = true;
      }
    });

    const adultVal = document.getElementById('userFormAllowAdult').value;
    const allowAdultSources = adultVal === 'inherit' ? null : adultVal === 'allow';

    const srcMode = document.getElementById('userFormSourceMode').value;
    let customAllowedSourceIds = null;
    let customAllowedSourceTags = null;
    if (srcMode === 'all') {
      customAllowedSourceIds = ['*'];
      customAllowedSourceTags = ['*'];
    } else if (srcMode === 'tags') {
      const selectedTags = Array.from(
        document.querySelectorAll('#userCustomTagsList input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
      if (selectedTags.length === 0) {
        errorEl.textContent = '按标签自动过滤时请至少勾选一个资源标签';
        errorEl.classList.remove('hidden');
        return;
      }
      customAllowedSourceIds = ['*'];
      customAllowedSourceTags = selectedTags;
    } else if (srcMode === 'custom') {
      customAllowedSourceIds = Array.from(
        document.querySelectorAll('#userCustomSourcesWrap input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
      customAllowedSourceTags = ['*'];
    }

    const payload = {
      username,
      displayName: displayName || username,
      role,
      status,
      groupId,
      featureOverrides,
      delegatedSwitches: hasCustomDelegation ? delegatedObj : null,
      allowAdultSources,
      customAllowedSourceIds,
      customAllowedSourceTags,
    };
    if (password) payload.password = password;

    try {
      if (editId) {
        await apiRequest(`/api/admin/users/${encodeURIComponent(editId)}`, { method: 'PUT', body: payload });
        showToast('用户配置已更新', 'success');
      } else {
        await apiRequest('/api/admin/users', { method: 'POST', body: payload });
        showToast(`已创建用户 ${username}`, 'success');
      }
      document.getElementById('userModal').classList.add('hidden');
      await loadUsers();
      await loadGroups();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  }

  // ---- Tab 3: Permission Groups ----
  async function loadGroups() {
    try {
      const data = await apiRequest('/api/admin/groups');
      state.groups = data.items || [];
      if (data.switchMeta) state.switchMeta = data.switchMeta;
      populateGroupFilterSelect();
      renderGroupsTable();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderGroupsTable() {
    const tbody = document.getElementById('groupsTableBody');
    if (state.groups.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-center text-slate-500 py-8">暂无权限组</td></tr>';
      return;
    }

    const totalSwitchCount = Object.keys(state.switchMeta || {}).length;
    tbody.innerHTML = state.groups
      .map((g) => {
        let srcText = '全部已启用数据源';
        if (Array.isArray(g.allowedSourceTags) && !g.allowedSourceTags.includes('*')) {
          srcText =
            g.allowedSourceTags.length > 0
              ? `按标签：${g.allowedSourceTags.join('、')}`
              : '按标签：未选择';
        } else if (!Array.isArray(g.allowedSourceIds) || !g.allowedSourceIds.includes('*')) {
          srcText = `指定 ${(g.allowedSourceIds || []).length} 个数据源`;
        }
        const adultText = g.allowAdultSources ? ' · 允许成人源' : ' · 仅常规源';
        const delegatedList = Array.isArray(g.delegatedSwitches) ? g.delegatedSwitches : [];
        const delegatedFull = delegatedList
          .map((k) => state.switchMeta[k]?.label || k)
          .join(' · ');
        const delegatedDisplay =
          totalSwitchCount > 0 && delegatedList.length >= totalSwitchCount
            ? `全部开放（${delegatedList.length} 项）`
            : delegatedFull || '全部由管理员锁定';

        return `
          <tr>
            <td class="cell-wrap max-w-sm">
              <div class="font-medium text-slate-100">${escapeHtml(g.name)}${g.isDefault ? ' <span class="text-xs text-sky-400 font-normal">· 默认组</span>' : ''}</div>
              <div class="text-xs text-dim mt-0.5">${escapeHtml(g.description || '无描述')}</div>
            </td>
            <td class="text-xs text-muted-soft">${escapeHtml(srcText)}${adultText}</td>
            <td class="cell-wrap max-w-xs text-xs ${delegatedList.length > 0 ? 'text-ok' : 'text-dim'}" title="${escapeHtml(delegatedFull || '全部由管理员锁定')}">${escapeHtml(delegatedDisplay)}</td>
            <td class="num-col">${g.userCount ?? 0}</td>
            <td class="text-right whitespace-nowrap">
              <button type="button" class="btn-text" data-edit-group="${escapeHtml(g.id)}">配置策略</button>
              ${!g.isDefault ? `<button type="button" class="btn-danger-ghost" data-delete-group="${escapeHtml(g.id)}">删除</button>` : ''}
            </td>
          </tr>`;
      })
      .join('');
  }

  function openGroupModal(group = null) {
    const isEdit = Boolean(group);
    document.getElementById('groupModalTitle').textContent = isEdit ? `编辑权限组：${group.name}` : '新建权限组';
    document.getElementById('groupEditId').value = isEdit ? group.id : '';
    document.getElementById('groupFormName').value = isEdit ? group.name : '';
    document.getElementById('groupFormDesc').value = isEdit ? (group.description || '') : '';
    document.getElementById('groupFormIsDefault').checked = isEdit ? Boolean(group.isDefault) : false;
    document.getElementById('groupFormAllowAdult').checked = isEdit ? Boolean(group.allowAdultSources) : false;

    const overrides = (isEdit && group.featureOverrides) || {};
    const delegatedSet = new Set((isEdit && group.delegatedSwitches) || []);

    const matrix = document.getElementById('groupSwitchesMatrix');
    matrix.innerHTML = Object.entries(state.switchMeta)
      .map(([key, meta]) => {
        const val = typeof overrides[key] === 'boolean' ? overrides[key] : Boolean(meta.defaultValue);
        const del = delegatedSet.has(key);
        return `
          <div class="py-3 flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-slate-200">${escapeHtml(meta.label)}</div>
              <div class="text-xs text-dim">${escapeHtml(meta.description)}</div>
            </div>
            <div class="flex items-center gap-5 shrink-0">
              <label class="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <span>默认状态</span>
                <span class="toggle-switch">
                  <input type="checkbox" data-group-switch-val="${escapeHtml(key)}" ${val ? 'checked' : ''}>
                  <span class="toggle-track"></span>
                  <span class="toggle-thumb"></span>
                </span>
              </label>
              <label class="inline-flex items-center gap-2 text-xs text-sky-300 cursor-pointer whitespace-nowrap">
                <input type="checkbox" data-group-switch-del="${escapeHtml(key)}" ${del ? 'checked' : ''}>
                开放给用户自控
              </label>
            </div>
          </div>`;
      })
      .join('');

    const hasTagMode =
      isEdit && Array.isArray(group.allowedSourceTags) && !group.allowedSourceTags.includes('*');
    const hasCustomIds =
      isEdit && Array.isArray(group.allowedSourceIds) && !group.allowedSourceIds.includes('*');
    const mode = hasTagMode ? 'tags' : hasCustomIds ? 'custom' : 'all';
    const allowAdult = isEdit ? Boolean(group.allowAdultSources) : false;

    document.querySelectorAll('input[name="groupSourceMode"]').forEach((r) => {
      r.checked = r.value === mode;
    });
    const customTagsWrap = document.getElementById('groupCustomTagsWrap');
    const customWrap = document.getElementById('groupCustomSourcesWrap');
    customTagsWrap.classList.toggle('hidden', mode !== 'tags');
    customWrap.classList.toggle('hidden', mode !== 'custom');
    renderTagCheckboxes(
      'groupCustomTagsList',
      'groupTagMatchPreview',
      hasTagMode ? group.allowedSourceTags : [DEFAULT_SOURCE_TAG],
      allowAdult
    );
    renderSourceCheckboxes('groupCustomSourcesWrap', hasCustomIds ? group.allowedSourceIds : []);

    document.getElementById('groupFormError').classList.add('hidden');
    document.getElementById('groupModal').classList.remove('hidden');
  }

  async function submitGroupForm(e) {
    e.preventDefault();
    const errorEl = document.getElementById('groupFormError');
    errorEl.classList.add('hidden');

    const editId = document.getElementById('groupEditId').value;
    const name = document.getElementById('groupFormName').value.trim();
    if (!name) {
      errorEl.textContent = '请输入权限组名称';
      errorEl.classList.remove('hidden');
      return;
    }

    const featureOverrides = {};
    document.querySelectorAll('[data-group-switch-val]').forEach((cb) => {
      featureOverrides[cb.dataset.groupSwitchVal] = cb.checked;
    });

    const delegatedSwitches = Array.from(document.querySelectorAll('[data-group-switch-del]:checked')).map(
      (cb) => cb.dataset.groupSwitchDel
    );

    const mode = document.querySelector('input[name="groupSourceMode"]:checked')?.value || 'all';
    let allowedSourceIds = ['*'];
    let allowedSourceTags = ['*'];
    if (mode === 'tags') {
      const selectedTags = Array.from(
        document.querySelectorAll('#groupCustomTagsList input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
      if (selectedTags.length === 0) {
        errorEl.textContent = '按标签自动过滤时请至少勾选一个资源标签';
        errorEl.classList.remove('hidden');
        return;
      }
      allowedSourceIds = ['*'];
      allowedSourceTags = selectedTags;
    } else if (mode === 'custom') {
      allowedSourceIds = Array.from(
        document.querySelectorAll('#groupCustomSourcesWrap input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
      allowedSourceTags = ['*'];
    }

    const payload = {
      name,
      description: document.getElementById('groupFormDesc').value.trim(),
      isDefault: document.getElementById('groupFormIsDefault').checked,
      allowAdultSources: document.getElementById('groupFormAllowAdult').checked,
      featureOverrides,
      delegatedSwitches,
      allowedSourceIds,
      allowedSourceTags,
    };

    try {
      if (editId) {
        await apiRequest(`/api/admin/groups/${encodeURIComponent(editId)}`, { method: 'PUT', body: payload });
        showToast('权限组已更新', 'success');
      } else {
        await apiRequest('/api/admin/groups', { method: 'POST', body: payload });
        showToast(`已创建权限组 ${name}`, 'success');
      }
      document.getElementById('groupModal').classList.add('hidden');
      await loadGroups();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  }

  // ---- Tab 4: Data Sources ----
  function overlayPendingSourceStates(items) {
    if (!Array.isArray(items)) return [];
    if (inFlightSourceStateMap.size === 0 && pendingSourceStateMap.size === 0) {
      return items;
    }
    return items.map((item) => {
      const hasPending = pendingSourceStateMap.has(item.id);
      const hasInFlight = inFlightSourceStateMap.has(item.id);
      if (!hasPending && !hasInFlight) return item;
      const desiredEnabled = hasPending
        ? pendingSourceStateMap.get(item.id)
        : inFlightSourceStateMap.get(item.id);
      const patched = { ...item, enabled: desiredEnabled };
      if (desiredEnabled) {
        patched.isAutoDisabled = false;
        patched.autoDisabledUntil = null;
        patched.consecutiveFailures = 0;
      }
      return patched;
    });
  }

  function applyHealthResultsToMemory(results) {
    if (!Array.isArray(results) || results.length === 0) return;
    const byId = new Map(results.map((r) => [r.id, r]));
    const applyPatch = (list) => {
      list.forEach((src) => {
        const r = byId.get(src.id);
        if (!r) return;
        src.lastCheckOk = Boolean(r.ok);
        src.lastLatencyMs = r.latencyMs ?? src.lastLatencyMs;
        src.lastStatusCode = r.statusCode ?? src.lastStatusCode;
        src.lastCheckedAt = r.checkedAt || Date.now();
        src.lastError = r.ok ? '' : (r.error || src.lastError || '');
        src.lastErrorDetail = r.ok ? null : (r.diagnostics || null);
        if (Number.isFinite(r.consecutiveFailures)) src.consecutiveFailures = r.consecutiveFailures;
        if (r.autoDisabledUntil !== undefined) src.autoDisabledUntil = r.autoDisabledUntil;
        src.isAutoDisabled = Boolean(!r.enabled && r.autoDisabledUntil && r.autoDisabledUntil > Date.now());
        if (!pendingSourceStateMap.has(src.id) && !inFlightSourceStateMap.has(src.id) && typeof r.enabled === 'boolean') {
          src.enabled = r.enabled;
        }
      });
    };
    applyPatch(state.sources);
    applyPatch(state.allSources);
  }

  async function loadSources() {
    const reqSeq = ++sourceLoadSeq;
    const search = document.getElementById('sourceSearchInput').value.trim();
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (state.sourceFilter && state.sourceFilter !== 'all') params.set('filter', state.sourceFilter);
    if (state.sourceTagFilter) params.set('tag', state.sourceTagFilter);

    try {
      const data = await apiRequest(`/api/admin/sources?${params.toString()}`);
      if (reqSeq !== sourceLoadSeq) return;
      const mergedItems = overlayPendingSourceStates(data.items || []);
      state.sources = mergedItems;
      if (Array.isArray(data.availableTags)) {
        state.availableTags = data.availableTags;
      }
      if (!search && state.sourceFilter === 'all' && !state.sourceTagFilter) {
        state.allSources = mergedItems.map((s) => ({ ...s }));
      }
      state.healthStatus = data.healthStatus || null;
      populateSourceTagFilter();
      renderSourceHealthBanner();
      renderSourcesTable();
    } catch (err) {
      if (reqSeq === sourceLoadSeq) {
        showToast(err.message, 'error');
      }
    }
  }

  function renderSourceHealthBanner() {
    const policyEl = document.getElementById('sourceHealthPolicyText');
    const lastRunEl = document.getElementById('sourceHealthLastRunText');
    if (!policyEl || !lastRunEl) return;

    const hs = state.healthStatus;
    if (!hs || !hs.policy) return;

    const p = hs.policy;
    const daysText = p.disableHours % 24 === 0 ? `${p.disableHours / 24} 天（${p.disableHours} 小时）` : `${p.disableHours} 小时`;
    policyEl.innerHTML = p.enabled
      ? `<span class="text-ok font-medium">后台自动检查已开启</span> · 每 ${p.intervalMinutes} 分钟巡检 · 连续失败 ≥ ${p.failureThreshold} 次自动禁用 ${daysText}${hs.autoDisabledCount > 0 ? ` · <span class="text-danger font-medium">当前自动禁用 ${hs.autoDisabledCount} 个</span>` : ''}`
      : `<span class="text-warn font-medium">后台自动检查已关闭</span> · 可在“全局设置与存储”中重新开启，或手动点击全量巡检`;

    if (hs.lastRunAt && hs.lastSummary) {
      const sum = hs.lastSummary;
      lastRunEl.textContent = `上次巡检 ${formatTime(hs.lastRunAt)} · 正常 ${sum.passed ?? 0} / 失败 ${sum.failed ?? 0}${sum.autoDisabled ? ` / 新自动禁用 ${sum.autoDisabled}` : ''}`;
    } else if (hs.lastRunAt) {
      lastRunEl.textContent = `上次巡检 ${formatTime(hs.lastRunAt)}`;
    } else {
      lastRunEl.textContent = '等待首次后台巡检';
    }
  }

  function setSourcesAsyncStatus(text, tone = 'syncing') {
    const el = document.getElementById('sourcesAsyncSyncBadge');
    if (!el) return;
    if (sourceStatusHideTimer) {
      clearTimeout(sourceStatusHideTimer);
      sourceStatusHideTimer = null;
    }
    if (!text) {
      el.classList.add('hidden');
      return;
    }
    const toneClass =
      tone === 'saved' ? 'text-emerald-400' : tone === 'error' ? 'text-rose-400' : 'text-sky-400';
    el.className = `text-xs font-medium ${toneClass}`;
    el.textContent = text;
    if (tone === 'saved') {
      sourceStatusHideTimer = setTimeout(() => el.classList.add('hidden'), 2400);
    }
  }

  function setSettingsAsyncStatus(text, tone = 'syncing') {
    const el = document.getElementById('settingsSyncStatusBadge');
    if (!el) return;
    if (settingsStatusHideTimer) {
      clearTimeout(settingsStatusHideTimer);
      settingsStatusHideTimer = null;
    }
    if (!text) {
      el.classList.add('hidden');
      return;
    }
    const toneClass =
      tone === 'saved' ? 'text-emerald-400' : tone === 'error' ? 'text-rose-400' : 'text-sky-400';
    el.className = `text-xs font-medium whitespace-nowrap ${toneClass}`;
    el.textContent = text;
    if (tone === 'saved') {
      settingsStatusHideTimer = setTimeout(() => el.classList.add('hidden'), 2400);
    }
  }

  function updateSourceSelectionBar() {
    const visibleIds = new Set(state.sources.map((s) => s.id));
    for (const id of Array.from(state.selectedSourceIds)) {
      if (!visibleIds.has(id)) state.selectedSourceIds.delete(id);
    }
    const count = state.selectedSourceIds.size;
    const bar = document.getElementById('sourceBatchSelectionBar');
    const countEl = document.getElementById('selectedSourcesCount');
    const selectAllCb = document.getElementById('selectAllSourcesCheckbox');

    if (bar) bar.classList.toggle('hidden', count === 0);
    if (countEl) countEl.textContent = String(count);
    if (selectAllCb) {
      selectAllCb.checked = state.sources.length > 0 && count === state.sources.length;
      selectAllCb.indeterminate = count > 0 && count < state.sources.length;
    }
  }

  function formatLatencyText(latencyMs, checkOk) {
    if (latencyMs === null || latencyMs === undefined || !Number.isFinite(Number(latencyMs))) {
      return '';
    }
    const ms = Number(latencyMs);
    let cls = 'text-emerald-400';
    if (checkOk === false || ms > 1200) cls = 'text-rose-400';
    else if (ms >= 400) cls = 'text-amber-400';
    return `<span class="font-mono tabular-nums font-semibold ${cls}">${ms} ms</span>`;
  }

  function openSourceErrorDetailModal(src, overrideResult = null) {
    if (!src && !overrideResult) return;
    state.detailModalSourceId = src?.id || overrideResult?.id || null;
    const diag = overrideResult?.diagnostics || src?.lastErrorDetail || null;
    const titleEl = document.getElementById('sourceErrorDetailTitle');
    const bodyEl = document.getElementById('sourceErrorDetailBody');
    if (titleEl) {
      titleEl.textContent = `探测诊断详情：${src?.name || overrideResult?.name || ''}`;
    }

    const statusCode = overrideResult?.statusCode ?? diag?.statusCode ?? src?.lastStatusCode ?? 0;
    const latencyMs = overrideResult?.latencyMs ?? diag?.latencyMs ?? src?.lastLatencyMs ?? null;
    const probeUrl = overrideResult?.probeUrl || diag?.probeUrl || (src?.apiUrl ? `${src.apiUrl}?ac=list&pg=1` : '—');
    const errorSummary = overrideResult?.error || src?.lastError || '探测失败';
    const checkedAt = overrideResult?.checkedAt || diag?.checkedAt || src?.lastCheckedAt || null;

    if (bodyEl) {
      bodyEl.innerHTML = `
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div class="bg-slate-950/70 border border-slate-800 rounded-md p-2.5">
            <div class="text-[11px] text-slate-400">HTTP 状态码</div>
            <div class="mt-1 font-mono tabular-nums text-sm font-semibold ${statusCode >= 200 && statusCode < 300 ? 'text-emerald-400' : 'text-rose-400'}">${statusCode || '无响应'}</div>
          </div>
          <div class="bg-slate-950/70 border border-slate-800 rounded-md p-2.5">
            <div class="text-[11px] text-slate-400">响应延迟</div>
            <div class="mt-1 font-mono tabular-nums text-sm font-semibold text-slate-100">${latencyMs !== null ? `${latencyMs} ms` : '—'}</div>
          </div>
          <div class="bg-slate-950/70 border border-slate-800 rounded-md p-2.5">
            <div class="text-[11px] text-slate-400">服务端标识</div>
            <div class="mt-1 font-mono text-xs text-slate-200 truncate" title="${escapeHtml(diag?.server || '—')}">${escapeHtml(diag?.server || '—')}</div>
          </div>
          <div class="bg-slate-950/70 border border-slate-800 rounded-md p-2.5">
            <div class="text-[11px] text-slate-400">检测时间</div>
            <div class="mt-1 font-mono tabular-nums text-xs text-slate-200">${escapeHtml(formatTime(checkedAt))}</div>
          </div>
        </div>

        <div class="bg-rose-950/30 border border-rose-500/30 rounded-md p-3 space-y-1">
          <div class="text-rose-300 font-semibold">错误摘要：${escapeHtml(errorSummary)}</div>
          ${diag?.hint ? `<div class="text-slate-200 leading-relaxed">${escapeHtml(diag.hint)}</div>` : ''}
        </div>

        <div class="space-y-1.5">
          <div class="text-slate-400 font-medium">实际探测 URL</div>
          <div class="font-mono text-[11px] bg-slate-950/80 border border-slate-800 rounded p-2 break-all text-sky-300">${escapeHtml(probeUrl)}</div>
        </div>

        ${diag?.cfMitigated || diag?.cfRay || diag?.contentType ? `
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
            <div class="bg-slate-950/60 border border-slate-800 rounded p-2">
              <span class="text-slate-400">CF-Mitigated：</span>
              <span class="font-mono text-amber-300">${escapeHtml(diag.cfMitigated || '—')}</span>
            </div>
            <div class="bg-slate-950/60 border border-slate-800 rounded p-2">
              <span class="text-slate-400">CF-Ray：</span>
              <span class="font-mono text-slate-200">${escapeHtml(diag.cfRay || '—')}</span>
            </div>
            <div class="bg-slate-950/60 border border-slate-800 rounded p-2 truncate" title="${escapeHtml(diag.contentType || '—')}">
              <span class="text-slate-400">Content-Type：</span>
              <span class="font-mono text-slate-200">${escapeHtml(diag.contentType || '—')}</span>
            </div>
          </div>` : ''}

        <div class="space-y-1.5">
          <div class="text-slate-400 font-medium">上游响应内容摘要</div>
          <pre class="font-mono text-[11px] bg-slate-950/80 border border-slate-800 rounded p-2.5 whitespace-pre-wrap break-all text-slate-300 max-h-40 overflow-y-auto">${escapeHtml(diag?.responseSnippet || '（上游未返回可读响应体或为网络层连接异常）')}</pre>
        </div>
      `;
    }

    document.getElementById('sourceErrorDetailModal')?.classList.remove('hidden');
  }

  function renderSourcesTable() {
    const tbody = document.getElementById('sourcesTableBody');
    if (state.sources.length === 0) {
      const hasQuery =
        Boolean(document.getElementById('sourceSearchInput')?.value.trim()) ||
        state.sourceFilter !== 'all' ||
        Boolean(state.sourceTagFilter);
      tbody.innerHTML = hasQuery
        ? '<tr><td colspan="8" class="text-center text-slate-500 py-8">未找到匹配的数据源</td></tr>'
        : '<tr><td colspan="8" class="text-center text-slate-400 py-8">暂未配置数据源，请点击右上角「数据源管理」批量导入 <code class="text-sky-300">sources.example.json</code> 或添加数据源</td></tr>';
      updateSourceSelectionBar();
      return;
    }

    const threshold = state.healthStatus?.policy?.failureThreshold || 3;

    tbody.innerHTML = state.sources
      .map((src) => {
        const latencyBadge = formatLatencyText(src.lastLatencyMs, src.lastCheckOk);
        const statusTag = src.lastStatusCode ? `<span class="font-mono tabular-nums text-[11px] text-slate-400">HTTP ${src.lastStatusCode}</span>` : '';
        const checkedAtText = src.lastCheckedAt ? `<span class="text-[11px] text-dim tabular-nums">${escapeHtml(formatTime(src.lastCheckedAt))}</span>` : '';
        const tags = Array.isArray(src.tags) && src.tags.length > 0 ? src.tags : [DEFAULT_SOURCE_TAG];
        const tagsHtml = tags
          .map(
            (t) =>
              `<button type="button" data-filter-tag="${escapeHtml(t)}" class="px-1.5 py-0.5 rounded-sm border border-slate-700/80 bg-slate-800/70 text-[11px] text-slate-300 hover:border-sky-500/60 hover:text-sky-200 transition-colors" title="点击按标签“${escapeHtml(t)}”筛选">${escapeHtml(t)}</button>`
          )
          .join('');

        let checkHtml = '<span class="text-dim">未检测</span>';
        if (src.isAutoDisabled) {
          const untilText = src.autoDisabledUntil ? formatTime(src.autoDisabledUntil) : '—';
          checkHtml = `
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-danger font-medium">自动禁用 (${src.consecutiveFailures}/${threshold})</span>
              ${latencyBadge}
              <button type="button" class="btn-text text-[11px] text-sky-400 underline" data-inspect-source-error="${escapeHtml(src.id)}">查看详情</button>
            </div>
            <div class="text-[11px] text-dim tabular-nums mt-0.5">${escapeHtml(src.lastError || '连续失败')} · 解禁 ${escapeHtml(untilText)}</div>`;
        } else if (src.lastCheckOk === true) {
          checkHtml = `
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-ok font-medium">正常</span>
              ${latencyBadge}
              ${statusTag}
            </div>
            ${checkedAtText ? `<div class="mt-0.5">${checkedAtText}</div>` : ''}`;
        } else if (src.lastCheckOk === false) {
          checkHtml = `
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-warn font-medium">失败 (${src.consecutiveFailures}/${threshold})</span>
              ${latencyBadge}
              <button type="button" class="btn-text text-[11px] text-sky-400 underline" data-inspect-source-error="${escapeHtml(src.id)}">查看详情</button>
            </div>
            <div class="text-[11px] text-dim max-w-[220px] truncate mt-0.5" title="${escapeHtml(src.lastError || '')}">${escapeHtml(src.lastError || '连通异常')}</div>`;
        }

        const isSelected = state.selectedSourceIds.has(src.id);
        return `
          <tr data-source-row="${escapeHtml(src.id)}">
            <td class="text-center">
              <input type="checkbox" data-select-source="${escapeHtml(src.id)}" ${isSelected ? 'checked' : ''} aria-label="选择 ${escapeHtml(src.name)}">
            </td>
            <td>
              <div class="source-name-cell font-medium text-slate-100" title="${escapeHtml(src.name)}">${escapeHtml(src.name)}</div>
              <div class="source-name-cell text-xs text-dim tabular-nums" title="${escapeHtml(src.code)}">${escapeHtml(src.code)}${src.isBuiltin ? ' · 内置' : ' · 自定义'}</div>
            </td>
            <td class="max-w-[180px]">
              <div class="text-xs ${src.isAdult ? 'text-danger' : 'text-muted-soft'} whitespace-nowrap">${src.isAdult ? '成人源' : '普通源'}</div>
              <div class="mt-1 flex flex-wrap gap-1">${tagsHtml}</div>
            </td>
            <td class="text-xs text-muted-soft font-mono">
              <div class="source-url-cell" title="${escapeHtml(src.apiUrl)}">${escapeHtml(src.apiUrl)}</div>
            </td>
            <td class="num-col text-muted-soft tabular-nums">${src.sortOrder}</td>
            <td class="text-xs">${checkHtml}</td>
            <td>
              <label class="toggle-switch" aria-label="切换 ${escapeHtml(src.name)} 启用状态">
                <input type="checkbox" data-toggle-source="${escapeHtml(src.id)}" ${src.enabled ? 'checked' : ''}>
                <span class="toggle-track"></span>
                <span class="toggle-thumb"></span>
              </label>
            </td>
            <td class="text-right whitespace-nowrap source-actions-col">
              ${src.isAutoDisabled ? `<button type="button" class="btn-text text-ok" data-restore-source="${escapeHtml(src.id)}">解除禁用</button>` : ''}
              <button type="button" class="btn-text" data-test-source="${escapeHtml(src.id)}">测试</button>
              <button type="button" class="btn-text" data-edit-source="${escapeHtml(src.id)}">编辑</button>
              <button type="button" class="btn-danger-ghost" data-delete-source="${escapeHtml(src.id)}">删除</button>
            </td>
          </tr>`;
      })
      .join('');

    updateSourceSelectionBar();
  }

  function applyLocalSourceToggleInMemory(sourceId, enabled) {
    [state.sources, state.allSources].forEach((list) => {
      const src = list.find((s) => s.id === sourceId);
      if (!src) return;
      src.enabled = enabled;
      if (enabled) {
        src.isAutoDisabled = false;
        src.autoDisabledUntil = null;
        src.consecutiveFailures = 0;
      }
    });
  }

  function queueSourceStateToggle(sourceId, enabled) {
    // Immediate optimistic update in memory (never re-renders table so rapid clicks never bounce)
    applyLocalSourceToggleInMemory(sourceId, enabled);
    pendingSourceStateMap.set(sourceId, enabled);
    const totalPending = pendingSourceStateMap.size + inFlightSourceStateMap.size;
    setSourcesAsyncStatus(`待同步 ${totalPending} 项状态变更...`, 'syncing');

    if (pendingSourceStateTimer) clearTimeout(pendingSourceStateTimer);
    pendingSourceStateTimer = setTimeout(() => {
      pendingSourceStateTimer = null;
      flushPendingSourceStateChanges();
    }, ASYNC_SYNC_DEBOUNCE_MS);
  }

  async function flushPendingSourceStateChanges({ keepalive = false } = {}) {
    if (pendingSourceStateMap.size === 0) return;
    // Serialize flushes so out-of-order responses can NEVER bounce switches back
    if (sourceStateFlushInFlight && !keepalive) return;

    const changes = Array.from(pendingSourceStateMap.entries()).map(([id, enabled]) => ({ id, enabled }));
    pendingSourceStateMap.clear();

    if (!keepalive) {
      sourceStateFlushInFlight = true;
      inFlightSourceStateMap.clear();
      changes.forEach(({ id, enabled }) => inFlightSourceStateMap.set(id, enabled));
    }

    setSourcesAsyncStatus(`正在异步同步 ${changes.length} 项更改...`, 'syncing');

    try {
      const res = await apiRequest('/api/admin/sources/batch', {
        method: 'POST',
        body: { action: 'patch_states', changes },
        keepalive,
      });

      if (!keepalive && Array.isArray(res.items)) {
        // Merge server truth while strictly preserving any newer user clicks made during the request
        const mergedAll = overlayPendingSourceStates(res.items);
        state.allSources = mergedAll;
        const byId = new Map(mergedAll.map((item) => [item.id, item]));
        state.sources = state.sources.map((existing) => {
          const latest = byId.get(existing.id);
          if (!latest) return existing;
          // Preserve checkbox state if user clicked again while request was in flight
          if (pendingSourceStateMap.has(existing.id)) {
            return { ...latest, enabled: pendingSourceStateMap.get(existing.id) };
          }
          return latest;
        });
      }

      if (!keepalive && pendingSourceStateMap.size === 0) {
        setSourcesAsyncStatus(`已异步同步 ${changes.length} 项更改`, 'saved');
      }
    } catch (err) {
      setSourcesAsyncStatus('同步失败，正在校准', 'error');
      if (!keepalive) {
        showToast(err.message || '同步数据源状态失败', 'error');
        inFlightSourceStateMap.clear();
        sourceStateFlushInFlight = false;
        loadSources();
        return;
      }
    } finally {
      if (!keepalive) {
        inFlightSourceStateMap.clear();
        sourceStateFlushInFlight = false;
        // If user toggled more switches while this request was in flight, drain them next!
        if (pendingSourceStateMap.size > 0 && !pendingSourceStateTimer) {
          flushPendingSourceStateChanges();
        }
      }
    }
  }

  function openSourceModal(src = null) {
    const isEdit = Boolean(src);
    document.getElementById('sourceModalTitle').textContent = isEdit ? `编辑数据源：${src.name}` : '添加数据源';
    document.getElementById('sourceEditId').value = isEdit ? src.id : '';
    document.getElementById('sourceFormName').value = isEdit ? src.name : '';
    const codeInput = document.getElementById('sourceFormCode');
    codeInput.value = isEdit ? src.code : '';
    codeInput.disabled = isEdit;
    document.getElementById('sourceFormApiUrl').value = isEdit ? src.apiUrl : '';
    document.getElementById('sourceFormDetailUrl').value = isEdit ? (src.detailUrl || '') : '';
    const tagsInput = document.getElementById('sourceFormTags');
    if (tagsInput) {
      const currentTags =
        isEdit && Array.isArray(src.tags) && src.tags.length > 0 ? src.tags : [DEFAULT_SOURCE_TAG];
      tagsInput.value = currentTags.join(', ');
    }
    renderTagSuggestions('sourceFormTagSuggestions', 'sourceFormTags');
    document.getElementById('sourceFormSortOrder').value = isEdit ? src.sortOrder : 100;
    document.getElementById('sourceFormEnabled').checked = isEdit ? Boolean(src.enabled) : true;
    document.getElementById('sourceFormIsAdult').checked = isEdit ? Boolean(src.isAdult) : false;
    document.getElementById('sourceFormError').classList.add('hidden');
    document.getElementById('sourceModal').classList.remove('hidden');
  }

  async function submitSourceForm(e) {
    e.preventDefault();
    const errorEl = document.getElementById('sourceFormError');
    errorEl.classList.add('hidden');

    const editId = document.getElementById('sourceEditId').value;
    const payload = {
      name: document.getElementById('sourceFormName').value.trim(),
      code: document.getElementById('sourceFormCode').value.trim(),
      apiUrl: document.getElementById('sourceFormApiUrl').value.trim(),
      detailUrl: document.getElementById('sourceFormDetailUrl').value.trim(),
      tags: parseTagInput(document.getElementById('sourceFormTags')?.value, true),
      sortOrder: Number.parseInt(document.getElementById('sourceFormSortOrder').value, 10) || 100,
      enabled: document.getElementById('sourceFormEnabled').checked,
      isAdult: document.getElementById('sourceFormIsAdult').checked,
    };

    if (editId) {
      // Optimistic async update for editing an existing source
      const updateLocal = (list) => {
        const target = list.find((s) => s.id === editId);
        if (!target) return;
        target.name = payload.name;
        target.apiUrl = payload.apiUrl;
        target.detailUrl = payload.detailUrl;
        target.tags = payload.tags;
        target.sortOrder = payload.sortOrder;
        target.enabled = payload.enabled;
        target.isAdult = payload.isAdult;
      };
      updateLocal(state.sources);
      updateLocal(state.allSources);
      pendingSourceStateMap.delete(editId);
      document.getElementById('sourceModal').classList.add('hidden');
      renderSourcesTable();
      setSourcesAsyncStatus(`正在异步保存 ${payload.name}...`, 'syncing');

      apiRequest(`/api/admin/sources/${encodeURIComponent(editId)}`, { method: 'PUT', body: payload })
        .then((res) => {
          if (res?.item) {
            const syncItem = (list) => {
              const idx = list.findIndex((s) => s.id === editId);
              if (idx >= 0) {
                list[idx] = overlayPendingSourceStates([res.item])[0];
              }
            };
            syncItem(state.sources);
            syncItem(state.allSources);
          }
          setSourcesAsyncStatus(`已同步：${payload.name}`, 'saved');
          refreshAllSourcesCatalog();
        })
        .catch((err) => {
          setSourcesAsyncStatus('保存失败，正在校准', 'error');
          showToast(err.message || '更新数据源失败', 'error');
          loadSources();
        });
      return;
    }

    try {
      await apiRequest('/api/admin/sources', { method: 'POST', body: payload });
      showToast(`已添加数据源 ${payload.name}`, 'success');
      document.getElementById('sourceModal').classList.add('hidden');
      await loadSources();
      if (state.sourceFilter !== 'all' || state.sourceTagFilter || document.getElementById('sourceSearchInput')?.value.trim()) {
        refreshAllSourcesCatalog();
      }
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  }

  // ---- Tab 5: Global Settings & Storage ----
  async function loadSettings() {
    try {
      const data = await apiRequest('/api/admin/settings');
      state.globalSettings = data.settings || {};
      if (data.switchMeta) state.switchMeta = data.switchMeta;
      renderSettingsForm();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderSettingsForm() {
    const s = state.globalSettings || {};
    document.getElementById('settingSiteName').value = s.siteName || 'LibreTV';
    document.getElementById('settingSiteDescription').value = s.siteDescription || '自由观影，畅享精彩';
    document.getElementById('settingWatchRetentionDays').value = s.watchHistoryRetentionDays ?? 30;
    document.getElementById('settingSearchRetentionDays').value = s.searchLogRetentionDays ?? 7;

    const hcEnabled = document.getElementById('settingAutoHealthCheckEnabled');
    if (hcEnabled) hcEnabled.checked = s.autoHealthCheckEnabled !== false;
    const hcInterval = document.getElementById('settingHealthCheckIntervalMinutes');
    if (hcInterval) hcInterval.value = s.healthCheckIntervalMinutes ?? 5;
    const hcThreshold = document.getElementById('settingHealthCheckFailureThreshold');
    if (hcThreshold) hcThreshold.value = s.healthCheckFailureThreshold ?? 3;
    const hcDisableHours = document.getElementById('settingHealthCheckDisableHours');
    if (hcDisableHours) hcDisableHours.value = s.healthCheckDisableHours ?? 24;

    const defaultDelSet = new Set(Array.isArray(s.defaultDelegatedSwitches) ? s.defaultDelegatedSwitches : []);
    const container = document.getElementById('globalSwitchesList');
    container.innerHTML = Object.entries(state.switchMeta)
      .map(([key, meta]) => {
        const checked = s[key] !== undefined ? Boolean(s[key]) : Boolean(meta.defaultValue);
        const delegated = defaultDelSet.has(key);
        return `
          <div class="py-3.5 flex flex-wrap items-center justify-between gap-4">
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-slate-100">${escapeHtml(meta.label)}</div>
              <div class="text-xs text-dim mt-0.5">${escapeHtml(meta.description)}</div>
            </div>
            <div class="flex items-center gap-6 shrink-0">
              <label class="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <span>全局默认</span>
                <span class="toggle-switch">
                  <input type="checkbox" data-global-switch="${escapeHtml(key)}" ${checked ? 'checked' : ''}>
                  <span class="toggle-track"></span>
                  <span class="toggle-thumb"></span>
                </span>
              </label>
              <label class="inline-flex items-center gap-2 text-xs text-sky-300 cursor-pointer whitespace-nowrap">
                <input type="checkbox" data-global-delegated="${escapeHtml(key)}" ${delegated ? 'checked' : ''}>
                无组时允许用户自控
              </label>
            </div>
          </div>`;
      })
      .join('');
  }

  function collectGlobalSettingsPatch() {
    const patch = {
      siteName: document.getElementById('settingSiteName').value.trim() || 'LibreTV',
      siteDescription: document.getElementById('settingSiteDescription').value.trim(),
      watchHistoryRetentionDays: Number.parseInt(document.getElementById('settingWatchRetentionDays').value, 10) || 30,
      searchLogRetentionDays: Number.parseInt(document.getElementById('settingSearchRetentionDays').value, 10) || 7,
      autoHealthCheckEnabled: document.getElementById('settingAutoHealthCheckEnabled')?.checked !== false,
      healthCheckIntervalMinutes:
        Number.parseInt(document.getElementById('settingHealthCheckIntervalMinutes')?.value, 10) || 5,
      healthCheckFailureThreshold:
        Number.parseInt(document.getElementById('settingHealthCheckFailureThreshold')?.value, 10) || 3,
      healthCheckDisableHours:
        Number.parseInt(document.getElementById('settingHealthCheckDisableHours')?.value, 10) || 24,
      defaultDelegatedSwitches: Array.from(document.querySelectorAll('[data-global-delegated]:checked')).map(
        (cb) => cb.dataset.globalDelegated
      ),
    };

    document.querySelectorAll('[data-global-switch]').forEach((cb) => {
      patch[cb.dataset.globalSwitch] = cb.checked;
    });
    return patch;
  }

  function queueGlobalSettingsSync() {
    setSettingsAsyncStatus('待同步...', 'syncing');
    if (pendingSettingsTimer) clearTimeout(pendingSettingsTimer);
    pendingSettingsTimer = setTimeout(() => {
      pendingSettingsTimer = null;
      flushGlobalSettingsSync({ silentToast: true });
    }, ASYNC_SYNC_DEBOUNCE_MS);
  }

  async function flushGlobalSettingsSync({ silentToast = true, keepalive = false } = {}) {
    const patch = collectGlobalSettingsPatch();
    state.globalSettings = { ...(state.globalSettings || {}), ...patch };
    setSettingsAsyncStatus('正在后台同步...', 'syncing');
    try {
      const data = await apiRequest('/api/admin/settings', { method: 'PUT', body: patch, keepalive });
      if (!keepalive && data?.settings) {
        state.globalSettings = data.settings;
      }
      setSettingsAsyncStatus('已自动同步', 'saved');
      if (!silentToast) {
        showToast('全局设置、巡检策略与保留配置已保存', 'success');
      }
    } catch (err) {
      setSettingsAsyncStatus('同步失败', 'error');
      if (!keepalive) {
        showToast(err.message, 'error');
      }
    }
  }

  async function saveGlobalSettings(e) {
    e.preventDefault();
    if (pendingSettingsTimer) {
      clearTimeout(pendingSettingsTimer);
      pendingSettingsTimer = null;
    }
    await flushGlobalSettingsSync({ silentToast: false });
  }

  // ---- Tab 6: Watch History & Search Logs ----
  async function loadLogs() {
    const isWatch = state.logTab === 'watch';
    document.getElementById('watchHistoryWrap').classList.toggle('hidden', !isWatch);
    document.getElementById('searchLogsWrap').classList.toggle('hidden', isWatch);
    document.getElementById('logTitleFilter').classList.toggle('hidden', !isWatch);
    document.getElementById('logKeywordFilter').classList.toggle('hidden', isWatch);

    const params = new URLSearchParams({
      limit: String(state.logLimit),
      offset: String(state.logOffset),
    });
    const username = document.getElementById('logUsernameFilter').value.trim();
    if (username) params.set('username', username);

    if (isWatch) {
      const title = document.getElementById('logTitleFilter').value.trim();
      if (title) params.set('title', title);
    } else {
      const keyword = document.getElementById('logKeywordFilter').value.trim();
      if (keyword) params.set('keyword', keyword);
    }

    try {
      const endpoint = isWatch ? '/api/admin/logs/watch-history' : '/api/admin/logs/search';
      const data = await apiRequest(`${endpoint}?${params.toString()}`);
      state.logTotal = data.total || 0;
      const items = data.items || [];

      document.getElementById('logRetentionBadge').textContent =
        `保留窗口 ${data.retentionDays} 天 · 共 ${state.logTotal} 条记录`;
      const currentPage = Math.floor(state.logOffset / state.logLimit) + 1;
      const totalPages = Math.max(1, Math.ceil(state.logTotal / state.logLimit));
      document.getElementById('logPageInfo').textContent = `第 ${currentPage} / ${totalPages} 页`;
      document.getElementById('logPrevBtn').disabled = state.logOffset <= 0;
      document.getElementById('logNextBtn').disabled = state.logOffset + state.logLimit >= state.logTotal;

      if (isWatch) {
        const tbody = document.getElementById('watchHistoryBody');
        if (items.length === 0) {
          tbody.innerHTML = '<tr><td colspan="7" class="text-center text-slate-500 py-8">当前保留窗口内暂无观看历史记录</td></tr>';
        } else {
          tbody.innerHTML = items
            .map(
              (r) => `
              <tr>
                <td class="tabular-nums text-dim whitespace-nowrap">${escapeHtml(formatTime(r.updatedAt))}</td>
                <td class="font-medium">${escapeHtml(r.username)}</td>
                <td class="max-w-[260px]">
                  <div class="font-medium text-slate-100 truncate" title="${escapeHtml(r.title)}">${escapeHtml(r.title)}</div>
                  <div class="text-xs text-dim mt-0.5">${escapeHtml(formatEpisodeLabel(r))}</div>
                </td>
                <td>${renderProgressCell(r)}</td>
                <td class="text-xs text-muted-soft whitespace-nowrap">${escapeHtml(r.sourceName || r.sourceCode || '—')}</td>
                <td class="text-xs text-dim tabular-nums">${escapeHtml(r.ipAddress || '—')}</td>
                <td class="text-right whitespace-nowrap">
                  <button type="button" class="btn-danger-ghost" data-delete-watch-history="${escapeHtml(r.id)}">删除</button>
                </td>
              </tr>`
            )
            .join('');
        }
      } else {
        const tbody = document.getElementById('searchLogsBody');
        if (items.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="text-center text-slate-500 py-8">当前保留窗口内暂无搜索记录</td></tr>';
        } else {
          tbody.innerHTML = items
            .map(
              (r) => `
              <tr>
                <td class="tabular-nums text-dim whitespace-nowrap">${escapeHtml(formatTime(r.createdAt))}</td>
                <td class="font-medium">${escapeHtml(r.username)}</td>
                <td class="font-medium text-sky-300">${escapeHtml(r.keyword)}</td>
                <td class="num-col">${r.resultCount}</td>
                <td class="num-col text-muted-soft">${Array.isArray(r.sourcesUsed) ? r.sourcesUsed.length : 0}</td>
                <td class="text-xs text-dim tabular-nums">${escapeHtml(r.ipAddress || '—')}</td>
              </tr>`
            )
            .join('');
        }
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  let pendingClearLogsScope = 'all';

  function updateLogsClearButtonLabel() {
    const btn = document.getElementById('logsPruneBtn');
    if (!btn) return;
    btn.textContent = state.logTab === 'watch' ? '清空全部观看历史' : '清空全部搜索记录';
  }

  function openClearLogsConfirm(scope = 'all') {
    pendingClearLogsScope = scope === 'watch' || scope === 'search' ? scope : 'all';
    const titleEl = document.getElementById('confirmClearLogsTitle');
    const descEl = document.getElementById('confirmClearLogsDesc');
    if (pendingClearLogsScope === 'watch') {
      if (titleEl) titleEl.textContent = '确认清空全部观看历史';
      if (descEl) descEl.textContent = '确定要清空所有用户的全部观看历史与播放进度吗？此操作不可恢复。';
    } else if (pendingClearLogsScope === 'search') {
      if (titleEl) titleEl.textContent = '确认清空全部搜索记录';
      if (descEl) descEl.textContent = '确定要清空所有用户的全部搜索记录吗？此操作不可恢复。';
    } else {
      if (titleEl) titleEl.textContent = '确认清空全部历史记录';
      if (descEl) descEl.textContent = '确定要清空全部观看历史与搜索记录吗？此操作将删除所有用户的历史数据且不可恢复。';
    }
    document.getElementById('confirmClearLogsModal')?.classList.remove('hidden');
  }

  async function executeClearLogs() {
    const submitBtn = document.getElementById('confirmClearLogsSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await apiRequest('/api/admin/logs/clear', {
        method: 'POST',
        body: { scope: pendingClearLogsScope },
      });
      document.getElementById('confirmClearLogsModal')?.classList.add('hidden');
      if (res.scope === 'watch') {
        showToast(`已清空全部观看历史（共删除 ${res.deletedWatchHistory} 条）`, 'success');
      } else if (res.scope === 'search') {
        showToast(`已清空全部搜索记录（共删除 ${res.deletedSearchLogs} 条）`, 'success');
      } else {
        showToast(
          `已清空全部历史记录：观看历史 ${res.deletedWatchHistory} 条，搜索记录 ${res.deletedSearchLogs} 条`,
          'success'
        );
      }
      if (state.activeTab === 'overview') loadOverview();
      else if (state.activeTab === 'logs') loadLogs();
      else loadOverview();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  // ---- Event Wiring ----
  function bindEvents() {
    // Setup form
    document.getElementById('setupForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('setupError');
      errEl.classList.add('hidden');
      const username = document.getElementById('setupUsername').value.trim();
      const displayName = document.getElementById('setupDisplayName').value.trim();
      const password = document.getElementById('setupPassword').value;
      const confirmPassword = document.getElementById('setupConfirmPassword').value;

      if (!username) {
        errEl.textContent = '请输入管理员用户名';
        errEl.classList.remove('hidden');
        return;
      }
      if (password.length < 6) {
        errEl.textContent = '密码长度至少需要 6 位';
        errEl.classList.remove('hidden');
        return;
      }
      if (password !== confirmPassword) {
        errEl.textContent = '两次输入的密码不一致';
        errEl.classList.remove('hidden');
        return;
      }

      try {
        await apiRequest('/api/auth/setup', {
          method: 'POST',
          body: { username, displayName: displayName || username, password },
          skipAuthRedirect: true,
        });
        showToast('管理员账号初始化成功', 'success');
        await bootstrapAuth({ forceNetwork: true });
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Login form
    document.getElementById('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('loginError');
      errEl.classList.add('hidden');
      const username = document.getElementById('loginUsername').value.trim();
      const password = document.getElementById('loginPassword').value;

      if (!username || !password) {
        errEl.textContent = '请输入用户名和密码';
        errEl.classList.remove('hidden');
        return;
      }

      try {
        await apiRequest('/api/auth/login', {
          method: 'POST',
          body: { username, password },
          skipAuthRedirect: true,
        });
        await bootstrapAuth({ forceNetwork: true });
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Logout & switch account
    async function doLogout() {
      clearAdminAuthCache();
      await apiRequest('/api/auth/logout', { method: 'POST', body: {}, skipAuthRedirect: true }).catch(() => {});
      state.currentUser = null;
      await bootstrapAuth({ forceNetwork: true });
    }
    document.getElementById('sidebarLogoutBtn').addEventListener('click', doLogout);
    document.getElementById('switchAccountBtn').addEventListener('click', doLogout);

    // Sidebar navigation
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.logSubtab) {
          state.logTab = btn.dataset.logSubtab;
          state.logOffset = 0;
          document.querySelectorAll('[data-log-tab]').forEach((b) => {
            b.classList.toggle('active', b.dataset.logTab === state.logTab);
          });
          updateLogsClearButtonLabel();
        }
        switchTab(btn.dataset.jumpTab);
      });
    });

    // Mobile drawer
    document.getElementById('mobileMenuBtn').addEventListener('click', () => {
      document.getElementById('adminSidebar').classList.toggle('open');
      document.getElementById('sidebarScrim').classList.toggle('open');
    });
    document.getElementById('sidebarScrim').addEventListener('click', closeMobileSidebar);

    // Modal close buttons
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById(btn.dataset.closeModal)?.classList.add('hidden');
      });
    });

    // Users controls
    document.getElementById('openCreateUserBtn').addEventListener('click', () => openUserModal(null));
    document.getElementById('refreshUsersBtn').addEventListener('click', loadUsers);
    document.getElementById('userSearchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadUsers();
    });
    document.getElementById('userFormSourceMode').addEventListener('change', (e) => {
      document.getElementById('userCustomTagsWrap').classList.toggle('hidden', e.target.value !== 'tags');
      document.getElementById('userCustomSourcesWrap').classList.toggle('hidden', e.target.value !== 'custom');
      if (e.target.value === 'tags') {
        updateTagMatchPreview('userCustomTagsList', 'userTagMatchPreview', resolveUserModalEffectiveAllowAdult());
      }
    });
    document.getElementById('userCustomTagsList')?.addEventListener('change', () => {
      updateTagMatchPreview('userCustomTagsList', 'userTagMatchPreview', resolveUserModalEffectiveAllowAdult());
    });
    document.getElementById('userFormAllowAdult')?.addEventListener('change', () => {
      if (document.getElementById('userFormSourceMode')?.value === 'tags') {
        updateTagMatchPreview('userCustomTagsList', 'userTagMatchPreview', resolveUserModalEffectiveAllowAdult());
      }
    });
    document.getElementById('userFormGroup')?.addEventListener('change', () => {
      if (document.getElementById('userFormSourceMode')?.value === 'tags') {
        updateTagMatchPreview('userCustomTagsList', 'userTagMatchPreview', resolveUserModalEffectiveAllowAdult());
      }
    });
    document.getElementById('userForm').addEventListener('submit', submitUserForm);

    document.getElementById('usersTableBody').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-user]');
      if (editBtn) {
        const user = state.users.find((u) => u.id === editBtn.dataset.editUser);
        if (user) openUserModal(user);
        return;
      }
      const toggleBtn = e.target.closest('[data-toggle-user-status]');
      if (toggleBtn) {
        const user = state.users.find((u) => u.id === toggleBtn.dataset.toggleUserStatus);
        if (!user) return;
        const nextStatus = user.status === 'active' ? 'disabled' : 'active';
        try {
          await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, {
            method: 'PUT',
            body: { status: nextStatus },
          });
          showToast(`已${nextStatus === 'active' ? '启用' : '禁用'}用户 ${user.username}`, 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
        return;
      }
      const delBtn = e.target.closest('[data-delete-user]');
      if (delBtn) {
        const user = state.users.find((u) => u.id === delBtn.dataset.deleteUser);
        if (!user) return;
        try {
          await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
          showToast(`已删除用户 ${user.username}`, 'success');
          loadUsers();
          loadGroups();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });

    // Groups controls
    document.getElementById('openCreateGroupBtn').addEventListener('click', () => openGroupModal(null));
    document.querySelectorAll('input[name="groupSourceMode"]').forEach((r) => {
      r.addEventListener('change', () => {
        const mode = document.querySelector('input[name="groupSourceMode"]:checked')?.value;
        document.getElementById('groupCustomTagsWrap').classList.toggle('hidden', mode !== 'tags');
        document.getElementById('groupCustomSourcesWrap').classList.toggle('hidden', mode !== 'custom');
        if (mode === 'tags') {
          updateTagMatchPreview(
            'groupCustomTagsList',
            'groupTagMatchPreview',
            Boolean(document.getElementById('groupFormAllowAdult')?.checked)
          );
        }
      });
    });
    document.getElementById('groupCustomTagsList')?.addEventListener('change', () => {
      updateTagMatchPreview(
        'groupCustomTagsList',
        'groupTagMatchPreview',
        Boolean(document.getElementById('groupFormAllowAdult')?.checked)
      );
    });
    document.getElementById('groupFormAllowAdult')?.addEventListener('change', () => {
      if (document.querySelector('input[name="groupSourceMode"]:checked')?.value === 'tags') {
        updateTagMatchPreview(
          'groupCustomTagsList',
          'groupTagMatchPreview',
          Boolean(document.getElementById('groupFormAllowAdult')?.checked)
        );
      }
    });
    document.getElementById('groupForm').addEventListener('submit', submitGroupForm);

    document.getElementById('groupsTableBody').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-group]');
      if (editBtn) {
        const grp = state.groups.find((g) => g.id === editBtn.dataset.editGroup);
        if (grp) openGroupModal(grp);
        return;
      }
      const delBtn = e.target.closest('[data-delete-group]');
      if (delBtn) {
        const grp = state.groups.find((g) => g.id === delBtn.dataset.deleteGroup);
        if (!grp) return;
        try {
          await apiRequest(`/api/admin/groups/${encodeURIComponent(grp.id)}`, { method: 'DELETE' });
          showToast(`已删除权限组 ${grp.name}`, 'success');
          loadGroups();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });

    // Sources controls
    document.getElementById('sourceForm').addEventListener('submit', submitSourceForm);

    // Quick-tag suggestion toggle (used by source edit/create modal & batch-set-tags modal)
    document.addEventListener('click', (e) => {
      const tagBtn = e.target.closest('[data-quick-tag]');
      if (!tagBtn) return;
      const tag = tagBtn.dataset.quickTag;
      const inputId = tagBtn.dataset.targetInput;
      const boxId = tagBtn.dataset.suggestionsBox;
      const input = document.getElementById(inputId);
      if (!input || !tag) return;
      const current = parseTagInput(input.value, false);
      const next = current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag];
      input.value = next.join(', ');
      renderTagSuggestions(boxId, inputId);
    });

    document.getElementById('sourceFormTags')?.addEventListener('input', () => {
      renderTagSuggestions('sourceFormTagSuggestions', 'sourceFormTags');
    });
    document.getElementById('sourceCreateTags')?.addEventListener('input', () => {
      renderTagSuggestions('sourceCreateTagSuggestions', 'sourceCreateTags');
    });
    document.getElementById('batchSetTagsInput')?.addEventListener('input', () => {
      renderTagSuggestions('batchSetTagsSuggestions', 'batchSetTagsInput');
    });

    document.querySelectorAll('[data-source-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sourceFilter = btn.dataset.sourceFilter;
        document.querySelectorAll('[data-source-filter]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        loadSources();
      });
    });

    document.getElementById('sourceTagFilter')?.addEventListener('change', (e) => {
      state.sourceTagFilter = e.target.value || '';
      loadSources();
    });

    document.getElementById('sourceSearchInput').addEventListener('input', () => {
      clearTimeout(window._srcSearchTimer);
      window._srcSearchTimer = setTimeout(loadSources, 200);
    });

    async function runBatchSource(action, label, extraBody = {}) {
      const idSet = new Set(Array.isArray(extraBody.ids) ? extraBody.ids : []);

      // Optimistic immediate UI update for all batch operations
      if (action === 'enable_selected' || action === 'disable_selected') {
        const nextEnabled = action === 'enable_selected';
        idSet.forEach((id) => {
          pendingSourceStateMap.delete(id);
          applyLocalSourceToggleInMemory(id, nextEnabled);
        });
        renderSourcesTable();
      } else if (action === 'set_tags_selected' && Array.isArray(extraBody.tags)) {
        [state.sources, state.allSources].forEach((list) => {
          list.forEach((s) => {
            if (idSet.has(s.id)) s.tags = [...extraBody.tags];
          });
        });
        renderSourcesTable();
      } else if (action === 'delete_selected') {
        idSet.forEach((id) => {
          pendingSourceStateMap.delete(id);
          state.selectedSourceIds.delete(id);
        });
        state.sources = state.sources.filter((s) => !idSet.has(s.id));
        state.allSources = state.allSources.filter((s) => !idSet.has(s.id));
        renderSourcesTable();
      }

      setSourcesAsyncStatus(`正在异步执行：${label}...`, 'syncing');

      try {
        const res = await apiRequest('/api/admin/sources/batch', { method: 'POST', body: { action, ...extraBody } });
        if (Array.isArray(res.availableTags)) {
          state.availableTags = res.availableTags;
          populateSourceTagFilter();
        }
        if (Array.isArray(res.items)) {
          const mergedAll = overlayPendingSourceStates(res.items);
          state.allSources = mergedAll;
          const hasFilter =
            state.sourceFilter !== 'all' ||
            Boolean(state.sourceTagFilter) ||
            Boolean(document.getElementById('sourceSearchInput')?.value.trim());
          if (!hasFilter) {
            state.sources = mergedAll.map((s) => ({ ...s }));
            renderSourcesTable();
          }
        }
        setSourcesAsyncStatus(`已完成：${label}`, 'saved');
      } catch (err) {
        setSourcesAsyncStatus('批量操作失败，正在校准', 'error');
        showToast(err.message, 'error');
        loadSources();
      }
    }

    async function exportSourcesJson(selectedIds = null) {
      try {
        const qs =
          Array.isArray(selectedIds) && selectedIds.length > 0
            ? `?ids=${encodeURIComponent(selectedIds.join(','))}`
            : '';
        const data = await apiRequest(`/api/admin/sources/export${qs}`);
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `LibreTV-Sources_${selectedIds ? 'selected_' : ''}${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast(`已导出 ${data.count ?? 0} 个数据源`, 'success');
      } catch (err) {
        showToast(err.message || '导出失败', 'error');
      }
    }

    function updateImportPreviewHint() {
      const textarea = document.getElementById('sourceImportTextarea');
      const countEl = document.getElementById('importPreviewCount');
      if (!textarea || !countEl) return;
      const raw = textarea.value.trim();
      if (!raw) {
        countEl.textContent = '待输入';
        return;
      }
      if (raw.startsWith('[') || raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          const count = Array.isArray(parsed)
            ? parsed.length
            : Array.isArray(parsed?.sources)
              ? parsed.sources.length
              : Array.isArray(parsed?.items)
                ? parsed.items.length
                : Object.keys(parsed || {}).length;
          countEl.textContent = `JSON 有效 · 预计 ${count} 条`;
        } catch {
          countEl.textContent = 'JSON 格式待修正';
        }
        return;
      }
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
      countEl.textContent = `文本模式 · 共 ${lines.length} 行`;
    }

    function switchImportModalTab(tab) {
      state.importTab = tab === 'json' ? 'json' : 'text';
      document.querySelectorAll('[data-import-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.importTab === state.importTab);
      });
      const fileWrap = document.getElementById('importJsonFileWrap');
      const hintEl = document.getElementById('importFormatHintText');
      const textarea = document.getElementById('sourceImportTextarea');
      if (fileWrap) fileWrap.classList.toggle('hidden', state.importTab !== 'json');
      if (state.importTab === 'json') {
        if (hintEl) {
          hintEl.innerHTML =
            '支持上传 <code class="text-sky-300">.json</code> 文件（例如 <code class="text-sky-300">sources.example.json</code>）或粘贴 JSON 数组 / <code class="text-sky-300">{ "sources": [...] }</code> / 旧版 <code class="text-sky-300">API_SITES</code>；条目未配置 <code class="text-sky-300">tags</code> 时自动使用下方默认标签。';
        }
        if (textarea) {
          textarea.placeholder =
            '[\n  { "name": "示例资源站", "code": "demo", "apiUrl": "https://api.example.com/api.php/provide/vod", "isAdult": false, "tags": ["影视", "常规"] }\n]';
        }
      } else {
        if (hintEl) {
          hintEl.innerHTML =
            '每行一条数据源，支持格式：<code class="text-sky-300">名称,API地址,标签1/标签2</code>、<code class="text-sky-300">名称|API地址|成人|标签1/标签2</code> 或直接每行粘贴 <code class="text-sky-300">https://...</code>（未配置标签时自动使用下方默认标签）。';
        }
        if (textarea) {
          textarea.placeholder =
            '示例：\n示例资源A,https://api-a.example.com/api.php/provide/vod,影视/常规\n示例资源B|https://api-b.example.com/api.php/provide/vod|常规|短剧\nhttps://api-c.example.com/api.php/provide/vod';
        }
      }
      updateImportPreviewHint();
    }

    function updateSourceExportStats() {
      const statsEl = document.getElementById('sourceExportStats');
      if (!statsEl) return;
      const catalog = getCatalogSources();
      const total = catalog.length;
      const enabledCount = catalog.filter((s) => s.enabled).length;
      const adultCount = catalog.filter((s) => s.isAdult).length;
      statsEl.textContent = `当前共有 ${total} 个数据源（已启用 ${enabledCount} 个 · 普通源 ${total - adultCount} 个 · 成人源 ${adultCount} 个）`;
    }

    function switchSourceManageTab(tab) {
      const active = tab === 'export' || tab === 'create' ? tab : 'import';
      document.querySelectorAll('[data-source-manage-tab]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.sourceManageTab === active);
      });
      document.querySelectorAll('[data-source-manage-panel]').forEach((panel) => {
        panel.classList.toggle('hidden', panel.dataset.sourceManagePanel !== active);
      });
      if (active === 'export') {
        updateSourceExportStats();
      } else if (active === 'create') {
        renderTagSuggestions('sourceCreateTagSuggestions', 'sourceCreateTags');
      }
    }

    function openSourceManageModal(initialTab = 'import') {
      document.getElementById('sourceImportError')?.classList.add('hidden');
      document.getElementById('sourceImportResultBox')?.classList.add('hidden');
      document.getElementById('sourceCreateError')?.classList.add('hidden');
      const defTagsInput = document.getElementById('sourceImportDefaultTags');
      if (defTagsInput && !defTagsInput.value.trim()) {
        defTagsInput.value = DEFAULT_SOURCE_TAG;
      }
      const createTagsInput = document.getElementById('sourceCreateTags');
      if (createTagsInput && !createTagsInput.value.trim()) {
        createTagsInput.value = DEFAULT_SOURCE_TAG;
      }
      switchImportModalTab('text');
      updateSourceExportStats();
      renderTagSuggestions('sourceCreateTagSuggestions', 'sourceCreateTags');
      switchSourceManageTab(initialTab);
      document.getElementById('sourceManageModal')?.classList.remove('hidden');
    }

    document.getElementById('openSourceManageModalBtn')?.addEventListener('click', () => {
      openSourceManageModal('import');
    });

    document.querySelectorAll('[data-source-manage-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchSourceManageTab(btn.dataset.sourceManageTab));
    });

    document.querySelectorAll('[data-import-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchImportModalTab(btn.dataset.importTab));
    });

    document.getElementById('sourceImportTextarea')?.addEventListener('input', updateImportPreviewHint);

    document.getElementById('importSourcesJsonFile')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const textarea = document.getElementById('sourceImportTextarea');
        if (textarea) {
          textarea.value = text;
          updateImportPreviewHint();
        }
      } catch (err) {
        showToast(`读取文件失败：${err.message}`, 'error');
      }
    });

    document.getElementById('sourceImportForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('sourceImportError');
      const resBox = document.getElementById('sourceImportResultBox');
      const submitBtn = document.getElementById('sourceImportSubmitBtn');
      errEl?.classList.add('hidden');
      resBox?.classList.add('hidden');

      const rawText = document.getElementById('sourceImportTextarea')?.value.trim() || '';
      if (!rawText) {
        if (errEl) {
          errEl.textContent = '请先粘贴导入内容或选择 JSON 文件';
          errEl.classList.remove('hidden');
        }
        return;
      }
      const conflictMode = document.querySelector('input[name="importConflictMode"]:checked')?.value || 'skip';
      const defaultTags = parseTagInput(document.getElementById('sourceImportDefaultTags')?.value, true);
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '导入中...';
      }
      try {
        const res = await apiRequest('/api/admin/sources/import', {
          method: 'POST',
          body: { rawText, conflictMode, defaultTags },
        });
        if (resBox) {
          const errListHtml =
            Array.isArray(res.errors) && res.errors.length > 0
              ? `<div class="text-amber-300 mt-1.5">解析跳过/错误详情：</div><ul class="list-disc pl-4 text-slate-400 space-y-0.5 max-h-24 overflow-y-auto">${res.errors.map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul>`
              : '';
          const appliedDefaultText = Array.isArray(res.defaultTags) ? res.defaultTags.join('、') : DEFAULT_SOURCE_TAG;
          resBox.innerHTML = `
            <div class="text-emerald-400 font-medium">导入完成：新增 ${res.created} 个 · 更新 ${res.updated} 个 · 跳过重复 ${res.skipped} 个${res.failed ? ` · 无效 ${res.failed} 条` : ''}</div>
            <div class="text-slate-400">未配置标签条目已自动赋予默认标签：<span class="text-slate-200">${escapeHtml(appliedDefaultText)}</span></div>
            ${errListHtml}`;
          resBox.classList.remove('hidden');
        }
        showToast(`批量导入完成：新增 ${res.created}，更新 ${res.updated}，跳过 ${res.skipped}`, 'success');
        await loadSources();
        if (state.sourceFilter !== 'all' || state.sourceTagFilter || document.getElementById('sourceSearchInput')?.value.trim()) {
          await refreshAllSourcesCatalog();
        }
        updateSourceExportStats();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || '导入失败';
          errEl.classList.remove('hidden');
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '开始导入';
        }
      }
    });

    document.getElementById('sourceCreateForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errorEl = document.getElementById('sourceCreateError');
      errorEl?.classList.add('hidden');
      const payload = {
        name: document.getElementById('sourceCreateName').value.trim(),
        code: document.getElementById('sourceCreateCode').value.trim(),
        apiUrl: document.getElementById('sourceCreateApiUrl').value.trim(),
        detailUrl: document.getElementById('sourceCreateDetailUrl').value.trim(),
        tags: parseTagInput(document.getElementById('sourceCreateTags')?.value, true),
        sortOrder: Number.parseInt(document.getElementById('sourceCreateSortOrder').value, 10) || 100,
        enabled: document.getElementById('sourceCreateEnabled').checked,
        isAdult: document.getElementById('sourceCreateIsAdult').checked,
      };
      try {
        await apiRequest('/api/admin/sources', { method: 'POST', body: payload });
        showToast(`已添加数据源 ${payload.name}`, 'success');
        document.getElementById('sourceCreateForm').reset();
        const tagsEl = document.getElementById('sourceCreateTags');
        if (tagsEl) tagsEl.value = DEFAULT_SOURCE_TAG;
        document.getElementById('sourceManageModal')?.classList.add('hidden');
        await loadSources();
        if (state.sourceFilter !== 'all' || state.sourceTagFilter || document.getElementById('sourceSearchInput')?.value.trim()) {
          await refreshAllSourcesCatalog();
        }
      } catch (err) {
        if (errorEl) {
          errorEl.textContent = err.message || '添加数据源失败';
          errorEl.classList.remove('hidden');
        }
      }
    });

    document.getElementById('exportSourcesBtn')?.addEventListener('click', () => exportSourcesJson(null));
    document.getElementById('exportEnabledSourcesBtn')?.addEventListener('click', () => {
      const enabledIds = getCatalogSources()
        .filter((s) => s.enabled)
        .map((s) => s.id);
      if (enabledIds.length === 0) {
        showToast('当前没有已启用的数据源可导出', 'warning');
        return;
      }
      exportSourcesJson(enabledIds);
    });

    document.getElementById('runHealthCheckAllBtn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const originalText = btn.textContent;
      btn.disabled = true;
      try {
        // Flush any pending toggle changes first so enabled list is accurate
        if (pendingSourceStateTimer) {
          clearTimeout(pendingSourceStateTimer);
          pendingSourceStateTimer = null;
        }
        if (pendingSourceStateMap.size > 0) {
          await flushPendingSourceStateChanges();
        }

        const catalog = getCatalogSources();
        const enabledIds = catalog.filter((s) => s.enabled).map((s) => s.id);
        if (enabledIds.length === 0) {
          showToast('当前没有已启用的数据源需要测速', 'warning');
          return;
        }

        // Chunk requests (10 sources/batch) so Cloudflare Workers never hits its 50-subrequest limit
        const chunks = [];
        for (let i = 0; i < enabledIds.length; i += HEALTH_CHECK_CHUNK_SIZE) {
          chunks.push(enabledIds.slice(i, i + HEALTH_CHECK_CHUNK_SIZE));
        }

        const totals = { checked: 0, passed: 0, failed: 0, autoDisabled: 0, recovered: 0 };
        let lastHealthStatus = null;

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const isLast = i === chunks.length - 1;
          btn.textContent = `全量测速中 (${Math.min((i + 1) * HEALTH_CHECK_CHUNK_SIZE, enabledIds.length)}/${enabledIds.length})...`;

          const res = await apiRequest('/api/admin/sources/health-check', {
            method: 'POST',
            body: {
              ids: chunk,
              finalize: isLast,
              aggregateSummary: isLast ? { ...totals } : undefined,
            },
          });

          const sum = res.summary || {};
          totals.checked += Number(sum.checked || 0);
          totals.passed += Number(sum.passed || 0);
          totals.failed += Number(sum.failed || 0);
          totals.autoDisabled += Number(sum.autoDisabled || 0);
          totals.recovered += Number(sum.recovered || 0);
          if (res.healthStatus) lastHealthStatus = res.healthStatus;

          if (Array.isArray(sum.results) && sum.results.length > 0) {
            applyHealthResultsToMemory(sum.results);
            renderSourcesTable();
          }
        }

        if (lastHealthStatus) {
          state.healthStatus = lastHealthStatus;
          renderSourceHealthBanner();
        }

        showToast(
          `巡检完成：共检测 ${totals.checked} 个源，正常 ${totals.passed}，失败 ${totals.failed}${totals.autoDisabled ? `，已自动禁用 ${totals.autoDisabled} 个` : ''}${totals.recovered ? `，已自动恢复 ${totals.recovered} 个` : ''}`,
          totals.autoDisabled ? 'warning' : 'success'
        );
        await loadSources();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.textContent = originalText;
        btn.disabled = false;
      }
    });

    // Multi-select batch controls
    document.getElementById('selectAllSourcesCheckbox')?.addEventListener('change', (e) => {
      if (e.target.checked) {
        state.sources.forEach((s) => state.selectedSourceIds.add(s.id));
      } else {
        state.selectedSourceIds.clear();
      }
      document.querySelectorAll('[data-select-source]').forEach((cb) => {
        cb.checked = e.target.checked;
      });
      updateSourceSelectionBar();
    });

    document.getElementById('clearSourceSelectionBtn')?.addEventListener('click', () => {
      state.selectedSourceIds.clear();
      document.querySelectorAll('[data-select-source]').forEach((cb) => {
        cb.checked = false;
      });
      updateSourceSelectionBar();
    });

    document.getElementById('batchEnableSelectedBtn')?.addEventListener('click', () => {
      const ids = Array.from(state.selectedSourceIds);
      if (ids.length) runBatchSource('enable_selected', `批量启用 ${ids.length} 个数据源`, { ids });
    });

    document.getElementById('batchDisableSelectedBtn')?.addEventListener('click', () => {
      const ids = Array.from(state.selectedSourceIds);
      if (ids.length) runBatchSource('disable_selected', `批量禁用 ${ids.length} 个数据源`, { ids });
    });

    document.getElementById('batchSetTagsSelectedBtn')?.addEventListener('click', () => {
      const ids = Array.from(state.selectedSourceIds);
      if (!ids.length) return;
      const desc = document.getElementById('batchSetTagsDesc');
      if (desc) desc.textContent = `将为已勾选的 ${ids.length} 个数据源统一替换为以下标签：`;
      const input = document.getElementById('batchSetTagsInput');
      if (input) input.value = '';
      renderTagSuggestions('batchSetTagsSuggestions', 'batchSetTagsInput');
      document.getElementById('batchSetTagsModal')?.classList.remove('hidden');
    });

    document.getElementById('batchSetTagsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const ids = Array.from(state.selectedSourceIds);
      if (!ids.length) return;
      const tags = parseTagInput(document.getElementById('batchSetTagsInput')?.value, true);
      document.getElementById('batchSetTagsModal')?.classList.add('hidden');
      await runBatchSource('set_tags_selected', `为 ${ids.length} 个数据源设置标签（${tags.join('、')}）`, {
        ids,
        tags,
      });
    });

    document.getElementById('batchExportSelectedBtn')?.addEventListener('click', () => {
      const ids = Array.from(state.selectedSourceIds);
      if (ids.length) exportSourcesJson(ids);
    });

    document.getElementById('batchTestSelectedBtn')?.addEventListener('click', async (e) => {
      const ids = Array.from(state.selectedSourceIds);
      if (!ids.length) return;
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.disabled = true;
      try {
        const chunks = [];
        for (let i = 0; i < ids.length; i += HEALTH_CHECK_CHUNK_SIZE) {
          chunks.push(ids.slice(i, i + HEALTH_CHECK_CHUNK_SIZE));
        }
        let checked = 0;
        let passed = 0;
        let failed = 0;
        for (let i = 0; i < chunks.length; i++) {
          btn.textContent = `测速中 (${Math.min((i + 1) * HEALTH_CHECK_CHUNK_SIZE, ids.length)}/${ids.length})...`;
          const res = await apiRequest('/api/admin/sources/batch-test', { method: 'POST', body: { ids: chunks[i] } });
          checked += Number(res.checked || 0);
          passed += Number(res.passed || 0);
          failed += Number(res.failed || 0);
          if (Array.isArray(res.results) && res.results.length > 0) {
            applyHealthResultsToMemory(res.results);
            renderSourcesTable();
          }
        }
        showToast(`批量测速完成：共 ${checked} 个，正常 ${passed}，失败 ${failed}`, failed ? 'warning' : 'success');
        await loadSources();
      } catch (err) {
        showToast(err.message || '批量测速失败', 'error');
      } finally {
        btn.textContent = orig;
        btn.disabled = false;
      }
    });

    document.getElementById('batchDeleteSelectedBtn')?.addEventListener('click', () => {
      const ids = Array.from(state.selectedSourceIds);
      if (!ids.length) return;
      const desc = document.getElementById('confirmBatchDeleteDesc');
      if (desc) {
        desc.textContent = `确定要删除已勾选的 ${ids.length} 个数据源吗？删除后将立即从前台与权限组中移除。`;
      }
      document.getElementById('confirmBatchDeleteSourcesModal')?.classList.remove('hidden');
    });

    document.getElementById('confirmBatchDeleteSubmitBtn')?.addEventListener('click', async () => {
      const ids = Array.from(state.selectedSourceIds);
      document.getElementById('confirmBatchDeleteSourcesModal')?.classList.add('hidden');
      if (ids.length) {
        await runBatchSource('delete_selected', `批量删除 ${ids.length} 个数据源`, { ids });
      }
    });

    document.getElementById('retestFromDetailBtn')?.addEventListener('click', async (e) => {
      const sourceId = state.detailModalSourceId;
      if (!sourceId) return;
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.textContent = '测试中...';
      btn.disabled = true;
      try {
        const { result } = await apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}/test`, { method: 'POST' });
        await loadSources();
        const updatedSrc = state.sources.find((s) => s.id === sourceId);
        if (result.ok) {
          document.getElementById('sourceErrorDetailModal')?.classList.add('hidden');
          showToast(`重新测试通过：HTTP ${result.statusCode} · 耗时 ${result.latencyMs} ms`, 'success');
        } else {
          openSourceErrorDetailModal(updatedSrc, result);
          showToast(`依然失败：${result.error}（耗时 ${result.latencyMs} ms）`, 'warning');
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.textContent = orig;
        btn.disabled = false;
      }
    });

    document.getElementById('sourcesTableBody').addEventListener('change', (e) => {
      const selectCb = e.target.closest('[data-select-source]');
      if (selectCb) {
        const id = selectCb.dataset.selectSource;
        if (selectCb.checked) state.selectedSourceIds.add(id);
        else state.selectedSourceIds.delete(id);
        updateSourceSelectionBar();
        return;
      }
      const toggle = e.target.closest('[data-toggle-source]');
      if (!toggle) return;
      // Optimistic immediate UI + coalesced debounced batch sync (no per-click blocking/toast spam)
      queueSourceStateToggle(toggle.dataset.toggleSource, toggle.checked);
    });

    document.getElementById('sourcesTableBody').addEventListener('click', async (e) => {
      const tagBtn = e.target.closest('[data-filter-tag]');
      if (tagBtn) {
        const tag = tagBtn.dataset.filterTag || '';
        state.sourceTagFilter = state.sourceTagFilter === tag ? '' : tag;
        const sel = document.getElementById('sourceTagFilter');
        if (sel) sel.value = state.sourceTagFilter;
        loadSources();
        return;
      }

      const inspectBtn = e.target.closest('[data-inspect-source-error]');
      if (inspectBtn) {
        const src = state.sources.find((s) => s.id === inspectBtn.dataset.inspectSourceError);
        if (src) openSourceErrorDetailModal(src);
        return;
      }

      const restoreBtn = e.target.closest('[data-restore-source]');
      if (restoreBtn) {
        const sourceId = restoreBtn.dataset.restoreSource;
        const src = state.sources.find((s) => s.id === sourceId);
        pendingSourceStateMap.delete(sourceId);
        applyLocalSourceToggleInMemory(sourceId, true);
        renderSourcesTable();
        setSourcesAsyncStatus(`正在解除禁用 ${src?.name || '数据源'}...`, 'syncing');

        apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}`, {
          method: 'PUT',
          body: { enabled: true, resetHealth: true },
        })
          .then(() => {
            setSourcesAsyncStatus(`已解除禁用：${src?.name || '数据源'}`, 'saved');
          })
          .catch((err) => {
            setSourcesAsyncStatus('解除禁用失败', 'error');
            showToast(err.message, 'error');
            loadSources();
          });
        return;
      }

      const testBtn = e.target.closest('[data-test-source]');
      if (testBtn) {
        const sourceId = testBtn.dataset.testSource;
        const originalText = testBtn.textContent;
        testBtn.textContent = '测速中...';
        testBtn.disabled = true;
        try {
          const { result } = await apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}/test`, { method: 'POST' });
          let msg = result.ok
            ? `连通正常（HTTP ${result.statusCode} · 延迟 ${result.latencyMs} ms）`
            : `检测失败（${result.error || '不可用'} · 耗时 ${result.latencyMs} ms）`;
          if (result.autoDisabledTriggered) {
            msg = `连续失败 ${result.consecutiveFailures} 次，已自动禁用 1 天（解禁时间 ${formatTime(result.autoDisabledUntil)}）`;
          }
          showToast(msg, result.ok ? 'success' : 'warning');
          await loadSources();
          if (!result.ok) {
            const updatedSrc = state.sources.find((s) => s.id === sourceId);
            openSourceErrorDetailModal(updatedSrc, result);
          }
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          testBtn.textContent = originalText;
          testBtn.disabled = false;
        }
        return;
      }

      const editBtn = e.target.closest('[data-edit-source]');
      if (editBtn) {
        const src = state.sources.find((s) => s.id === editBtn.dataset.editSource);
        if (src) openSourceModal(src);
        return;
      }

      const delBtn = e.target.closest('[data-delete-source]');
      if (delBtn) {
        const src = state.sources.find((s) => s.id === delBtn.dataset.deleteSource);
        if (!src) return;
        // Optimistic immediate removal + async background delete
        pendingSourceStateMap.delete(src.id);
        state.selectedSourceIds.delete(src.id);
        state.sources = state.sources.filter((s) => s.id !== src.id);
        state.allSources = state.allSources.filter((s) => s.id !== src.id);
        renderSourcesTable();
        setSourcesAsyncStatus(`正在异步删除 ${src.name}...`, 'syncing');

        apiRequest(`/api/admin/sources/${encodeURIComponent(src.id)}`, { method: 'DELETE' })
          .then(() => {
            setSourcesAsyncStatus(`已删除：${src.name}`, 'saved');
          })
          .catch((err) => {
            setSourcesAsyncStatus('删除失败，正在校准', 'error');
            showToast(err.message, 'error');
            loadSources();
          });
      }
    });

    // Global settings: optimistic auto-coalesced async sync on any toggle/input change + manual save button
    const globalSettingsForm = document.getElementById('globalSettingsForm');
    globalSettingsForm.addEventListener('submit', saveGlobalSettings);
    globalSettingsForm.addEventListener('change', (e) => {
      if (e.target.closest('input, select')) {
        queueGlobalSettingsSync();
      }
    });

    // Flush any queued admin changes before leaving tab/page
    window.addEventListener('pagehide', () => {
      flushPendingSourceStateChanges({ keepalive: true });
      if (pendingSettingsTimer) {
        clearTimeout(pendingSettingsTimer);
        pendingSettingsTimer = null;
        flushGlobalSettingsSync({ silentToast: true, keepalive: true });
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSourceStateChanges({ keepalive: true });
        if (pendingSettingsTimer) {
          clearTimeout(pendingSettingsTimer);
          pendingSettingsTimer = null;
          flushGlobalSettingsSync({ silentToast: true, keepalive: true });
        }
      }
    });

    document.getElementById('overviewPruneBtn').addEventListener('click', () => openClearLogsConfirm('all'));
    document.getElementById('settingsPruneBtn').addEventListener('click', () => openClearLogsConfirm('all'));
    document.getElementById('logsPruneBtn').addEventListener('click', () => openClearLogsConfirm(state.logTab === 'search' ? 'search' : 'watch'));
    document.getElementById('confirmClearLogsSubmitBtn')?.addEventListener('click', executeClearLogs);

    document.getElementById('exportConfigBtn').addEventListener('click', async () => {
      try {
        const { config } = await apiRequest('/api/admin/config/export');
        const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `LibreTV-Admin-Config_${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('后台配置已导出', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('importConfigFile').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const res = await apiRequest('/api/admin/config/import', { method: 'POST', body: { config: parsed } });
        showToast(
          `导入成功：数据源 ${res.imported.sourcesUpserted} 个，权限组 ${res.imported.groupsUpserted} 个`,
          'success'
        );
        await loadInitialData();
        renderSettingsForm();
      } catch (err) {
        showToast(`导入失败：${err.message}`, 'error');
      }
    });

    // Logs controls
    document.querySelectorAll('[data-log-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.logTab = btn.dataset.logTab;
        state.logOffset = 0;
        document.querySelectorAll('[data-log-tab]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        updateLogsClearButtonLabel();
        loadLogs();
      });
    });

    document.getElementById('logSearchBtn').addEventListener('click', () => {
      state.logOffset = 0;
      loadLogs();
    });
    document.getElementById('logUsernameFilter').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.logOffset = 0;
        loadLogs();
      }
    });
    document.getElementById('logTitleFilter').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.logOffset = 0;
        loadLogs();
      }
    });
    document.getElementById('logKeywordFilter').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.logOffset = 0;
        loadLogs();
      }
    });
    document.getElementById('watchHistoryBody').addEventListener('click', async (e) => {
      const delBtn = e.target.closest('[data-delete-watch-history]');
      if (!delBtn) return;
      const itemId = delBtn.dataset.deleteWatchHistory;
      try {
        await apiRequest(`/api/admin/logs/watch-history/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
        showToast('已删除该条观看历史记录', 'success');
        loadLogs();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    document.getElementById('logPrevBtn').addEventListener('click', () => {
      state.logOffset = Math.max(0, state.logOffset - state.logLimit);
      loadLogs();
    });
    document.getElementById('logNextBtn').addEventListener('click', () => {
      if (state.logOffset + state.logLimit < state.logTotal) {
        state.logOffset += state.logLimit;
        loadLogs();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    bootstrapAuth();
  });
})();
