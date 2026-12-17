/**
 * Unified Fetch-based API Router for both Express (server.mjs) and Cloudflare Pages Functions (functions/api/[[path]].js)
 */

import {
  HttpError,
  batchImportDataSources,
  batchTestDataSources,
  batchUpdateDataSources,
  clearAllLogs,
  clearUserSearchHistory,
  clearUserWatchHistory,
  createDataSource,
  createPermissionGroup,
  createUser,
  deleteDataSource,
  deletePermissionGroup,
  deleteUser,
  deleteUserSingleSearchHistory,
  deleteUserSingleWatchHistory,
  deleteWatchHistoryItem,
  exportAdminConfig,
  exportDataSources,
  getAuthStatus,
  getGlobalSettings,
  getOverviewStats,
  getSessionUser,
  getSourceHealthStatus,
  getUserEffectiveConfig,
  importAdminConfig,
  listAllowedSourceSpeeds,
  listAvailableSourceTags,
  listDataSources,
  listPermissionGroups,
  listSearchLogs,
  listUserRecentSearches,
  listUserWatchHistory,
  listUsers,
  listWatchHistory,
  loginWithCredentials,
  logoutSession,
  pruneExpiredLogs,
  recordSearchLog,
  recordWatchHistory,
  runSourceHealthCheckSweep,
  setupInitialAdmin,
  testDataSourceConnectivity,
  updateDataSource,
  updateGlobalSettings,
  updatePermissionGroup,
  updateUser,
  updateUserPreferences,
} from './admin-service.mjs';
import {
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  extractSessionToken,
} from './auth.mjs';
import { FEATURE_SWITCH_META } from './policy-engine.mjs';

function jsonResponse(body, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function verifyCsrf(request, tokenSource) {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (tokenSource === 'bearer') return true;

  // Custom header check (cannot be sent cross-origin without CORS preflight)
  const xrw = request.headers.get('x-requested-with');
  if (xrw === 'LibreTV-Client') return true;

  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function parseJsonBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON 格式');
  }
}

