/**
 * Cloudflare Pages Function: /api/*
 * Backed by Cloudflare D1 SQLite (env.DB) + optional Workers KV (env.LIBRETV_PROXY_KV).
 */

import { handleApiRoute } from '../../lib/router.mjs';
import { runSourceHealthCheckSweep } from '../../lib/admin-service.mjs';

let lastSweepTriggerAt = 0;
const SWEEP_TRIGGER_COOLDOWN_MS = 5 * 60 * 1000;

export async function onRequest(context) {
  const { request, env } = context;

  if (!env || !env.DB) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'Cloudflare D1 数据库未绑定：请在 Pages 设置 -> 函数 -> D1 数据库绑定中添加名为 DB 的绑定',
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  const clientIp =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    '';
  const userAgent = request.headers.get('User-Agent') || '';

  const response = await handleApiRoute(request, {
    db: env.DB,
    kv: env.LIBRETV_PROXY_KV || null,
    env,
    clientIp,
    userAgent,
    storageMeta: {
      engine: 'Cloudflare D1 (SQLite)',
      kvCacheEnabled: Boolean(env.LIBRETV_PROXY_KV),
      description: env.LIBRETV_PROXY_KV
        ? 'Cloudflare D1 SQLite 主存储 + Workers KV 配置/代理缓存加速'
        : 'Cloudflare D1 SQLite 主存储（可在 Cloudflare 控制台绑定 LIBRETV_PROXY_KV 开启缓存）',
    },
  });

  // Trigger throttled background source health-check sweep after response without contending with /api/auth/*
  const pathname = new URL(request.url).pathname;
  const now = Date.now();
  if (
    typeof context.waitUntil === 'function' &&
    !pathname.startsWith('/api/auth/') &&
    now - lastSweepTriggerAt >= SWEEP_TRIGGER_COOLDOWN_MS
  ) {
    lastSweepTriggerAt = now;
    context.waitUntil(
      runSourceHealthCheckSweep(env.DB, env.LIBRETV_PROXY_KV || null, {
        force: false,
        maxBatchSize: 10,
      }).catch(() => {})
    );
  }

  return response;
}
