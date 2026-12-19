import path from 'path';
import express from 'express';
import { Readable } from 'stream';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';

import { getLocalDatabase } from './lib/db.mjs';
import { initRedisKvFromEnv } from './lib/redis-kv.mjs';
import { handleApiRoute } from './lib/router.mjs';
import { extractSessionToken } from './lib/auth.mjs';
import { getSessionUser, runSourceHealthCheckSweep } from './lib/admin-service.mjs';
import { isSafeExternalUrl } from './lib/policy-engine.mjs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 启动时自动确保预编译 Tailwind CSS 与最新前端依赖库就绪（兼容容器冷启动仅执行 dev/start 的场景）
function ensureFrontendAssets() {
  try {
    const vendorPairs = [
      ['node_modules/hls.js/dist/hls.min.js', 'libs/hls.min.js'],
      ['node_modules/artplayer/dist/artplayer.js', 'libs/artplayer.min.js'],
      ['node_modules/js-sha256/build/sha256.min.js', 'libs/sha256.min.js'],
    ];
    fs.mkdirSync(path.join(__dirname, 'libs'), { recursive: true });
    for (const [srcRel, destRel] of vendorPairs) {
      const srcPath = path.join(__dirname, srcRel);
      const destPath = path.join(__dirname, destRel);
      if (!fs.existsSync(srcPath)) continue;
      const needCopy =
        !fs.existsSync(destPath) || fs.statSync(srcPath).size !== fs.statSync(destPath).size;
      if (needCopy) {
        fs.copyFileSync(srcPath, destPath);
      }
    }

    const tailwindOut = path.join(__dirname, 'css', 'tailwind.css');
    const tailwindIn = path.join(__dirname, 'css', 'tailwind-input.css');
    const cliBin = path.join(__dirname, 'node_modules', '.bin', 'tailwindcss');
    if (fs.existsSync(tailwindIn) && fs.existsSync(cliBin)) {
      let needBuildCss = !fs.existsSync(tailwindOut) || fs.statSync(tailwindOut).size < 1024;
      if (!needBuildCss) {
        const outMtime = fs.statSync(tailwindOut).mtimeMs;
        const watchFiles = [
          tailwindIn,
          path.join(__dirname, 'index.html'),
          path.join(__dirname, 'admin.html'),
          path.join(__dirname, 'player.html'),
          path.join(__dirname, 'js', 'admin.js'),
          path.join(__dirname, 'js', 'auth-client.js'),
          path.join(__dirname, 'js', 'douban.js'),
        ];
        if (watchFiles.some((f) => fs.existsSync(f) && fs.statSync(f).mtimeMs > outMtime)) {
          needBuildCss = true;
        }
      }
      if (needBuildCss) {
        execFileSync(cliBin, ['-i', tailwindIn, '-o', tailwindOut, '--minify'], {
          cwd: __dirname,
          stdio: 'pipe',
        });
        console.log('[Assets] 已自动编译生产版 css/tailwind.css');
      }
    }
  } catch (err) {
    console.error('[Assets] 自动准备前端静态资源失败:', err.message);
  }
}

ensureFrontendAssets();

const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  password: process.env.PASSWORD || '',
  corsOrigin: process.env.CORS_ORIGIN || '',
  timeout: parseInt(process.env.REQUEST_TIMEOUT || '8000', 10),
  maxRetries: parseInt(process.env.MAX_RETRIES || '2', 10),
  cacheMaxAge: process.env.CACHE_MAX_AGE || '1d',
  userAgent:
    process.env.USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  debug: process.env.DEBUG === 'true',
};

const log = (...args) => {
  if (config.debug) {
    console.log('[DEBUG]', ...args);
  }
};

const app = express();
app.set('trust proxy', 1);