export async function handleApiRoute(request, { db, kv = null, env = {}, clientIp = '', userAgent = '', storageMeta = {} }) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const meta = { ipAddress: clientIp, userAgent };

  try {
    const { token, source: tokenSource } = extractSessionToken(request.headers);

    if (!verifyCsrf(request, tokenSource)) {
      throw new HttpError(403, '跨站请求校验失败，请刷新页面重试', 'CSRF_FAILED');
    }

    // ---- Public Auth Routes ----
    if (pathname === '/api/auth/status' && method === 'GET') {
      const status = await getAuthStatus(db, env, kv);
      return jsonResponse({ ok: true, ...status });
    }

    if (pathname === '/api/auth/setup' && method === 'POST') {
      const body = await parseJsonBody(request);
      const result = await setupInitialAdmin(db, env, body, meta, kv);
      return jsonResponse(
        { ok: true, user: result.user },
        201,
        { 'Set-Cookie': buildSessionCookieHeader(result.token) }
      );
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await parseJsonBody(request);
      const result = await loginWithCredentials(db, env, body, meta);
      return jsonResponse(
        { ok: true, user: result.user },
        200,
        { 'Set-Cookie': buildSessionCookieHeader(result.token) }
      );
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      await logoutSession(db, token);
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': buildClearSessionCookieHeader() }
      );
    }

    // ---- Authenticated Session Resolution ----
    const sessionUser = await getSessionUser(db, token);

    if (pathname === '/api/auth/me' && method === 'GET') {
      if (!sessionUser) {
        return jsonResponse({ ok: false, authenticated: false, user: null }, 200);
      }
      const config = await getUserEffectiveConfig(db, kv, sessionUser);
      return jsonResponse({ ok: true, authenticated: true, ...config });
    }

    if (!sessionUser) {
      throw new HttpError(401, '请先登录账号', 'UNAUTHORIZED');
    }

    // ---- Authenticated User Self-Service Routes ----
    if (pathname === '/api/me/config' && method === 'GET') {
      const config = await getUserEffectiveConfig(db, kv, sessionUser);
      return jsonResponse({ ok: true, ...config });
    }

    if (pathname === '/api/sources/speeds' && method === 'GET') {
      const data = await listAllowedSourceSpeeds(db, sessionUser);
      return jsonResponse({ ok: true, ...data });
    }

    if (pathname === '/api/me/preferences' && method === 'PUT') {
      const body = await parseJsonBody(request);
      const result = await updateUserPreferences(db, kv, sessionUser, body);
      return jsonResponse({ ok: true, ...result });
    }

    if (pathname === '/api/me/searches' && method === 'GET') {
      const items = await listUserRecentSearches(db, sessionUser.id, url.searchParams.get('limit') || 10);
      return jsonResponse({ ok: true, items });
    }

    if (pathname === '/api/me/searches' && method === 'DELETE') {
      const keyword = url.searchParams.get('keyword');
      if (keyword) {
        await deleteUserSingleSearchHistory(db, sessionUser.id, keyword);
      } else {
        const body = await parseJsonBody(request);
        const keywords = Array.isArray(body?.keywords)
          ? body.keywords.map((k) => String(k || '').trim()).filter(Boolean)
          : [];
        if (body?.clearAll !== true && keywords.length > 0) {
          for (const kw of keywords) {
            await deleteUserSingleSearchHistory(db, sessionUser.id, kw);
          }
        } else {
          await clearUserSearchHistory(db, sessionUser.id);
        }
      }
      return jsonResponse({ ok: true });
    }

    // ---- User Watch History & Search Logging ----
    if (pathname === '/api/watch-history' && method === 'POST') {
      const body = await parseJsonBody(request);
      const saved = await recordWatchHistory(db, {
        userId: sessionUser.id,
        username: sessionUser.username,
        showIdentifier: body.showIdentifier,
        vodId: body.vodId ?? body.vod_id,
        title: body.title,
        episodeIndex: body.episodeIndex,
        totalEpisodes: body.totalEpisodes,
        sourceCode: body.sourceCode,
        sourceName: body.sourceName,
        playbackPosition: body.playbackPosition,
        duration: body.duration,
        playUrl: body.playUrl ?? body.url,
        ipAddress: clientIp,
      });
      return jsonResponse({ ok: true, item: saved }, 201);
    }

    if (pathname === '/api/me/watch-history' && method === 'GET') {
      const items = await listUserWatchHistory(db, sessionUser.id, url.searchParams.get('limit') || 50);
      return jsonResponse({ ok: true, items });
    }

    if (pathname === '/api/me/watch-history' && method === 'DELETE') {
      const showIdentifier = url.searchParams.get('showIdentifier');
      if (showIdentifier) {
        await deleteUserSingleWatchHistory(db, sessionUser.id, showIdentifier);
      } else {
        const body = await parseJsonBody(request);
        const showIdentifiers = Array.isArray(body?.showIdentifiers)
          ? body.showIdentifiers.map((id) => String(id || '').trim()).filter(Boolean)
          : [];
        if (body?.clearAll !== true && showIdentifiers.length > 0) {
          for (const sid of showIdentifiers) {
            await deleteUserSingleWatchHistory(db, sessionUser.id, sid);
          }
        } else {
          await clearUserWatchHistory(db, sessionUser.id);
        }
      }
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/logs/search' && method === 'POST') {
      const body = await parseJsonBody(request);
      const saved = await recordSearchLog(db, {
        userId: sessionUser.id,
        username: sessionUser.username,
        keyword: body.keyword,
        sourcesUsed: body.sourcesUsed,
        resultCount: body.resultCount,
        ipAddress: clientIp,
      });
      return jsonResponse({ ok: true, item: saved }, 201);
    }

    // ---- Admin-Only Routes ----
    if (pathname.startsWith('/api/admin')) {
      if (sessionUser.role !== 'admin') {
        throw new HttpError(403, '仅管理员可访问此接口', 'FORBIDDEN');
      }

      if (pathname === '/api/admin/overview' && method === 'GET') {
        const stats = await getOverviewStats(db, storageMeta);
        return jsonResponse({ ok: true, ...stats, switchMeta: FEATURE_SWITCH_META });
      }

      // Users CRUD
      if (pathname === '/api/admin/users' && method === 'GET') {
        const users = await listUsers(db, {
          search: url.searchParams.get('search') || '',
          role: url.searchParams.get('role') || '',
          groupId: url.searchParams.get('groupId') || '',
          status: url.searchParams.get('status') || '',
        });
        return jsonResponse({ ok: true, items: users });
      }

      if (pathname === '/api/admin/users' && method === 'POST') {
        const body = await parseJsonBody(request);
        const user = await createUser(db, kv, body);
        return jsonResponse({ ok: true, item: user }, 201);
      }

      const userMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
      if (userMatch) {
        const targetId = decodeURIComponent(userMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const body = await parseJsonBody(request);
          const user = await updateUser(db, kv, targetId, body, sessionUser.id);
          return jsonResponse({ ok: true, item: user });
        }
        if (method === 'DELETE') {
          const res = await deleteUser(db, kv, targetId, sessionUser.id);
          return jsonResponse({ ok: true, ...res });
        }
      }

      // Permission Groups CRUD
      if (pathname === '/api/admin/groups' && method === 'GET') {
        const groups = await listPermissionGroups(db);
        return jsonResponse({ ok: true, items: groups, switchMeta: FEATURE_SWITCH_META });
      }

      if (pathname === '/api/admin/groups' && method === 'POST') {
        const body = await parseJsonBody(request);
        const grp = await createPermissionGroup(db, kv, body);
        return jsonResponse({ ok: true, item: grp }, 201);
      }

      const groupMatch = pathname.match(/^\/api\/admin\/groups\/([^/]+)$/);
      if (groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const body = await parseJsonBody(request);
          const grp = await updatePermissionGroup(db, kv, groupId, body);
          return jsonResponse({ ok: true, item: grp });
        }
        if (method === 'DELETE') {
          const res = await deletePermissionGroup(db, kv, groupId);
          return jsonResponse({ ok: true, ...res });
        }
      }

      // Data Sources CRUD & Batch & Test & Auto Health Check
      if (pathname === '/api/admin/sources' && method === 'GET') {
        const [sources, healthStatus, availableTags] = await Promise.all([
          listDataSources(db, {
            search: url.searchParams.get('search') || '',
            filter: url.searchParams.get('filter') || 'all',
            tag: url.searchParams.get('tag') || '',
          }),
          getSourceHealthStatus(db),
          listAvailableSourceTags(db),
        ]);
        return jsonResponse({ ok: true, items: sources, healthStatus, availableTags });
      }

      if (pathname === '/api/admin/sources' && method === 'POST') {
        const body = await parseJsonBody(request);
        const src = await createDataSource(db, kv, body);
        return jsonResponse({ ok: true, item: src }, 201);
      }

      if (pathname === '/api/admin/sources/batch' && method === 'POST') {
        const body = await parseJsonBody(request);
        const items = await batchUpdateDataSources(db, kv, body.action, body);
        const availableTags = await listAvailableSourceTags(db);
        return jsonResponse({ ok: true, items, availableTags });
      }

      if (pathname === '/api/admin/sources/batch-test' && method === 'POST') {
        const body = await parseJsonBody(request);
        const result = await batchTestDataSources(db, kv, body.ids || []);
        return jsonResponse({ ok: true, ...result });
      }

      if (pathname === '/api/admin/sources/import' && method === 'POST') {
        const body = await parseJsonBody(request);
        const result = await batchImportDataSources(db, kv, body);
        return jsonResponse({ ok: true, ...result });
      }

      if (pathname === '/api/admin/sources/export' && method === 'GET') {
        const idsParam = url.searchParams.get('ids');
        const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
        const exported = await exportDataSources(db, ids);
        return jsonResponse({ ok: true, ...exported });
      }

      if (pathname === '/api/admin/sources/health-check' && method === 'POST') {
        const body = await parseJsonBody(request);
        const ids = Array.isArray(body?.ids) && body.ids.length > 0 ? body.ids : null;
        const updateMeta = body?.finalize !== false;
        const aggregateSummary = body?.aggregateSummary || null;
        const summary = await runSourceHealthCheckSweep(db, kv, {
          force: true,
          ids,
          updateMeta,
          aggregateSummary,
        });
        const healthStatus = await getSourceHealthStatus(db);
        return jsonResponse({ ok: true, summary, healthStatus });
      }

      const sourceTestMatch = pathname.match(/^\/api\/admin\/sources\/([^/]+)\/test$/);
      if (sourceTestMatch && method === 'POST') {
        const sourceId = decodeURIComponent(sourceTestMatch[1]);
        const result = await testDataSourceConnectivity(db, sourceId, { kv });
        return jsonResponse({ ok: true, result });
      }

      const sourceMatch = pathname.match(/^\/api\/admin\/sources\/([^/]+)$/);
      if (sourceMatch) {
        const sourceId = decodeURIComponent(sourceMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const body = await parseJsonBody(request);
          const src = await updateDataSource(db, kv, sourceId, body);
          return jsonResponse({ ok: true, item: src });
        }
        if (method === 'DELETE') {
          const res = await deleteDataSource(db, kv, sourceId);
          return jsonResponse({ ok: true, ...res });
        }
      }

      // Global Settings & Config Import/Export
      if (pathname === '/api/admin/settings' && method === 'GET') {
        const settings = await getGlobalSettings(db);
        return jsonResponse({ ok: true, settings, switchMeta: FEATURE_SWITCH_META });
      }

      if (pathname === '/api/admin/settings' && method === 'PUT') {
        const body = await parseJsonBody(request);
        const settings = await updateGlobalSettings(db, kv, body);
        return jsonResponse({ ok: true, settings });
      }

      if (pathname === '/api/admin/config/export' && method === 'GET') {
        const exported = await exportAdminConfig(db);
        return jsonResponse({ ok: true, config: exported });
      }

      if (pathname === '/api/admin/config/import' && method === 'POST') {
        const body = await parseJsonBody(request);
        const result = await importAdminConfig(db, kv, body.config || body);
        return jsonResponse({ ok: true, imported: result });
      }

      // Watch History (30d) & Search Logs (7d)
      if (pathname === '/api/admin/logs/watch-history' && method === 'GET') {
        const data = await listWatchHistory(db, {
          username: url.searchParams.get('username') || '',
          title: url.searchParams.get('title') || '',
          sourceCode: url.searchParams.get('sourceCode') || '',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        });
        return jsonResponse({ ok: true, ...data });
      }

      const watchHistoryDeleteMatch = pathname.match(/^\/api\/admin\/logs\/watch-history\/([^/]+)$/);
      if (watchHistoryDeleteMatch && method === 'DELETE') {
        const itemId = decodeURIComponent(watchHistoryDeleteMatch[1]);
        const res = await deleteWatchHistoryItem(db, itemId);
        return jsonResponse({ ok: true, ...res });
      }

      if (pathname === '/api/admin/logs/search' && method === 'GET') {
        const data = await listSearchLogs(db, {
          username: url.searchParams.get('username') || '',
          keyword: url.searchParams.get('keyword') || '',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        });
        return jsonResponse({ ok: true, ...data });
      }

      if (pathname === '/api/admin/logs/prune' && method === 'POST') {
        const result = await pruneExpiredLogs(db, Date.now(), true);
        return jsonResponse({ ok: true, ...result });
      }

      if (pathname === '/api/admin/logs/clear' && method === 'POST') {
        const body = await parseJsonBody(request);
        const result = await clearAllLogs(db, body?.scope || 'all');
        return jsonResponse({ ok: true, ...result });
      }
    }

    return jsonResponse({ ok: false, error: '未找到请求的 API 路由' }, 404);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ ok: false, error: err.message, code: err.code }, err.status);
    }
    console.error('[API Error]', pathname, err);
    return jsonResponse({ ok: false, error: '服务器内部错误，请稍后重试' }, 500);
  }
}
