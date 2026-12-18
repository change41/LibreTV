/**
 * Redis-backed KV Adapter compatible with Cloudflare Workers KV interface
 * (`get`, `put`, `delete`) for self-hosted Node.js / Docker deployments.
 *
 * Gracefully degrades to no-op / null when REDIS_URL (or REDIS_HOST) is not
 * configured or when Redis is temporarily unreachable, so the main SQLite
 * database remains fully available.
 */

import Redis from 'ioredis';

const DEFAULT_PREFIX = 'libretv:';

function normalizePrefix(prefix) {
  const raw = String(prefix ?? DEFAULT_PREFIX).trim();
  if (!raw) return '';
  return raw.endsWith(':') ? raw : `${raw}:`;
}

export function resolveRedisConfig(env = process.env) {
  const url = String(env.REDIS_URL || '').trim();
  const host = String(env.REDIS_HOST || '').trim();
  const prefix = normalizePrefix(env.REDIS_KEY_PREFIX ?? DEFAULT_PREFIX);

  if (!url && !host) {
    return null;
  }

  const baseOptions = {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: Number.parseInt(env.REDIS_CONNECT_TIMEOUT || '3000', 10) || 3000,
    retryStrategy(times) {
      return Math.min(times * 1000, 15000);
    },
  };

  if (url) {
    return { mode: 'url', url, prefix, options: baseOptions };
  }

  const port = Number.parseInt(env.REDIS_PORT || '6379', 10) || 6379;
  const db = Number.parseInt(env.REDIS_DB || '0', 10) || 0;
  const password = String(env.REDIS_PASSWORD || '').trim() || undefined;
  const username = String(env.REDIS_USERNAME || '').trim() || undefined;

  return {
    mode: 'host',
    prefix,
    options: {
      ...baseOptions,
      host,
      port,
      db,
      ...(password ? { password } : {}),
      ...(username ? { username } : {}),
    },
  };
}

/**
 * Create a Workers-KV-compatible wrapper around a Redis client (or injected mock client for tests).
 */
export function createRedisKvAdapter(client, { prefix = DEFAULT_PREFIX, logger = console } = {}) {
  const keyPrefix = normalizePrefix(prefix);
  const scopedKey = (key) => `${keyPrefix}${key}`;
  let lastErrorLogAt = 0;

  const logErrorThrottled = (action, err) => {
    const now = Date.now();
    if (now - lastErrorLogAt > 30000) {
      lastErrorLogAt = now;
      logger?.warn?.(`[Redis] ${action} 失败，已自动降级: ${err?.message || err}`);
    }
  };

  const isReady = () => {
    if (!client) return false;
    if (typeof client.status === 'string') {
      return client.status === 'ready';
    }
    return true;
  };

  return {
    enabled: true,
    isConnected: isReady,
    getStatus() {
      if (!client) return 'disabled';
      return typeof client.status === 'string' ? client.status : 'ready';
    },
    async get(key, typeOrOptions) {
      if (!key || !isReady()) return null;
      try {
        const raw = await client.get(scopedKey(key));
        if (raw === null || raw === undefined) return null;
        const format = typeof typeOrOptions === 'string' ? typeOrOptions : typeOrOptions?.type;
        if (format === 'json') {
          try {
            return JSON.parse(raw);
          } catch {
            return null;
          }
        }
        return raw;
      } catch (err) {
        logErrorThrottled('GET', err);
        return null;
      }
    },
    async put(key, value, options = {}) {
      if (!key || !isReady()) return false;
      try {
        const serialized = typeof value === 'string' ? value : JSON.stringify(value);
        const ttl = Number(options?.expirationTtl);
        if (Number.isFinite(ttl) && ttl > 0) {
          await client.set(scopedKey(key), serialized, 'EX', Math.max(1, Math.floor(ttl)));
        } else {
          await client.set(scopedKey(key), serialized);
        }
        return true;
      } catch (err) {
        logErrorThrottled('SET', err);
        return false;
      }
    },
    async delete(key) {
      if (!key || !isReady()) return false;
      try {
        await client.del(scopedKey(key));
        return true;
      } catch (err) {
        logErrorThrottled('DEL', err);
        return false;
      }
    },
    async ping() {
      if (!client) return false;
      try {
        const res = await client.ping();
        return res === 'PONG';
      } catch {
        return false;
      }
    },
    async close() {
      if (!client) return;
      try {
        if (typeof client.quit === 'function') {
          await client.quit();
        } else if (typeof client.disconnect === 'function') {
          client.disconnect();
        }
      } catch {
        if (typeof client.disconnect === 'function') {
          client.disconnect();
        }
      }
    },
  };
}

export function initRedisKvFromEnv(env = process.env, logger = console) {
  const cfg = resolveRedisConfig(env);
  if (!cfg) {
    return null;
  }

  const client = cfg.mode === 'url' ? new Redis(cfg.url, cfg.options) : new Redis(cfg.options);
  let lastConnErrorAt = 0;

  client.on('ready', () => {
    logger?.log?.('[Redis] 已连接 Redis 缓存服务');
  });

  client.on('error', (err) => {
    const now = Date.now();
    if (now - lastConnErrorAt > 30000) {
      lastConnErrorAt = now;
      logger?.warn?.(`[Redis] 连接异常（主业务已降级直连 SQLite）: ${err?.message || err}`);
    }
  });

  // Trigger initial async connection without blocking Express startup
  client.connect().catch(() => {});

  return createRedisKvAdapter(client, { prefix: cfg.prefix, logger });
}
