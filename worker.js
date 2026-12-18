/**
 * Cloudflare Workers Unified Entrypoint (Static Assets + API + Proxy + 5-Minute Cron Speed Check)
 * Coexists seamlessly with Cloudflare Pages Functions (functions/).
 */

import { handleApiRoute } from './lib/router.mjs';
import { handleProxyOptions, handleProxyRequest } from './lib/proxy.mjs';
import { runSourceHealthCheckSweep } from './lib/admin-service.mjs';

const BLOCKED_STATIC_PREFIXES = [
  '/lib/',
  '/functions/',
  '/migrations/',
  '/data/',
  '/scripts/',
  '/tests/',
  '/node_modules/',
  '/.git/',
  '/.github/',
];

const BLOCKED_STATIC_FILES = new Set([
  '/worker.js',
  '/server.mjs',
  '/package.json',
  '/package-lock.json',
  '/wrangler.toml',
  '/wrangler.toml.example',
  '/sources.example.json',
  '/sources.json',
  '/.env',
  '/.env.example',
  '/.assetsignore',
  '/dockerfile',
  '/docker-compose.yml',
]);

function isBlockedStaticPath(pathname) {
  const lower = pathname.toLowerCase();
  if (BLOCKED_STATIC_FILES.has(lower)) return true;
  if (lower.startsWith('/.')) return true;
  return BLOCKED_STATIC_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function resolveHtmlAssetPath(pathname) {
  if (pathname === '/' || pathname === '/index.html') return '/index.html';
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html') return '/admin.html';
  if (pathname === '/player' || pathname === '/player/' || pathname === '/player.html') return '/player.html';
  if (pathname === '/watch' || pathname === '/watch/' || pathname === '/watch.html') return '/watch.html';
  if (pathname.startsWith('/s=')) return '/index.html';
  return null;
}

async function serveHtmlAsset(request, env, assetPath) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
    return new Response('Workers Static Assets (env.ASSETS) 未配置，请在 wrangler.toml 中添加 [assets] 绑定', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  const assetUrl = new URL(request.url);
  assetUrl.pathname = assetPath;
  assetUrl.search = '';
  const assetReq = new Request(assetUrl.toString(), {
    method: 'GET',
    headers: request.headers,
  });
  const resp = await env.ASSETS.fetch(assetReq);
  if (!resp.ok) return resp;

  const contentType = resp.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) return resp;

  const html = (await resp.text()).replace('{{PASSWORD}}', '');
  const headers = new Headers(resp.headers);
  headers.set('Cache-Control', 'no-store');
  headers.delete('content-length');
  return new Response(html, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Unified API routes
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (!env.DB) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: '未绑定 Cloudflare D1 数据库（binding 名称需为 DB），请在 wrangler.toml 或 Workers 控制台配置 D1 绑定。',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        );
      }

      const clientIp =
        request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        '';
      const userAgent = request.headers.get('user-agent') || '';
      const hasKv = Boolean(env.LIBRETV_PROXY_KV);

      const response = await handleApiRoute(request, {
        db: env.DB,
        kv: env.LIBRETV_PROXY_KV || null,
        env,
        clientIp,
        userAgent,
        storageMeta: {
          engine: 'Cloudflare D1 (Workers)',
          kvCacheEnabled: hasKv,
          description: hasKv
            ? '当前运行于 Cloudflare Workers + D1 SQLite（代理走免费 Edge Cache，KV 仅用于低频配置缓存）'
            : '当前运行于 Cloudflare Workers + D1 SQLite（代理走免费 Edge Cache，支持 Cron 定时测速）',
        },
      });

      // Opportunistic fallback trigger if Cron Trigger isn't enabled (respects 5-min interval guard)
      const isReadonlyBootstrap = pathname === '/api/auth/status' || pathname === '/api/auth/me';
      if (!isReadonlyBootstrap && ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(
          runSourceHealthCheckSweep(env.DB, env.LIBRETV_PROXY_KV || null, {
            force: false,
            maxBatchSize: 10,
          }).catch(() => {})
        );
      }

      return response;
    }

    // 2. Unified Proxy routes
    if (pathname.startsWith('/proxy/')) {
      if (request.method === 'OPTIONS') {
        return handleProxyOptions();
      }
      const waitUntilFn = ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : null;
      return handleProxyRequest(request, env, waitUntilFn);
    }

    // 3. Block direct static access to sensitive server files
    if (isBlockedStaticPath(pathname)) {
      return new Response('页面未找到', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    // 4. HTML routes (clean URLs + /s= search routes)
    const htmlPath = resolveHtmlAssetPath(pathname);
    if (htmlPath) {
      return serveHtmlAsset(request, env, htmlPath);
    }

    // 5. Static Assets via Workers Assets binding
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      const resp = await env.ASSETS.fetch(request);
      if (resp.status === 404 && !pathname.includes('.')) {
        return serveHtmlAsset(request, env, '/index.html');
      }
      return resp;
    }

    return new Response('页面未找到', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },

  /**
   * Cloudflare Workers Cron Trigger handler (configured as "*\/5 * * * *" in wrangler.toml).
   * Automatically probes all enabled data sources every 5 minutes and persists latency & diagnostics.
   */
  async scheduled(_controller, env, ctx) {
    if (!env.DB) return;
    const task = runSourceHealthCheckSweep(env.DB, env.LIBRETV_PROXY_KV || null, {
      force: true,
      concurrency: 4,
      timeoutMs: 5000,
      maxBatchSize: 10,
    }).catch((err) => {
      console.error('[Workers Cron] 定时测速巡检异常:', err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
