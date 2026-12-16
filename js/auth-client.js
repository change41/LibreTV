/**
 * LibreTV Frontend Auth, Server-Controlled Policy Sync, Delegated Preferences & Activity Logging
 * All global settings and data sources are managed in /admin.html; users only see switches delegated to them.
 */

(function () {
  'use strict';

  const state = {
    initialized: false,
    needsSetup: false,
    authenticated: false,
    user: null,
    group: null,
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
  };

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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
    });
    const data = await res.json().catch(() => ({ ok: false, error: `请求失败 (${res.status})` }));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function applyEffectiveConfig(payload) {
    state.authenticated = true;
    state.needsSetup = false;
    state.user = payload.user || null;
    state.group = payload.group || null;
    state.effectiveSettings = { ...state.effectiveSettings, ...(payload.effectiveSettings || {}) };
    state.delegatedSwitches = payload.delegatedSwitches || {};
    state.switchMeta = payload.switchMeta || {};
    state.allowedSources = Array.isArray(payload.allowedSources) ? payload.allowedSources : [];
    state.activeSourceCodes = Array.isArray(payload.activeSourceCodes)
      ? payload.activeSourceCodes
      : state.allowedSources.map((s) => s.code);
    state.retention = payload.retention || state.retention;

    // Replace runtime API_SITES exclusively with admin-authorized sources for this user
    if (typeof window.API_SITES === 'object' && window.API_SITES !== null) {
      for (const k of Object.keys(window.API_SITES)) {
        delete window.API_SITES[k];
      }
      for (const src of state.allowedSources) {
        window.API_SITES[src.code] = {
          api: src.api_url,
          name: src.name,
          detail: src.detail_url || undefined,
          adult: Boolean(src.is_adult),
        };
      }
    }

    // Update global selectedAPIs used by js/app.js
    if (typeof window.setSelectedAPIsFromServer === 'function') {
      window.setSelectedAPIsFromServer(state.activeSourceCodes);
    } else {
      window._serverSelectedAPIs = [...state.activeSourceCodes];
    }

    // Mirror effective server flags to localStorage for player.js & douban.js compatibility
    try {
      localStorage.setItem('yellowFilterEnabled', String(Boolean(state.effectiveSettings.yellowFilterEnabled)));
      localStorage.setItem('adFilteringEnabled', String(Boolean(state.effectiveSettings.adFilterEnabled)));
      localStorage.setItem('doubanEnabled', String(Boolean(state.effectiveSettings.doubanEnabled)));
      localStorage.setItem('selectedAPIs', JSON.stringify(state.activeSourceCodes));
    } catch {
      // Ignore storage quota errors
    }

    // Update site branding if configured by admin
    if (payload.siteName) {
      const brandEl = document.getElementById('siteBrandName');
      if (brandEl) brandEl.textContent = payload.siteName;
    }
    if (payload.siteDescription) {
      const descEl = document.getElementById('siteBrandDesc');
      if (descEl) descEl.textContent = payload.siteDescription;
    }

    // Toggle History button based on allowViewingHistory
    const historyBtnWrap = document.getElementById('historyBtnWrap');
    if (historyBtnWrap) {
      historyBtnWrap.classList.toggle('hidden', !state.effectiveSettings.allowViewingHistory);
    }

    // Toggle recent searches container based on allowSearchHistory
    const recentSearchesEl = document.getElementById('recentSearches');
    if (recentSearchesEl) {
      recentSearchesEl.classList.toggle('hidden', !state.effectiveSettings.allowSearchHistory);
    }

    // Update top-right user controls & admin entry
    renderTopUserControls();
    renderUserPrefsPanel();

    // Sync Douban area visibility & tag controls
    if (typeof window.updateDoubanVisibility === 'function') {
      window.updateDoubanVisibility();
    }
    if (typeof window.renderDoubanTags === 'function') {
      window.renderDoubanTags();
    }

    document.dispatchEvent(new CustomEvent('libretvConfigReady', { detail: state }));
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
    const sourcePickerWrap = document.getElementById('delegatedSourcePickerWrap');
    const sourcePickerList = document.getElementById('delegatedSourcePickerList');
    const sourceSummaryEl = document.getElementById('prefsSourceSummary');

    const activeSet = new Set(state.activeSourceCodes);
    const activeSources = state.allowedSources.filter((src) => activeSet.has(src.code));

    if (sourceSummaryEl) {
      if (activeSources.length === 0) {
        sourceSummaryEl.innerHTML =
          '<div class="text-xs text-slate-500">已启用数据源：暂无</div>';
      } else {
        sourceSummaryEl.innerHTML = `
          <div class="text-xs font-medium text-slate-400 mb-1.5">已启用数据源（${activeSources.length}）</div>
          <div class="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
            ${activeSources
              .map(
                (src) =>
                  `<span class="inline-block px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700/70 text-[11px] text-slate-200">${escapeHtml(src.name)}</span>`
              )
              .join('')}
          </div>`;
      }
    }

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
            return `
              <div class="flex items-center justify-between gap-3 py-2.5 border-b border-slate-800/80 last:border-b-0">
                <div class="min-w-0">
                  <div class="text-sm font-medium text-slate-200">${escapeHtml(meta.label)}</div>
                  <div class="text-xs text-slate-500 mt-0.5">${escapeHtml(meta.description)}</div>
                </div>
                <label class="relative inline-flex items-center cursor-pointer shrink-0">
                  <input type="checkbox" class="sr-only peer" data-delegated-switch="${escapeHtml(key)}" ${isChecked ? 'checked' : ''} aria-label="切换${escapeHtml(meta.label)}">
                  <div class="w-10 h-5 bg-slate-700 rounded-full peer-checked:bg-blue-600 transition-colors"></div>
                  <div class="absolute left-0.5 top-0.5 w-4 h-4 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
                </label>
              </div>`;
          })
          .join('');
      }
    }

    const canPickSources = Boolean(
      state.delegatedSwitches.allowSourceSelection && state.effectiveSettings.allowSourceSelection
    );
    if (sourcePickerWrap && sourcePickerList) {
      sourcePickerWrap.classList.toggle('hidden', !canPickSources);
      if (canPickSources) {
        sourcePickerList.innerHTML = state.allowedSources
          .map(
            (src) => `
            <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer py-1">
              <input type="checkbox" data-delegated-source="${escapeHtml(src.code)}" ${activeSet.has(src.code) ? 'checked' : ''}>
              <span class="truncate">${escapeHtml(src.name)}</span>
            </label>`
          )
          .join('');
      }
    }

    if (lockedSection) {
      const hasSectionAbove = hasDelegated || canPickSources;
      lockedSection.classList.toggle('border-t', hasSectionAbove);
      lockedSection.classList.toggle('pt-3', hasSectionAbove);
      lockedSection.classList.toggle('border-slate-800', hasSectionAbove);
    }

    if (lockedList) {
      lockedList.innerHTML = lockedEntries
        .map(([key, meta]) => {
          const val = Boolean(state.effectiveSettings[key]);
          return `
            <div class="flex items-center justify-between py-1.5 text-xs">
              <span class="text-slate-400">${escapeHtml(meta.label)}</span>
              <span class="${val ? 'text-emerald-400' : 'text-slate-500'}">${val ? '已开启' : '已关闭'} · 管理员锁定</span>
            </div>`;
        })
        .join('');
    }
  }

  async function saveDelegatedPreference(patch) {
    try {
      const res = await apiFetch('/api/me/preferences', { method: 'PUT', body: patch });
      if (res.config) {
        applyEffectiveConfig(res.config);
      }
      if (typeof window.showToast === 'function') {
        window.showToast('个人偏好已保存', 'success');
      }
    } catch (err) {
      if (typeof window.showToast === 'function') {
        window.showToast(err.message || '保存失败', 'error');
      }
      await refreshSession();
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
    try {
      const res = await apiFetch('/api/me/searches?limit=8');
      state.recentSearches = res.items || [];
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
    try {
      await apiFetch('/api/logs/search', {
        method: 'POST',
        body: { keyword, sourcesUsed, resultCount },
      });
      await loadServerRecentSearches();
    } catch {
      // Non-blocking search log
    }
  }

  async function clearServerSearchHistory(keyword = null) {
    if (!state.authenticated) return;
    const qs = keyword ? `?keyword=${encodeURIComponent(keyword)}` : '';
    await apiFetch(`/api/me/searches${qs}`, { method: 'DELETE' });
    await loadServerRecentSearches();
  }

  async function refreshSession() {
    try {
      const [status, me] = await Promise.all([
        apiFetch('/api/auth/status'),
        apiFetch('/api/auth/me'),
      ]);

      state.initialized = true;
      state.needsSetup = Boolean(status.needsSetup);

      if (status.needsSetup) {
        state.authenticated = false;
        showAuthModal('setup');
        return false;
      }

      if (!me.authenticated || !me.user) {
        state.authenticated = false;
        showAuthModal('login');
        return false;
      }

      hideAuthModal();
      applyEffectiveConfig(me);
      await loadServerRecentSearches();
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
          await apiFetch('/api/auth/login', { method: 'POST', body: { username, password } });
          await refreshSession();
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
          });
          await refreshSession();
          document.dispatchEvent(new CustomEvent('passwordVerified'));
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || '初始化失败';
            errEl.classList.remove('hidden');
          }
        }
      });
    }

    // Delegated preference switches inside #userPrefsPanel
    const prefsPanel = document.getElementById('userPrefsPanel');
    if (prefsPanel) {
      prefsPanel.addEventListener('change', (e) => {
        const switchInput = e.target.closest('[data-delegated-switch]');
        if (switchInput) {
          saveDelegatedPreference({ [switchInput.dataset.delegatedSwitch]: switchInput.checked });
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
          state.activeSourceCodes = [...checkedCodes];
          if (typeof window.setSelectedAPIsFromServer === 'function') {
            window.setSelectedAPIsFromServer(checkedCodes);
          }
          saveDelegatedPreference({ selectedSourceCodes: checkedCodes });
        }
      });

      document.addEventListener('click', (e) => {
        const menuBtn = document.getElementById('userMenuBtn');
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
        await apiFetch('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
        state.authenticated = false;
        state.user = null;
        document.getElementById('userPrefsPanel')?.classList.remove('show');
        renderTopUserControls();
        showAuthModal('login');
      });
    }
  }

  // Expose global controller
  window.LibreAuth = {
    getState: () => state,
    isAuthenticated: () => state.authenticated,
    needsSetup: () => state.needsSetup,
    getSetting: (key, fallback = false) =>
      state.effectiveSettings && key in state.effectiveSettings
        ? Boolean(state.effectiveSettings[key])
        : fallback,
    getRecentSearches: () => state.recentSearches || [],
    showAuthModal,
    hideAuthModal,
    refreshSession,
    toggleUserPrefsPanel,
    recordWatchHistory,
    logSearch,
    clearServerSearchHistory,
  };

  window.toggleUserPrefsPanel = toggleUserPrefsPanel;

  document.addEventListener('DOMContentLoaded', async () => {
    bindFrontendAuthUi();
    await refreshSession();
  });
})();
