/**
 * Shared Edge Proxy Handler for both Cloudflare Pages Functions & Cloudflare Workers
 * - Validates D1 session cookie / Bearer token (with optional legacy PASSWORD fallback)
 * - Enforces SSRF protection via isSafeExternalUrl
 * - Fixes Douban 418 anti-hotlink & 206 Partial Content issues by stripping Range headers
 *   for image/Douban assets, sending proper Referer + Accept headers, and normalizing responses to 200 OK
 * - Rewrites M3U8 playlists and streams binary segments cleanly
 */

import { extractSessionToken } from './auth.mjs';
import { getSessionUser } from './admin-service.mjs';
import { isSafeExternalUrl } from './policy-engine.mjs';

const IMAGE_FILE_EXTENSIONS = [
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.svg', '.avif', '.heic', '.ico',
];
const MEDIA_FILE_EXTENSIONS = [
  '.mp4', '.webm', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.f4v', '.m4v', '.3gp', '.3g2', '.ts', '.mts', '.m2ts', '.m4s', '.key',
  '.mp3', '.wav', '.ogg', '.aac', '.m4a', '.flac', '.wma', '.alac', '.aiff', '.opus',
  ...IMAGE_FILE_EXTENSIONS,
];
const MEDIA_CONTENT_TYPES = ['video/', 'audio/', 'image/', 'application/octet-stream'];

export function isDoubanUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return /(?:^|\.)douban(?:io)?\.com$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isImageResource(urlString, contentType = '') {
  if (contentType && contentType.toLowerCase().startsWith('image/')) {
    return true;
  }
  const lower = String(urlString || '').toLowerCase();
  for (const ext of IMAGE_FILE_EXTENSIONS) {
    if (lower.endsWith(ext) || lower.includes(`${ext}?`)) {
      return true;
    }
  }
  try {
    const parsed = new URL(urlString);
    if (/(?:^|\.)doubanio\.com$/i.test(parsed.hostname)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function isMediaFile(url, contentType = '') {
  if (contentType) {
    for (const mediaType of MEDIA_CONTENT_TYPES) {
      if (contentType.toLowerCase().startsWith(mediaType)) {
        return true;
      }
    }
  }
  if (isImageResource(url, contentType)) return true;
  const urlLower = String(url || '').toLowerCase();
  for (const ext of MEDIA_FILE_EXTENSIONS) {
    if (urlLower.endsWith(ext) || urlLower.includes(`${ext}?`)) {
      return true;
    }
  }
  return false;
}

export function handleProxyOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',
    },
  });
}