// Security headers (iframe-compatible for preview environments)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Scoped CORS (never wildcard * on authenticated routes)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin) {
    let allow = false;
    if (config.corsOrigin && config.corsOrigin !== '*') {
      const allowedList = config.corsOrigin.split(',').map((s) => s.trim());
      allow = allowedList.includes(origin);
    } else if (host) {
      try {
        allow = new URL(origin).host === host;
      } catch {
        allow = false;
      }
    }
    if (allow) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    }
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Initialize D1-compatible local SQLite database & optional Redis KV cache
const dbPromise = getLocalDatabase(process.env.SQLITE_DB_PATH);
const redisKv = initRedisKvFromEnv(process.env, console);

// Lightweight container / load-balancer health check endpoint
app.get('/healthz', async (_req, res) => {
  try {
    const db = await dbPromise;
    await db.prepare('SELECT 1 AS ok').first();
    const redisStatus = redisKv ? (redisKv.isConnected() ? 'connected' : redisKv.getStatus()) : 'disabled';
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      sqlite: 'ok',
      redis: redisStatus,
    });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      error: err?.message || 'database unavailable',
    });
  }
});

// Helper: convert Express req -> standard Fetch Request for unified router
async function expressToFetchRequest(req) {
  const protocol = req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${config.port}`;
  const fullUrl = `${protocol}://${host}${req.originalUrl}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      v.forEach((item) => headers.append(k, item));
    } else {
      headers.set(k, String(v));
    }
  }

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  }

  return new Request(fullUrl, {
    method: req.method,
    headers,
    body: body && body.length > 0 ? body : undefined,
  });
}

// Unified /api/* router (shares 100% logic with Cloudflare Pages Functions)
app.all(/^\/api\/.*/, async (req, res) => {
  try {
    const db = await dbPromise;
    const fetchReq = await expressToFetchRequest(req);
    const clientIp = req.ip || req.socket?.remoteAddress || '';
    const userAgent = req.headers['user-agent'] || '';

    const redisConnected = Boolean(redisKv && redisKv.isConnected());
    const response = await handleApiRoute(fetchReq, {
      db,
      kv: redisKv,
      env: process.env,
      clientIp,
      userAgent,
      storageMeta: {
        engine: 'SQLite（替代 Cloudflare D1）',
        kvCacheEnabled: redisConnected,
        kvCacheLabel: redisKv
          ? redisConnected
            ? 'Redis（替代 Workers KV，已连接）'
            : 'Redis（替代 Workers KV，重连中已降级直连 SQLite）'
          : '未配置 Redis（替代 Workers KV，当前直连 SQLite）',
        description: redisKv
          ? redisConnected
            ? 'SQLite（data/libretv.db）替代 Cloudflare D1 持久化存储业务数据；Redis 替代 Workers KV 提供缓存加速'
            : 'SQLite（data/libretv.db）替代 Cloudflare D1 持久化存储业务数据；Redis 暂未连接，已自动降级直连 SQLite'
          : 'SQLite（data/libretv.db）替代 Cloudflare D1 持久化存储业务数据；可配置 REDIS_URL 使用 Redis 替代 Workers KV',
      },
    });

    res.status(response.status);
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        res.append('Set-Cookie', value);
      } else {
        res.setHeader(key, value);
      }
    });

    const buf = Buffer.from(await response.arrayBuffer());
    res.send(buf);
  } catch (error) {
    console.error('API 路由处理失败:', error);
    res.status(500).json({ ok: false, error: '服务器内部错误' });
  }
});

function getAssetVersionTag(relativeAssetPath) {
  try {
    const cleanRel = relativeAssetPath.split('?')[0].replace(/^\/+/, '');
    const fullPath = path.join(__dirname, cleanRel);
    const stat = fs.statSync(fullPath);
    return String(Math.floor(stat.mtimeMs));
  } catch {
    return '1';
  }
}

