/**
 * 代理请求鉴权模块
 * 代理路由 /proxy/* 已改为由服务端校验 HttpOnly 登录会话 Cookie，
 * 不再在 localStorage 中存储或拼接任何密码哈希。
 */

async function addAuthToProxyUrl(url) {
  return url;
}

function clearAuthCache() {
  // Session cookies are cleared via /api/auth/logout on the server
}

window.ProxyAuth = {
  addAuthToProxyUrl,
  clearAuthCache,
};