async function validateProxyAuth(req, bindings) {
  if (bindings && bindings.DB) {
    const { token } = extractSessionToken(req.headers);
    if (token) {
      const user = await getSessionUser(bindings.DB, token);
      if (user) return true;
    }
  }

  const reqUrl = new URL(req.url);
  const authHash = reqUrl.searchParams.get('auth');
  const timestamp = reqUrl.searchParams.get('t');
  const serverPassword = bindings?.PASSWORD;
  if (serverPassword && authHash) {
    try {
      const data = new TextEncoder().encode(serverPassword);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      const serverPasswordHash = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      if (authHash === serverPasswordHash) {
        if (!timestamp || Date.now() - parseInt(timestamp, 10) <= 10 * 60 * 1000) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function isVodApiUrl(urlString) {
  const s = String(urlString || '');
  return /\/api\.php\/provide\/vod/i.test(s) || /[?&]ac=(?:list|videolist|detail)/i.test(s);
}

export function buildProxyUpstreamHeaders(
  targetUrl,
  incomingHeaders,
  userAgent,
  { allowRange = true, includeReferer = true, acceptOverride = '' } = {}
) {
  const parsed = new URL(targetUrl);
  const douban = isDoubanUrl(targetUrl);
  const image = isImageResource(targetUrl);
  const vodApi = isVodApiUrl(targetUrl);
  const referer = douban ? 'https://movie.douban.com/' : `${parsed.origin}/`;

  const accept =
    acceptOverride ||
    (image
      ? 'image/avif,image/webp,image/apng,image/jpeg,image/*,*/*;q=0.8'
      : douban || vodApi
        ? 'application/json, text/plain, */*'
        : '*/*');

  const headers = new Headers({
    'User-Agent': userAgent,
    Accept: accept,
    'Accept-Language': (incomingHeaders?.get?.('Accept-Language')) || 'zh-CN,zh;q=0.9,en;q=0.8',
  });

  if (includeReferer || douban) {
    headers.set('Referer', referer);
  }

  // Strictly block Range forwarding for images & Douban assets to prevent 206 Partial Content issues
  if (allowRange && !image && !douban) {
    const rangeHeader = incomingHeaders?.get?.('Range');
    if (rangeHeader) {
      headers.set('Range', rangeHeader);
    }
  }
  return headers;
}

export async function handleProxyRequest(request, env = {}, waitUntilFn = null) {
  if (request.method === 'OPTIONS') {
    return handleProxyOptions();
  }

  const safeWaitUntil = typeof waitUntilFn === 'function' ? waitUntilFn : () => {};
  const url = new URL(request.url);

  const isValidAuth = await validateProxyAuth(request, env);
  if (!isValidAuth) {
    return new Response(
      JSON.stringify({
        success: false,
        error: '代理访问未授权：请先登录账号',
      }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  const DEBUG_ENABLED = env.DEBUG === 'true';
  const CACHE_TTL = parseInt(env.CACHE_TTL || '86400', 10);
  const MAX_RECURSION = parseInt(env.MAX_RECURSION || '5', 10);
  let USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  ];
  try {
    if (env.USER_AGENTS_JSON) {
      const parsedAgents = JSON.parse(env.USER_AGENTS_JSON);
      if (Array.isArray(parsedAgents) && parsedAgents.length > 0) {
        USER_AGENTS = parsedAgents;
      }
    }
  } catch {
    // Use default UA
  }

  function logDebug(message) {
    if (DEBUG_ENABLED) console.log(`[Proxy] ${message}`);
  }

  function getRandomUserAgent() {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  }

  function getTargetUrlFromPath(pathname) {
    const encodedUrl = pathname.replace(/^\/proxy\//, '');
    if (!encodedUrl) return null;
    try {
      let decodedUrl = decodeURIComponent(encodedUrl);
      if (!decodedUrl.match(/^https?:\/\//i)) {
        if (encodedUrl.match(/^https?:\/\//i)) {
          decodedUrl = encodedUrl;
        } else {
          return null;
        }
      }
      return decodedUrl;
    } catch {
      return null;
    }
  }

  function createResponse(body, status = 200, headers = {}) {
    const responseHeaders = new Headers(headers);
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    responseHeaders.set('Access-Control-Allow-Headers', '*');
    return new Response(body, { status, headers: responseHeaders });
  }

  function createM3u8Response(content) {
    return createResponse(content, 200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': `public, max-age=${CACHE_TTL}`,
    });
  }

  function getBaseUrl(urlStr) {
    try {
      const parsedUrl = new URL(urlStr);
      if (!parsedUrl.pathname || parsedUrl.pathname === '/') {
        return `${parsedUrl.origin}/`;
      }
      const pathParts = parsedUrl.pathname.split('/');
      pathParts.pop();
      return `${parsedUrl.origin}${pathParts.join('/')}/`;
    } catch {
      const lastSlashIndex = urlStr.lastIndexOf('/');
      return lastSlashIndex > urlStr.indexOf('://') + 2 ? urlStr.substring(0, lastSlashIndex + 1) : urlStr + '/';
    }
  }

  function resolveUrl(baseUrl, relativeUrl) {
    if (relativeUrl.match(/^https?:\/\//i)) return relativeUrl;
    try {
      return new URL(relativeUrl, baseUrl).toString();
    } catch {
      if (relativeUrl.startsWith('/')) {
        const urlObj = new URL(baseUrl);
        return `${urlObj.origin}${relativeUrl}`;
      }
      return `${baseUrl.replace(/\/[^/]*$/, '/')}${relativeUrl}`;
    }
  }

  function rewriteUrlToProxy(targetUrl) {
    return `/proxy/${encodeURIComponent(targetUrl)}`;
  }

  const SOFT_ERROR_MODE =
    request.headers.get('x-libretv-soft-error') === '1' ||
    url.searchParams.get('_soft') === '1';

  const NO_CACHE_MODE =
    request.headers.get('x-libretv-no-cache') === '1' ||
    url.searchParams.get('_nocache') === '1';

  const edgeCache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  function buildEdgeCacheRequest(namespace, keyTarget) {
    if (!edgeCache) return null;
    const cacheUrl = new URL(`/__libretv_edge_cache/${namespace}`, url.origin);
    cacheUrl.searchParams.set('u', keyTarget);
    return new Request(cacheUrl.toString(), { method: 'GET' });
  }

  function createSoftErrorResponse(upstreamStatus, message) {
    return createResponse(
      JSON.stringify({
        code: 0,
        list: [],
        _proxyError: {
          status: upstreamStatus,
          message,
        },
      }),
      200,
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Proxy-Upstream-Status': String(upstreamStatus || 502),
      }
    );
  }

  async function fetchWithTimeout(targetUrl, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(targetUrl, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchContentWithType(targetUrl) {
    const vodApi = isVodApiUrl(targetUrl);
    const ua = getRandomUserAgent();
    // For VOD CMS APIs, try without forged Referer first; on 403 retry once with same-origin Referer
    const primaryHeaders = buildProxyUpstreamHeaders(targetUrl, request.headers, ua, {
      allowRange: false,
      includeReferer: !vodApi,
    });
    let response = await fetchWithTimeout(targetUrl, { headers: primaryHeaders, redirect: 'follow' });

    if (response.status === 403 && vodApi) {
      const retryHeaders = buildProxyUpstreamHeaders(targetUrl, request.headers, ua, {
        allowRange: false,
        includeReferer: true,
        acceptOverride: '*/*',
      });
      const retryResp = await fetchWithTimeout(targetUrl, { headers: retryHeaders, redirect: 'follow' });
      if (retryResp.ok || retryResp.status !== 403) {
        response = retryResp;
      }
    }

    const content = await response.text().catch(() => '');
    const contentType = response.headers.get('Content-Type') || '';
    return {
      ok: response.ok || response.status === 206,
      status: response.status,
      statusText: response.statusText || '',
      content,
      contentType,
      responseHeaders: response.headers,
    };
  }

  async function streamBinaryResponse(targetUrl) {
    const imageOrDouban = isImageResource(targetUrl) || isDoubanUrl(targetUrl);
    const imgCacheReq = imageOrDouban ? buildEdgeCacheRequest('img', targetUrl) : null;

    if (edgeCache && imgCacheReq && !NO_CACHE_MODE) {
      try {
        const cachedImg = await edgeCache.match(imgCacheReq);
        if (cachedImg && cachedImg.ok) {
          const hitHeaders = new Headers(cachedImg.headers);
          hitHeaders.set('X-Proxy-Cache', 'HIT');
          return createResponse(cachedImg.body, 200, hitHeaders);
        }
      } catch {
        // ignore Cache API error
      }
    }

    const headers = buildProxyUpstreamHeaders(targetUrl, request.headers, getRandomUserAgent(), {
      allowRange: !imageOrDouban,
    });
    let upstream = await fetch(targetUrl, { headers, redirect: 'follow' });

    // If an image or Douban asset unexpectedly returned 206, re-fetch cleanly without any range headers
    if (imageOrDouban && upstream.status === 206) {
      const retryHeaders = buildProxyUpstreamHeaders(targetUrl, null, getRandomUserAgent(), {
        allowRange: false,
      });
      retryHeaders.set('Cache-Control', 'no-cache');
      const retryResp = await fetch(targetUrl, { headers: retryHeaders, redirect: 'follow' });
      if (retryResp.ok) {
        upstream = retryResp;
      }
    }

    if (!upstream.ok && upstream.status !== 206) {
      return createResponse(`上游媒体源返回错误: HTTP ${upstream.status}`, upstream.status);
    }

    const finalHeaders = new Headers();
    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    const treatAsImage = imageOrDouban || contentType.startsWith('image/');

    if (treatAsImage) {
      // Never return 206 / Content-Range for images; force complete 200 OK & disable browser byte-range probing
      const passthrough = ['content-type', 'etag', 'last-modified'];
      for (const h of passthrough) {
        const v = upstream.headers.get(h);
        if (v) finalHeaders.set(h, v);
      }
      finalHeaders.set('Accept-Ranges', 'none');
      const bodyBuf = await upstream.arrayBuffer();
      const imageTtl = Math.max(86400, Number.isFinite(CACHE_TTL) ? CACHE_TTL : 86400);
      finalHeaders.set('Content-Length', String(bodyBuf.byteLength));
      finalHeaders.set('Cache-Control', `public, max-age=${imageTtl}`);

      if (edgeCache && imgCacheReq) {
        try {
          const cacheResp = new Response(bodyBuf.slice(0), {
            status: 200,
            headers: new Headers(finalHeaders),
          });
          safeWaitUntil(edgeCache.put(imgCacheReq, cacheResp).catch(() => {}));
        } catch {
          // ignore Cache API put error
        }
      }

      finalHeaders.set('X-Proxy-Cache', NO_CACHE_MODE ? 'BYPASS' : 'MISS');
      return createResponse(bodyBuf, 200, finalHeaders);
    }

    const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
    for (const h of passthrough) {
      const v = upstream.headers.get(h);
      if (v) finalHeaders.set(h, v);
    }
    if (upstream.status === 206) {
      finalHeaders.set('Cache-Control', 'no-store');
    } else {
      finalHeaders.set('Cache-Control', `public, max-age=${CACHE_TTL}`);
    }
    return createResponse(upstream.body, upstream.status, finalHeaders);
  }

  function isM3u8Content(content, contentType) {
    if (
      contentType &&
      (contentType.includes('application/vnd.apple.mpegurl') ||
        contentType.includes('application/x-mpegurl') ||
        contentType.includes('audio/mpegurl'))
    ) {
      return true;
    }
    return Boolean(content && typeof content === 'string' && content.trim().startsWith('#EXTM3U'));
  }

  function processKeyLine(line, baseUrl) {
    return line.replace(/URI="([^"]+)"/, (_match, uri) => `URI="${rewriteUrlToProxy(resolveUrl(baseUrl, uri))}"`);
  }

  function processMapLine(line, baseUrl) {
    return line.replace(/URI="([^"]+)"/, (_match, uri) => `URI="${rewriteUrlToProxy(resolveUrl(baseUrl, uri))}"`);
  }

  function processMediaPlaylist(playlistUrl, content) {
    const baseUrl = getBaseUrl(playlistUrl);
    const lines = content.split('\n');
    const output = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line && i === lines.length - 1) {
        output.push(line);
        continue;
      }
      if (!line) continue;
      if (line.startsWith('#EXT-X-KEY')) {
        output.push(processKeyLine(line, baseUrl));
        continue;
      }
      if (line.startsWith('#EXT-X-MAP')) {
        output.push(processMapLine(line, baseUrl));
        continue;
      }
      if (line.startsWith('#EXTINF')) {
        output.push(line);
        continue;
      }
      if (!line.startsWith('#')) {
        output.push(rewriteUrlToProxy(resolveUrl(baseUrl, line)));
        continue;
      }
      output.push(line);
    }
    return output.join('\n');
  }

  async function processM3u8Content(targetUrl, content, recursionDepth = 0) {
    if (content.includes('#EXT-X-STREAM-INF') || content.includes('#EXT-X-MEDIA:')) {
      return await processMasterPlaylist(targetUrl, content, recursionDepth);
    }
    return processMediaPlaylist(targetUrl, content);
  }

  async function processMasterPlaylist(playlistUrl, content, recursionDepth) {
    if (recursionDepth > MAX_RECURSION) {
      throw new Error(`处理主列表时递归层数过多 (${MAX_RECURSION}): ${playlistUrl}`);
    }

    const baseUrl = getBaseUrl(playlistUrl);
    const lines = content.split('\n');
    let highestBandwidth = -1;
    let bestVariantUrl = '';

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const bandwidthMatch = lines[i].match(/BANDWIDTH=(\d+)/);
        const currentBandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
        let variantUriLine = '';
        for (let j = i + 1; j < lines.length; j++) {
          const line = lines[j].trim();
          if (line && !line.startsWith('#')) {
            variantUriLine = line;
            i = j;
            break;
          }
        }
        if (variantUriLine && currentBandwidth >= highestBandwidth) {
          highestBandwidth = currentBandwidth;
          bestVariantUrl = resolveUrl(baseUrl, variantUriLine);
        }
      }
    }

    if (!bestVariantUrl) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line && !line.startsWith('#') && (line.endsWith('.m3u8') || line.includes('.m3u8?'))) {
          bestVariantUrl = resolveUrl(baseUrl, line);
          break;
        }
      }
    }

    if (!bestVariantUrl) {
      return processMediaPlaylist(playlistUrl, content);
    }

    const variantCacheReq = buildEdgeCacheRequest('m3u8', bestVariantUrl);
    if (edgeCache && variantCacheReq && !NO_CACHE_MODE) {
      try {
        const cachedResp = await edgeCache.match(variantCacheReq);
        if (cachedResp && cachedResp.ok) {
          return await cachedResp.text();
        }
      } catch {
        // ignore Cache API error
      }
    }

    const variantRes = await fetchContentWithType(bestVariantUrl);
    if (!variantRes.ok) {
      throw new Error(`HTTP ${variantRes.status} (${variantRes.statusText})`);
    }
    const { content: variantContent, contentType: variantContentType } = variantRes;
    if (!isM3u8Content(variantContent, variantContentType)) {
      return processMediaPlaylist(bestVariantUrl, variantContent);
    }

    const processedVariant = await processM3u8Content(bestVariantUrl, variantContent, recursionDepth + 1);
    if (edgeCache && variantCacheReq) {
      try {
        const ttl = Math.max(60, Number.isFinite(CACHE_TTL) ? CACHE_TTL : 86400);
        const cacheResp = new Response(processedVariant, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': `public, max-age=${ttl}`,
          },
        });
        safeWaitUntil(edgeCache.put(variantCacheReq, cacheResp).catch(() => {}));
      } catch {
        // ignore Cache API put error
      }
    }
    return processedVariant;
  }

  try {
    const targetUrl = getTargetUrlFromPath(url.pathname);
    if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
      return createResponse('无效或不安全的代理目标 URL', 400);
    }

    logDebug(`收到代理请求: ${targetUrl}`);

    if (isMediaFile(targetUrl, '')) {
      return await streamBinaryResponse(targetUrl);
    }

    const rawCacheReq = buildEdgeCacheRequest('raw', targetUrl);

    if (edgeCache && rawCacheReq && !NO_CACHE_MODE) {
      try {
        const cachedResp = await edgeCache.match(rawCacheReq);
        if (cachedResp && cachedResp.ok) {
          const content = await cachedResp.text();
          const contentType = cachedResp.headers.get('content-type') || '';
          if (isM3u8Content(content, contentType)) {
            const processedM3u8 = await processM3u8Content(targetUrl, content, 0);
            return createM3u8Response(processedM3u8);
          }
          const cleanHeaders = new Headers();
          if (contentType) cleanHeaders.set('Content-Type', contentType);
          const cc = cachedResp.headers.get('cache-control');
          if (cc) cleanHeaders.set('Cache-Control', cc);
          cleanHeaders.set('Accept-Ranges', 'none');
          cleanHeaders.set('X-Proxy-Cache', 'HIT');
          return createResponse(content, 200, cleanHeaders);
        }
      } catch {
        // fall through to upstream fetch
      }
    }

    const upstreamResult = await fetchContentWithType(targetUrl);
    if (!upstreamResult.ok) {
      const errMsg = `上游返回 HTTP ${upstreamResult.status}${upstreamResult.statusText ? ` ${upstreamResult.statusText}` : ''}`;
      logDebug(`上游非正常状态 (${upstreamResult.status}): ${targetUrl}`);
      if (SOFT_ERROR_MODE) {
        return createSoftErrorResponse(upstreamResult.status, errMsg);
      }
      return createResponse(errMsg, upstreamResult.status >= 400 ? upstreamResult.status : 502, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Proxy-Upstream-Status': String(upstreamResult.status),
      });
    }

    const { content, contentType, status } = upstreamResult;
    // 豆瓣数据默认至少缓存 1 天（86400 秒），VOD 采集站维持短缓存，手动刷新会绕过读取并回写新缓存
    const effectiveCacheTtl = isDoubanUrl(targetUrl)
      ? Math.max(86400, Number.isFinite(CACHE_TTL) ? CACHE_TTL : 86400)
      : Math.max(60, isVodApiUrl(targetUrl) ? Math.min(CACHE_TTL, 300) : CACHE_TTL);

    // Cache complete 200 OK responses in Cloudflare free Edge Cache (caches.default) instead of KV
    if (edgeCache && rawCacheReq && status === 200) {
      try {
        const cacheHeaders = new Headers();
        cacheHeaders.set('Content-Type', contentType || 'text/plain; charset=utf-8');
        cacheHeaders.set('Cache-Control', `public, max-age=${effectiveCacheTtl}`);
        const cacheResp = new Response(content, { status: 200, headers: cacheHeaders });
        safeWaitUntil(edgeCache.put(rawCacheReq, cacheResp).catch(() => {}));
      } catch {
        // ignore Cache API put error
      }
    }

    if (isM3u8Content(content, contentType)) {
      const processedM3u8 = await processM3u8Content(targetUrl, content, 0);
      return createM3u8Response(processedM3u8);
    }

    const finalHeaders = new Headers();
    if (contentType) finalHeaders.set('Content-Type', contentType);
    finalHeaders.set('Cache-Control', status === 200 ? `public, max-age=${effectiveCacheTtl}` : 'no-store');
    finalHeaders.set('Accept-Ranges', 'none');
    finalHeaders.set('X-Proxy-Cache', NO_CACHE_MODE ? 'BYPASS' : 'MISS');
    return createResponse(content, 200, finalHeaders);
  } catch (error) {
    const isTimeout = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    const status = isTimeout ? 504 : 502;
    const msg = isTimeout ? '上游请求超时' : `代理请求失败: ${error?.message || '上游不可达'}`;
    logDebug(`处理代理请求异常: ${msg}`);
    if (SOFT_ERROR_MODE) {
      return createSoftErrorResponse(status, msg);
    }
    return createResponse(msg, status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  }
}