function renderStaticHtml(filePath) {
  let content = fs.readFileSync(filePath, 'utf8');
  content = content.replace('{{PASSWORD}}', '');
  // 自动为本地 js/、css/ 与 libs/ 资源追加基于文件修改时间的版本参数，彻底避免浏览器读取旧缓存
  content = content.replace(
    /(\b(?:src|href)=["'])(\/?(?:js|css|libs)\/[^"'?#]+)(?:\?[^"']*)?(["'])/gi,
    (_match, prefix, assetPath, suffix) => {
      const ver = getAssetVersionTag(assetPath);
      return `${prefix}${assetPath}?v=${ver}${suffix}`;
    }
  );
  return content;
}

app.get(['/', '/index.html', '/player.html', '/admin', '/admin.html', '/watch.html'], (req, res) => {
  try {
    let fileName = 'index.html';
    if (req.path === '/player.html') fileName = 'player.html';
    else if (req.path === '/admin' || req.path === '/admin.html') fileName = 'admin.html';
    else if (req.path === '/watch.html') fileName = 'watch.html';

    const filePath = path.join(__dirname, fileName);
    const content = renderStaticHtml(filePath);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(content);
  } catch (error) {
    console.error('页面渲染错误:', error);
    res.status(500).send('读取静态页面失败');
  }
});

app.get('/s=:keyword', (req, res) => {
  try {
    const filePath = path.join(__dirname, 'index.html');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderStaticHtml(filePath));
  } catch (error) {
    console.error('搜索页面渲染错误:', error);
    res.status(500).send('读取静态页面失败');
  }
});

async function validateProxyAuth(req) {
  // 1. Validate authenticated session cookie / Bearer token against SQLite/D1
  const db = await dbPromise;
  const { token } = extractSessionToken(req.headers);
  if (token) {
    const user = await getSessionUser(db, token);
    if (user) return { ok: true, user };
  }

  // 2. Optional legacy PASSWORD fallback if explicitly configured in env
  const authHash = req.query.auth;
  const timestamp = req.query.t;
  if (config.password && authHash) {
    const serverPasswordHash = crypto.createHash('sha256').update(config.password).digest('hex');
    if (authHash === serverPasswordHash) {
      if (!timestamp || Date.now() - parseInt(String(timestamp), 10) <= 10 * 60 * 1000) {
        return { ok: true, user: null };
      }
    }
  }

  return { ok: false, user: null };
}

// 本地 Node 代理层缓存（优先使用 Redis，未连接时豆瓣接口回退至进程内存缓存；手动刷新跳过读取并回写最新数据）
const DOUBAN_PROXY_CACHE_TTL_SEC = Math.max(86400, Number.parseInt(process.env.CACHE_TTL || '86400', 10) || 86400);
const VOD_PROXY_CACHE_TTL_SEC = Math.max(60, Math.min(300, Number.parseInt(process.env.VOD_CACHE_TTL || '300', 10) || 300));
const DOUBAN_PROXY_CACHE_TTL_MS = DOUBAN_PROXY_CACHE_TTL_SEC * 1000;
const DOUBAN_PROXY_CACHE_MAX = 100;
const doubanProxyCache = new Map();

function proxyCacheKey(namespace, targetUrl) {
  const digest = crypto.createHash('sha256').update(targetUrl).digest('hex');
  return `proxy:${namespace}:${digest}`;
}

async function readProxyCache(namespace, targetUrl) {
  if (redisKv && redisKv.isConnected()) {
    const cached = await redisKv.get(proxyCacheKey(namespace, targetUrl), 'json');
    if (cached && typeof cached.body === 'string') {
      return cached;
    }
  }
  if (namespace === 'douban') {
    const entry = doubanProxyCache.get(targetUrl);
    if (!entry) return null;
    if (Date.now() - entry.ts >= DOUBAN_PROXY_CACHE_TTL_MS) {
      doubanProxyCache.delete(targetUrl);
      return null;
    }
    return entry;
  }
  return null;
}

async function writeProxyCache(namespace, targetUrl, body, contentType, ttlSec) {
  const normalizedType = contentType || 'application/json; charset=utf-8';
  if (redisKv && redisKv.isConnected()) {
    await redisKv.put(
      proxyCacheKey(namespace, targetUrl),
      JSON.stringify({ body, contentType: normalizedType }),
      { expirationTtl: ttlSec }
    );
  }
  if (namespace === 'douban') {
    if (doubanProxyCache.size >= DOUBAN_PROXY_CACHE_MAX) {
      const oldestKey = doubanProxyCache.keys().next().value;
      if (oldestKey) doubanProxyCache.delete(oldestKey);
    }
    doubanProxyCache.set(targetUrl, {
      ts: Date.now(),
      body,
      contentType: normalizedType,
    });
  }
}

app.get('/proxy/:encodedUrl', async (req, res) => {
  let targetUrl;
  try {
    const authResult = await validateProxyAuth(req);
    if (!authResult.ok) {
      return res.status(401).json({
        success: false,
        error: '代理访问未授权：请先登录账号',
      });
    }

    targetUrl = decodeURIComponent(req.params.encodedUrl);

    const blockedHosts = (process.env.BLOCKED_HOSTS || '').split(',').filter(Boolean);
    const blockedPrefixes = (process.env.BLOCKED_IP_PREFIXES || '').split(',').filter(Boolean);
    if (!isSafeExternalUrl(targetUrl, blockedHosts, blockedPrefixes)) {
      return res.status(400).send('无效或不安全的 URL');
    }

    log(`代理请求: ${targetUrl}`);

    const maxRetries = config.maxRetries;
    let retries = 0;

    const parsedTarget = new URL(targetUrl);
    const isDouban = /(?:^|\.)douban(?:io)?\.com$/i.test(parsedTarget.hostname);
    const softErrorMode = req.headers['x-libretv-soft-error'] === '1' || req.query._soft === '1';
    const noCacheMode = req.headers['x-libretv-no-cache'] === '1' || req.query._nocache === '1';
    const isVodApi =
      /\/api\.php\/provide\/vod/i.test(targetUrl) || /[?&]ac=(?:list|videolist|detail)/i.test(targetUrl);
    const isImage =
      /(?:^|\.)doubanio\.com$/i.test(parsedTarget.hostname) ||
      /\.(?:jpg|jpeg|png|gif|webp|bmp|tiff|svg|avif|heic|ico)(?:\?|$)/i.test(targetUrl);

    // 豆瓣数据接口默认缓存 1 天、VOD 采集接口在 Redis 下默认缓存 5 分钟，手动刷新除外
    const cacheNamespace = isDouban && !isImage ? 'douban' : isVodApi && !isImage ? 'vod' : null;
    const cacheTtlSec = cacheNamespace === 'douban' ? DOUBAN_PROXY_CACHE_TTL_SEC : VOD_PROXY_CACHE_TTL_SEC;
    if (cacheNamespace && !noCacheMode) {
      const cached = await readProxyCache(cacheNamespace, targetUrl);
      if (cached) {
        res.status(200);
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('Cache-Control', `public, max-age=${cacheTtlSec}`);
        res.setHeader('X-Proxy-Cache', 'HIT');
        return res.send(cached.body);
      }
    }

    const upstreamReferer = isDouban ? 'https://movie.douban.com/' : `${parsedTarget.origin}/`;
    const upstreamAccept = isImage
      ? 'image/avif,image/webp,image/apng,image/jpeg,image/*,*/*;q=0.8'
      : isDouban || isVodApi
        ? 'application/json, text/plain, */*'
        : '*/*';

    const NON_RETRYABLE_CODES = new Set([
      'ENOTFOUND',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    ]);

    const makeRequest = async () => {
      try {
        const upstreamHeaders = {
          'User-Agent': config.userAgent,
          Accept: upstreamAccept,
          'Accept-Language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9,en;q=0.8',
        };
        if (!isVodApi || isDouban) {
          upstreamHeaders.Referer = upstreamReferer;
        }
        if (!isImage && !isDouban && req.headers.range) {
          upstreamHeaders.Range = req.headers.range;
        }
        let resUpstream = await fetch(targetUrl, {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(config.timeout),
          headers: upstreamHeaders,
        });
        if (resUpstream.status === 403 && isVodApi) {
          const retryRes = await fetch(targetUrl, {
            method: 'GET',
            redirect: 'follow',
            signal: AbortSignal.timeout(config.timeout),
            headers: {
              'User-Agent': config.userAgent,
              Referer: upstreamReferer,
              Accept: '*/*',
              'Accept-Language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9,en;q=0.8',
            },
          });
          if (retryRes.ok || retryRes.status !== 403) {
            resUpstream = retryRes;
          }
        }
        return resUpstream;
      } catch (error) {
        const causeCode = error?.cause?.code || error?.code || '';
        if (retries < maxRetries && !NON_RETRYABLE_CODES.has(causeCode)) {
          retries++;
          log(`重试请求 (${retries}/${maxRetries}): ${targetUrl}`);
          return makeRequest();
        }
        throw error;
      }
    };

    const response = await makeRequest();

    if (softErrorMode && !response.ok && response.status !== 206) {
      return res.status(200).set('Cache-Control', 'no-store').json({
        code: 0,
        list: [],
        _proxyError: {
          status: response.status,
          message: `上游返回 HTTP ${response.status}`,
        },
      });
    }

    const configuredFilteredHeaders = (
      process.env.FILTERED_HEADERS ||
      'content-security-policy,cookie,set-cookie,x-frame-options,access-control-allow-origin'
    )
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    // Node native fetch 自动解压响应流，必须始终剥离编码与分块头，防止浏览器触发 ERR_CONTENT_DECODING_FAILED
    const sensitiveHeaders = new Set([
      ...configuredFilteredHeaders,
      'content-encoding',
      'content-length',
      'transfer-encoding',
      'connection',
      'keep-alive',
    ]);
    const upstreamContentType = (response.headers.get('content-type') || '').toLowerCase();
    const treatAsImageOrDouban = isImage || isDouban || upstreamContentType.startsWith('image/');
    if (treatAsImageOrDouban) {
      sensitiveHeaders.add('content-range');
      sensitiveHeaders.add('accept-ranges');
    }

    const outStatus = treatAsImageOrDouban && response.status === 206 ? 200 : response.status;
    res.status(outStatus);
    response.headers.forEach((value, key) => {
      if (!sensitiveHeaders.has(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });
    if (treatAsImageOrDouban) {
      res.setHeader('Accept-Ranges', 'none');
      if (outStatus === 200) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
    }

    if (cacheNamespace && outStatus === 200) {
      const bodyText = await response.text();
      await writeProxyCache(
        cacheNamespace,
        targetUrl,
        bodyText,
        response.headers.get('content-type') || 'application/json; charset=utf-8',
        cacheTtlSec
      );
      res.setHeader('Cache-Control', `public, max-age=${cacheTtlSec}`);
      res.setHeader('X-Proxy-Cache', noCacheMode ? 'BYPASS' : 'MISS');
      return res.send(bodyText);
    }

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body);
      nodeStream.on('error', (err) => {
        log('代理流读取异常:', err.message);
        if (!res.headersSent) res.status(502).end('上游响应流中断');
        else res.end();
      });
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    const cause = error?.cause;
    const code = cause?.code || error?.code || '';
    let hostLabel = '';
    try {
      hostLabel = targetUrl ? new URL(targetUrl).hostname : '';
    } catch {
      hostLabel = '';
    }
    let detail = cause?.message || error?.message || '上游请求失败';
    let normalizedCode = code || 'UPSTREAM_FETCH_FAILED';
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT') {
      normalizedCode = 'TIMEOUT';
      detail = `上游连接超时 (${config.timeout}ms)`;
    } else if (code === 'ENOTFOUND') {
      detail = `上游域名无法解析 (${cause?.hostname || hostLabel})`;
    } else if (code === 'ECONNREFUSED') {
      detail = `上游拒绝连接 (${hostLabel})`;
    } else if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
      detail = `上游连接中断 (${hostLabel})`;
    } else if (code && code.includes('CERT')) {
      detail = `上游 HTTPS 证书异常 (${code})`;
    }
    log(`代理上游不可达 [${normalizedCode}]: ${detail} | 目标URL: ${targetUrl}`);
    if (!res.headersSent) {
      if (req.headers['x-libretv-soft-error'] === '1' || req.query._soft === '1') {
        return res.status(200).set('Cache-Control', 'no-store').json({
          code: 0,
          list: [],
          _proxyError: {
            status: normalizedCode === 'TIMEOUT' ? 504 : 502,
            code: normalizedCode,
            message: detail,
          },
        });
      }
      res.status(normalizedCode === 'TIMEOUT' ? 504 : 502).json({
        success: false,
        code: normalizedCode,
        error: detail,
      });
    }
  }
});

