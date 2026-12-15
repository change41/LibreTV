// 身份验证兼容层：所有认证统一交由后端会话 (/api/auth/*) 与 js/auth-client.js 管理

function isPasswordProtected() {
  return true;
}

function isPasswordRequired() {
  return Boolean(window.LibreAuth && window.LibreAuth.needsSetup());
}

function isPasswordVerified() {
  return Boolean(window.LibreAuth && window.LibreAuth.isAuthenticated());
}

function ensurePasswordProtection() {
  if (!isPasswordVerified()) {
    if (window.LibreAuth) {
      window.LibreAuth.showAuthModal(window.LibreAuth.needsSetup() ? 'setup' : 'login');
    }
    throw new Error('Authentication required');
  }
  return true;
}

function showPasswordModal() {
  if (window.LibreAuth) {
    window.LibreAuth.showAuthModal(window.LibreAuth.needsSetup() ? 'setup' : 'login');
  }
}

function hidePasswordModal() {
  if (window.LibreAuth) {
    window.LibreAuth.hideAuthModal();
  }
}

async function sha256(message) {
  if (window.crypto && crypto.subtle && crypto.subtle.digest) {
    const msgBuffer = new TextEncoder().encode(message);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  if (typeof window._jsSha256 === 'function') {
    return window._jsSha256(message);
  }
  throw new Error('No SHA-256 implementation available.');
}

window.isPasswordProtected = isPasswordProtected;
window.isPasswordRequired = isPasswordRequired;
window.isPasswordVerified = isPasswordVerified;
window.ensurePasswordProtection = ensurePasswordProtection;
window.showPasswordModal = showPasswordModal;
window.hidePasswordModal = hidePasswordModal;
window.sha256 = sha256;