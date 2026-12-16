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

  const state = {
    currentUser: null,
    activeTab: 'overview',
    switchMeta: {},
    groups: [],
    sources: [],
    users: [],
    globalSettings: null,
    sourceFilter: 'all',
    logTab: 'watch',
    logOffset: 0,
    logLimit: 25,
    logTotal: 0,
  };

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
    });

    const data = await res.json().catch(() => ({ ok: false, error: `请求失败 (${res.status})` }));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // ---- Auth Bootstrap & Gate ----
  async function bootstrapAuth() {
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

    try {
      const [status, me] = await Promise.all([
        apiRequest('/api/auth/status'),
        apiRequest('/api/auth/me'),
      ]);

      if (status.needsSetup) {
        authGate.classList.remove('hidden');
        adminApp.classList.add('hidden');
        titleEl.textContent = '初始化管理员账号';
        subEl.textContent = '首次启动 LibreTV 管理后台，请先创建首个管理员账号。创建后该引导页将自动锁定。';
        setupForm.classList.remove('hidden');
        return;
      }

      if (!me.authenticated || !me.user) {
        authGate.classList.remove('hidden');
        adminApp.classList.add('hidden');
        titleEl.textContent = '管理员登录';
        subEl.textContent = '请输入管理员账号与密码进入集中控制台。';
        loginForm.classList.remove('hidden');
        return;
      }

      if (me.user.role !== 'admin') {
        authGate.classList.remove('hidden');
        adminApp.classList.add('hidden');
        titleEl.textContent = '权限不足';
        subEl.textContent = `当前登录用户：${me.user.displayName || me.user.username}`;
        forbiddenNotice.classList.remove('hidden');
        return;
      }

      state.currentUser = me.user;
      state.switchMeta = me.switchMeta || {};
      document.getElementById('sidebarAdminName').textContent = `${me.user.displayName || me.user.username}（管理员）`;
      authGate.classList.add('hidden');
      adminApp.classList.remove('hidden');

      await loadInitialData();
      switchTab(state.activeTab);
    } catch (err) {
      titleEl.textContent = '无法连接后台服务';
      subEl.textContent = err.message || '请检查后端服务与数据库配置。';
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
    state.globalSettings = settingsRes.settings || {};
    populateGroupFilterSelect();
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
      document.getElementById('overviewKvStatus').textContent = s.kvCacheEnabled ? '已启用 Workers KV 缓存加速' : '未绑定（直连 SQLite/D1）';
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

    if (Array.isArray(user.customAllowedSourceIds)) {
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
    wrap.innerHTML = state.sources
      .map(
        (src) => `
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer truncate">
          <input type="checkbox" value="${escapeHtml(src.code)}" ${set.has(src.code) ? 'checked' : ''}>
          <span class="truncate ${src.isAdult ? 'text-rose-300' : ''}">${escapeHtml(src.name)}${src.isAdult ? ' (成人)' : ''}</span>
        </label>`
      )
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

    // Source scope override
    const sourceMode = document.getElementById('userFormSourceMode');
    const customWrap = document.getElementById('userCustomSourcesWrap');
    if (!isEdit || user.customAllowedSourceIds === null) {
      sourceMode.value = 'inherit';
      customWrap.classList.add('hidden');
      renderSourceCheckboxes('userCustomSourcesWrap', []);
    } else if (user.customAllowedSourceIds.includes('*')) {
      sourceMode.value = 'all';
      customWrap.classList.add('hidden');
      renderSourceCheckboxes('userCustomSourcesWrap', []);
    } else {
      sourceMode.value = 'custom';
      customWrap.classList.remove('hidden');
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
    if (srcMode === 'all') {
      customAllowedSourceIds = ['*'];
    } else if (srcMode === 'custom') {
      customAllowedSourceIds = Array.from(
        document.querySelectorAll('#userCustomSourcesWrap input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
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
        const srcText = Array.isArray(g.allowedSourceIds) && g.allowedSourceIds.includes('*')
          ? '全部已启用数据源'
          : `指定 ${(g.allowedSourceIds || []).length} 个数据源`;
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

    const isAll = !isEdit || !Array.isArray(group.allowedSourceIds) || group.allowedSourceIds.includes('*');
    document.querySelectorAll('input[name="groupSourceMode"]').forEach((r) => {
      r.checked = r.value === (isAll ? 'all' : 'custom');
    });
    const customWrap = document.getElementById('groupCustomSourcesWrap');
    customWrap.classList.toggle('hidden', isAll);
    renderSourceCheckboxes('groupCustomSourcesWrap', isAll ? [] : group.allowedSourceIds);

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
    const allowedSourceIds =
      mode === 'all'
        ? ['*']
        : Array.from(document.querySelectorAll('#groupCustomSourcesWrap input[type="checkbox"]:checked')).map((cb) => cb.value);

    const payload = {
      name,
      description: document.getElementById('groupFormDesc').value.trim(),
      isDefault: document.getElementById('groupFormIsDefault').checked,
      allowAdultSources: document.getElementById('groupFormAllowAdult').checked,
      featureOverrides,
      delegatedSwitches,
      allowedSourceIds,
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
  async function loadSources() {
    const search = document.getElementById('sourceSearchInput').value.trim();
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (state.sourceFilter && state.sourceFilter !== 'all') params.set('filter', state.sourceFilter);

    try {
      const data = await apiRequest(`/api/admin/sources?${params.toString()}`);
      state.sources = data.items || [];
      state.healthStatus = data.healthStatus || null;
      renderSourceHealthBanner();
      renderSourcesTable();
    } catch (err) {
      showToast(err.message, 'error');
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

  function renderSourcesTable() {
    const tbody = document.getElementById('sourcesTableBody');
    if (state.sources.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center text-slate-500 py-8">未找到匹配的数据源</td></tr>';
      return;
    }

    const threshold = state.healthStatus?.policy?.failureThreshold || 3;

    tbody.innerHTML = state.sources
      .map((src) => {
        let checkHtml = '<span class="text-dim">未检测</span>';
        if (src.isAutoDisabled) {
          const untilText = src.autoDisabledUntil ? formatTime(src.autoDisabledUntil) : '—';
          checkHtml = `
            <div class="text-danger font-medium" title="${escapeHtml(src.lastError || '连续检测失败')}">
              自动禁用（失败 ${src.consecutiveFailures}/${threshold}）
            </div>
            <div class="text-[11px] text-dim tabular-nums">解禁时间 ${escapeHtml(untilText)}</div>`;
        } else if (src.lastCheckOk === true) {
          checkHtml = `
            <div class="text-ok">正常</div>
            ${src.lastCheckedAt ? `<div class="text-[11px] text-dim tabular-nums">${escapeHtml(formatTime(src.lastCheckedAt))}</div>` : ''}`;
        } else if (src.lastCheckOk === false) {
          checkHtml = `
            <div class="text-warn font-medium" title="${escapeHtml(src.lastError || '')}">异常（失败 ${src.consecutiveFailures}/${threshold}）</div>
            ${src.lastError ? `<div class="text-[11px] text-dim max-w-[160px] truncate" title="${escapeHtml(src.lastError)}">${escapeHtml(src.lastError)}</div>` : ''}`;
        }

        return `
          <tr>
            <td>
              <div class="font-medium text-slate-100">${escapeHtml(src.name)}</div>
              <div class="text-xs text-dim tabular-nums">${escapeHtml(src.code)}${src.isBuiltin ? ' · 内置' : ' · 自定义'}</div>
            </td>
            <td class="text-xs ${src.isAdult ? 'text-danger' : 'text-muted-soft'}">${src.isAdult ? '成人源' : '普通源'}</td>
            <td class="text-xs text-muted-soft tabular-nums max-w-[260px] truncate" title="${escapeHtml(src.apiUrl)}">${escapeHtml(src.apiUrl)}</td>
            <td class="num-col text-muted-soft">${src.sortOrder}</td>
            <td class="text-xs">${checkHtml}</td>
            <td>
              <label class="toggle-switch" aria-label="切换 ${escapeHtml(src.name)} 启用状态">
                <input type="checkbox" data-toggle-source="${escapeHtml(src.id)}" ${src.enabled ? 'checked' : ''}>
                <span class="toggle-track"></span>
                <span class="toggle-thumb"></span>
              </label>
            </td>
            <td class="text-right whitespace-nowrap">
              ${src.isAutoDisabled ? `<button type="button" class="btn-text text-ok" data-restore-source="${escapeHtml(src.id)}">解除禁用</button>` : ''}
              <button type="button" class="btn-text" data-test-source="${escapeHtml(src.id)}">测速</button>
              <button type="button" class="btn-text" data-edit-source="${escapeHtml(src.id)}">编辑</button>
              <button type="button" class="btn-danger-ghost" data-delete-source="${escapeHtml(src.id)}">删除</button>
            </td>
          </tr>`;
      })
      .join('');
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
      sortOrder: Number.parseInt(document.getElementById('sourceFormSortOrder').value, 10) || 100,
      enabled: document.getElementById('sourceFormEnabled').checked,
      isAdult: document.getElementById('sourceFormIsAdult').checked,
    };

    try {
      if (editId) {
        await apiRequest(`/api/admin/sources/${encodeURIComponent(editId)}`, { method: 'PUT', body: payload });
        showToast('数据源已更新', 'success');
      } else {
        await apiRequest('/api/admin/sources', { method: 'POST', body: payload });
        showToast(`已添加数据源 ${payload.name}`, 'success');
      }
      document.getElementById('sourceModal').classList.add('hidden');
      await loadSources();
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
    if (hcInterval) hcInterval.value = s.healthCheckIntervalMinutes ?? 30;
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

  async function saveGlobalSettings(e) {
    e.preventDefault();
    const patch = {
      siteName: document.getElementById('settingSiteName').value.trim() || 'LibreTV',
      siteDescription: document.getElementById('settingSiteDescription').value.trim(),
      watchHistoryRetentionDays: Number.parseInt(document.getElementById('settingWatchRetentionDays').value, 10) || 30,
      searchLogRetentionDays: Number.parseInt(document.getElementById('settingSearchRetentionDays').value, 10) || 7,
      autoHealthCheckEnabled: document.getElementById('settingAutoHealthCheckEnabled')?.checked !== false,
      healthCheckIntervalMinutes:
        Number.parseInt(document.getElementById('settingHealthCheckIntervalMinutes')?.value, 10) || 30,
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

    try {
      const data = await apiRequest('/api/admin/settings', { method: 'PUT', body: patch });
      state.globalSettings = data.settings;
      showToast('全局设置、巡检策略与保留配置已保存', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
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
        });
        showToast('管理员账号初始化成功', 'success');
        await bootstrapAuth();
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
        });
        await bootstrapAuth();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Logout & switch account
    async function doLogout() {
      await apiRequest('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
      state.currentUser = null;
      await bootstrapAuth();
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
      document.getElementById('userCustomSourcesWrap').classList.toggle('hidden', e.target.value !== 'custom');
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
        document.getElementById('groupCustomSourcesWrap').classList.toggle('hidden', mode !== 'custom');
      });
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
    document.getElementById('openCreateSourceBtn').addEventListener('click', () => openSourceModal(null));
    document.getElementById('sourceForm').addEventListener('submit', submitSourceForm);

    document.querySelectorAll('[data-source-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sourceFilter = btn.dataset.sourceFilter;
        document.querySelectorAll('[data-source-filter]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        loadSources();
      });
    });

    document.getElementById('sourceSearchInput').addEventListener('input', () => {
      clearTimeout(window._srcSearchTimer);
      window._srcSearchTimer = setTimeout(loadSources, 200);
    });

    async function runBatchSource(action, label) {
      try {
        await apiRequest('/api/admin/sources/batch', { method: 'POST', body: { action } });
        showToast(`已执行：${label}`, 'success');
        loadSources();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
    document.getElementById('runHealthCheckAllBtn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const originalText = btn.textContent;
      btn.textContent = '全量巡检中...';
      btn.disabled = true;
      try {
        const res = await apiRequest('/api/admin/sources/health-check', { method: 'POST', body: {} });
        const sum = res.summary || {};
        showToast(
          `巡检完成：共检测 ${sum.checked ?? 0} 个源，正常 ${sum.passed ?? 0}，失败 ${sum.failed ?? 0}${sum.autoDisabled ? `，已自动禁用 ${sum.autoDisabled} 个` : ''}${sum.recovered ? `，已自动恢复 ${sum.recovered} 个` : ''}`,
          sum.autoDisabled ? 'warning' : 'success'
        );
        await loadSources();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btn.textContent = originalText;
        btn.disabled = false;
      }
    });

    document.getElementById('batchEnableNormalBtn').addEventListener('click', () => runBatchSource('enable_normal_only', '仅启用普通源'));
    document.getElementById('batchEnableAllBtn').addEventListener('click', () => runBatchSource('enable_all', '全部启用'));
    document.getElementById('batchDisableAllBtn').addEventListener('click', () => runBatchSource('disable_all', '全部停用'));

    document.getElementById('sourcesTableBody').addEventListener('change', async (e) => {
      const toggle = e.target.closest('[data-toggle-source]');
      if (!toggle) return;
      const sourceId = toggle.dataset.toggleSource;
      try {
        await apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}`, {
          method: 'PUT',
          body: { enabled: toggle.checked, resetHealth: toggle.checked },
        });
        const src = state.sources.find((s) => s.id === sourceId);
        showToast(`${src?.name || '数据源'} 已${toggle.checked ? '启用' : '停用'}`, 'success');
        await loadSources();
      } catch (err) {
        toggle.checked = !toggle.checked;
        showToast(err.message, 'error');
      }
    });

    document.getElementById('sourcesTableBody').addEventListener('click', async (e) => {
      const restoreBtn = e.target.closest('[data-restore-source]');
      if (restoreBtn) {
        const sourceId = restoreBtn.dataset.restoreSource;
        const src = state.sources.find((s) => s.id === sourceId);
        try {
          await apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}`, {
            method: 'PUT',
            body: { enabled: true, resetHealth: true },
          });
          showToast(`已手动解除 ${src?.name || '数据源'} 的自动禁用状态`, 'success');
          await loadSources();
        } catch (err) {
          showToast(err.message, 'error');
        }
        return;
      }

      const testBtn = e.target.closest('[data-test-source]');
      if (testBtn) {
        const sourceId = testBtn.dataset.testSource;
        const originalText = testBtn.textContent;
        testBtn.textContent = '检测中...';
        testBtn.disabled = true;
        try {
          const { result } = await apiRequest(`/api/admin/sources/${encodeURIComponent(sourceId)}/test`, { method: 'POST' });
          let msg = result.ok
            ? `连通正常（耗时 ${result.latencyMs}ms）`
            : `检测失败（第 ${result.consecutiveFailures} 次）：${result.error || '不可用'}`;
          if (result.autoDisabledTriggered) {
            msg = `连续失败 ${result.consecutiveFailures} 次，已自动禁用 1 天（解禁时间 ${formatTime(result.autoDisabledUntil)}）`;
          }
          showToast(msg, result.ok ? 'success' : 'warning');
          await loadSources();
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
        try {
          await apiRequest(`/api/admin/sources/${encodeURIComponent(src.id)}`, { method: 'DELETE' });
          showToast(`已删除数据源 ${src.name}`, 'success');
          loadSources();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });

    // Global settings & Import/Export
    document.getElementById('globalSettingsForm').addEventListener('submit', saveGlobalSettings);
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