// Block direct static access to sensitive directories and server/config files
app.use(['/data', '/migrations', '/lib', '/.env', '/wrangler.toml', '/wrangler.toml.example', '/sources.example.json', '/sources.json', '/worker.js'], (req, res) => {
  res.status(404).send('页面未找到');
});

app.use(
  express.static(path.join(__dirname), {
    maxAge: config.cacheMaxAge,
    dotfiles: 'deny',
    setHeaders(res, filePath) {
      const rel = path.relative(__dirname, filePath).replace(/\\/g, '/');
      if (
        rel.startsWith('js/') ||
        rel.startsWith('css/') ||
        rel.endsWith('.html') ||
        rel === 'service-worker.js' ||
        rel === 'manifest.json'
      ) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
  })
);

app.use((err, req, res, next) => {
  console.error('服务器错误:', err);
  res.status(500).send('服务器内部错误');
});

app.use((req, res) => {
  res.status(404).send('页面未找到');
});

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`LibreTV 服务器运行在 http://localhost:${config.port}`);
  console.log(`管理后台地址: http://localhost:${config.port}/admin.html`);

  // Background automatic source health-check loop (respects configured interval, failure threshold >=3 -> disable 1 day)
  const triggerScheduledSweep = async () => {
    try {
      const db = await dbPromise;
      const res = await runSourceHealthCheckSweep(db, redisKv, { force: false });
      if (res && !res.skipped) {
        console.log(
          `[HealthCheck] 巡检完成: 共 ${res.checked} 个，正常 ${res.passed}，失败 ${res.failed}，自动禁用 ${res.autoDisabled}，自动恢复 ${res.recovered}`
        );
      }
    } catch (err) {
      if (config.debug) {
        console.error('[HealthCheck] 后台巡检异常:', err);
      }
    }
  };

  // Run initial check 20s after boot if interval elapsed, then check every 60s
  const bootTimer = setTimeout(triggerScheduledSweep, 20 * 1000);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();

  const pollTimer = setInterval(triggerScheduledSweep, 60 * 1000);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
});

// Graceful container shutdown: close HTTP server, Redis & SQLite cleanly
async function shutdown(signal) {
  console.log(`[Server] 收到 ${signal} 信号，正在优雅退出...`);
  server.close(async () => {
    try {
      if (redisKv) await redisKv.close();
    } catch {
      // ignore
    }
    try {
      const db = await dbPromise;
      if (db && typeof db.close === 'function') db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  const forceTimer = setTimeout(() => process.exit(1), 8000);
  if (typeof forceTimer.unref === 'function') forceTimer.unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
