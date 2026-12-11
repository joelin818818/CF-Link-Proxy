/**
 * CF-Link-Proxy 主处理入口
 * 文件：functions/[[path]].js
 *
 * 命名说明：[[path]] 是 Cloudflare Pages 的通配符路由约定，
 * 匹配任意深度路径（当前实现也用它处理根路径 /）。
 *
 * 本文件负责：
 * 1. 密码登录（Pages Secret：ACCESS_PASSWORD）
 * 2. 首页 UI 与分享链接生成
 * 3. 30 天有效的分享链接与中转页
 * 4. 已登录代理（GET / HEAD / POST）
 * 5. 未登录分享链接代理（仅 GET / HEAD）
 */

const COOKIE_AUTH = 'cfp_auth';
const COOKIE_THEME = 'theme';
const AUTH_DAYS = 365;
const RENEW_THRESHOLD_DAYS = 90;
const SHARE_DAYS = 30;
const SHARE_SIG_BYTES = 7;
const DAY = 86400;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_WINDOW_SECONDS = 60;

const specialCases = {
  "*": {
    "Origin": "DELETE",
    "Referer": "DELETE"
  }
};

const QQ_SIGN_API = 'https://im.qq.com/http2rpc/gotrpc/noauth/trpc.qqntv2.urlsign.UrlSign/GetSign';
const QQ_SIGN_HOSTS = new Set(['qqdl.gtimg.cn', 'qqpatch.gtimg.cn', 'fqddl.gtimg.cn']);

const encoder = new TextEncoder();

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.bootcdn.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY'
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': '*',
  'Access-Control-Max-Age': '86400'
};

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(value) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

const secretCache = new Map();
const hmacKeyCache = new Map();
const htmlCache = new Map();
const loginAttempts = new Map();

async function derivedSecret(prefix, password) {
  const cacheKey = prefix + password;
  let value = secretCache.get(cacheKey);
  if (!value) {
    value = await sha256Hex(prefix + password);
    secretCache.set(cacheKey, value);
  }
  return value;
}

async function hmac(secret, data, bytes = 32) {
  let key = hmacKeyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey(
      'raw', encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign']
    );
    hmacKeyCache.set(secret, key);
  }
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data))).slice(0, bytes));
}

async function getAuthSecret(env) {
  if (env.AUTH_SECRET) return env.AUTH_SECRET;
  if (!env.ACCESS_PASSWORD) throw new Error('MISSING_ACCESS_PASSWORD');
  return await derivedSecret('auth:', env.ACCESS_PASSWORD);
}

async function getShareSecret(env) {
  if (env.SHARE_SECRET) return env.SHARE_SECRET;
  if (!env.ACCESS_PASSWORD) throw new Error('MISSING_ACCESS_PASSWORD');
  return await derivedSecret('share:', env.ACCESS_PASSWORD);
}

function parseCookies(header) {
  const result = new Map();
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    try { value = decodeURIComponent(value); } catch (e) { /* 解码失败时保留原值 */ }
    result.set(key, value);
  }
  return result;
}

function getTheme(request, cookies) {
  const parsed = cookies || parseCookies(request.headers.get('Cookie'));
  return parsed.get(COOKIE_THEME) === 'dark' ? 'dark' : 'light';
}

function authCookie(exp, signature, secure) {
  const parts = [
    COOKIE_AUTH + '=' + exp + '.' + signature,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + (AUTH_DAYS * DAY)
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

async function readAuth(request, env, cookies) {
  const result = { valid: false, cookieHeader: null };
  const parsed = cookies || parseCookies(request.headers.get('Cookie'));
  const raw = parsed.get(COOKIE_AUTH);
  if (!raw) return result;

  const parts = raw.split('.');
  if (parts.length !== 2) return result;
  const [expStr, signature] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowSec()) return result;

  let secret;
  try { secret = await getAuthSecret(env); } catch (e) { return result; }
  if (!constantTimeEqual(signature, await hmac(secret, expStr))) return result;

  result.valid = true;
  if (exp - nowSec() <= RENEW_THRESHOLD_DAYS * DAY) {
    const newExp = nowSec() + AUTH_DAYS * DAY;
    result.cookieHeader = authCookie(newExp, await hmac(secret, String(newExp)), request.url.startsWith('https://'));
  }
  return result;
}

function isBlockedIpv4(h) {
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.startsWith('::ffff:')) {
    const tail = h.slice(7);
    if (tail.includes('.')) return isBlockedIpv4(tail);
    const parts = tail.split(':');
    if (parts.length === 2) {
      const hi = parseInt(parts[0], 16);
      const lo = parseInt(parts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isBlockedIpv4((hi >> 8) + '.' + (hi & 255) + '.' + (lo >> 8) + '.' + (lo & 255));
      }
    }
  }
  if (h.includes(':')) {
    if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
    return false;
  }
  return isBlockedIpv4(h);
}

function normalizeTarget(input) {
  let target = String(input || '').trim();
  if (!target) return null;
  if (!/^https?:\/\//i.test(target)) target = 'https://' + target;
  try {
    const u = new URL(target);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (isBlockedHost(u.hostname)) return null;
    u.hash = '';
    return u.href;
  } catch (e) {
    return null;
  }
}

function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin || origin === 'null') return true;
  return origin === url.origin;
}

function loginKey(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || 'unknown';
}

function allowLoginAttempt(request) {
  const key = loginKey(request);
  const now = nowSec();
  if (loginAttempts.size > 1000) {
    for (const [k, v] of loginAttempts) if (v.until <= now) loginAttempts.delete(k);
  }
  const record = loginAttempts.get(key);
  if (!record || record.until <= now) {
    loginAttempts.set(key, { count: 1, until: now + LOGIN_WINDOW_SECONDS });
    return true;
  }
  if (record.count >= LOGIN_MAX_ATTEMPTS) return false;
  record.count++;
  return true;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function baseHeaders(extra = {}) {
  return { ...SECURITY_HEADERS, ...extra };
}

function htmlResponse(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: baseHeaders({ 'Content-Type': 'text/html; charset=utf-8', ...extra })
  });
}

function textResponse(text, status = 400, extra = {}) {
  return new Response(text, {
    status,
    headers: baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8', ...extra })
  });
}

function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: baseHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extra })
  });
}

function redirect(location, extra = {}) {
  return new Response(null, {
    status: 303,
    headers: baseHeaders({ Location: location, ...extra })
  });
}

const STYLES = `
  :root {
    --gradient-1: #3b82f6; --gradient-2: #8b5cf6; --gradient-3: #ec4899; --gradient-4: #f59e0b;
    --text-color: #334155; --card-bg: rgba(255, 255, 255, 0.7);
    --card-shadow: 0 20px 25px -5px rgba(0,0,0,.1), 0 8px 10px -6px rgba(0,0,0,.1);
    --input-text: #1e293b; --footer-text: #64748b; --kbd-bg: #e2e8f0; --kbd-text: #475569;
    --button-bg: #3b82f6; --button-hover: #2563eb;
    --header-button-bg: rgba(255, 255, 255, 0.5);
    --header-button-text: #475569;
    --clear-btn-color: #94a3b8; --clear-btn-hover: #475569;
    --modal-bg: rgba(255, 255, 255, 0.95);
    --field-bg: rgba(255,255,255,.85); --field-border: rgba(148,163,184,.45);
  }
  html.dark {
    --gradient-1: #1e3a8a; --gradient-2: #5b21b6; --gradient-3: #9d174d; --gradient-4: #b45309;
    --text-color: #cbd5e1; --card-bg: rgba(30, 41, 59, 0.5);
    --card-shadow: 0 20px 25px -5px rgba(0,0,0,.2), 0 8px 10px -6px rgba(0,0,0,.2);
    --input-text: #f1f5f9; --footer-text: #94a3b8; --kbd-bg: #334155; --kbd-text: #e2e8f0;
    --button-bg: #3b82f6; --button-hover: #60a5fa;
    --header-button-bg: rgba(30, 41, 59, 0.4);
    --header-button-text: #cbd5e1;
    --clear-btn-color: #64748b; --clear-btn-hover: #e2e8f0;
    --modal-bg: rgba(30, 41, 59, 0.95);
    --field-bg: rgba(15,23,42,.7); --field-border: rgba(148,163,184,.3);
  }
  *,:before,:after { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    color: var(--text-color);
    background: linear-gradient(-45deg, var(--gradient-1), var(--gradient-2), var(--gradient-3), var(--gradient-4));
    background-size: 400% 400%;
    animation: gradientBG 15s ease infinite;
    transition: color .3s ease;
  }
  @keyframes gradientBG {
    0% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } 100% { background-position: 0% 50%; }
  }
  .main-container { min-height: 100vh; display: flex; flex-direction: column; align-items: center; padding: 1rem; }
  .header, .footer { width: 100%; max-width: 80rem; padding: 1.5rem 1rem; z-index: 10;}
  .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: auto; }
  .header-actions { display: flex; align-items: center; gap: .5rem; }
  .header-actions form { margin: 0; }
  .content { display: flex; flex-direction: column; align-items: center; justify-content: center; margin: auto 0; text-align: center; width: 100%;}
  .footer { margin-top: auto; text-align: center; font-size: .875rem; color: var(--footer-text); }
  .header-btn {
    display: flex; align-items: center; gap: .5rem; padding: .5rem 1rem; border-radius: 9999px;
    font-size: .875rem; font-weight: 500; text-decoration: none; border: none; background: none;
    background-color: var(--header-button-bg); color: var(--header-button-text);
    box-shadow: 0 1px 3px 0 rgba(0,0,0,.1), 0 1px 2px -1px rgba(0,0,0,.1);
    transition: all .2s ease; cursor: pointer;
    -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
  }
  .header-btn:hover { box-shadow: 0 4px 6px -1px rgba(0,0,0,.1), 0 2px 4px -2px rgba(0,0,0,.1); }
  .title {
    font-size: clamp(2.8rem, 8vw, 4.5rem); font-weight: 900; margin-bottom: 2.5rem; color: #fff;
    text-shadow: 0 2px 10px rgba(0,0,0,0.2);
    opacity: 0; transform: translateY(-20px); animation: fadeInDown .5s .1s ease-out forwards;
  }
  .form-container {
    width: 100%; max-width: 48rem; opacity: 0; transform: translateY(-20px);
    animation: fadeInDown .5s .2s ease-out forwards;
    background-color: var(--card-bg); border-radius: 9999px;
    box-shadow: var(--card-shadow); display: flex; overflow: hidden;
    -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
    align-items: center;
  }
  #url-input { flex: 1 1 0%; border: none; outline: none; background: transparent; font-size: 1rem; padding: 1rem 1.5rem; color: var(--input-text); min-width: 0; }
  #url-input::placeholder { color: #9ca3af; }
  .icon-btn {
    background: none; border: none; cursor: pointer; padding: 0 .75rem;
    color: var(--clear-btn-color); display: none; align-items: center; justify-content: center;
    transition: color .2s ease; flex-shrink: 0;
  }
  .icon-btn:hover { color: var(--clear-btn-hover); }
  .action-group {
    display: flex; align-items: center; gap: .25rem; flex-shrink: 0;
    background: rgba(255,255,255,.26); border: 1px solid rgba(255,255,255,.38);
    border-radius: 9999px; padding: .25rem; margin: .25rem;
  }
  .action-btn {
    border: 0; background: transparent; color: #fff; cursor: pointer;
    padding: .75rem 1.1rem; font-size: .9rem; font-weight: 500;
    display: flex; align-items: center; gap: .45rem; border-radius: 9999px;
    transition: background-color .2s ease;
  }
  .action-btn:hover:not(:disabled) { background: rgba(255,255,255,.16); }
  .action-btn:focus-visible { outline: 1px solid rgba(255,255,255,.85); outline-offset: 2px; }
  #share-btn { background: #2563eb; }
  #access-button { background: #3b82f6; }
  #share-btn:hover:not(:disabled) { background: #1d4ed8; }
  #access-button:hover:not(:disabled) { background: #2563eb; }
  html.dark #share-btn { background: #1d4ed8; }
  html.dark #access-button { background: #2563eb; }
  html.dark #share-btn:hover:not(:disabled) { background: #1e40af; }
  html.dark #access-button:hover:not(:disabled) { background: #1d4ed8; }
  .login-submit { background: var(--button-bg); }
  .login-submit:hover:not(:disabled) { background: var(--button-hover); }
  .icon { width: 1.2rem; height: 1.2rem; display: inline-block; fill: currentColor; vertical-align: middle; }
  #qr-modal {
    position: fixed; inset: 0; background: rgba(0,0,0,0.6); display: none;
    align-items: center; justify-content: center; z-index: 100; backdrop-filter: blur(4px);
  }
  .modal-content {
    background: var(--modal-bg); padding: 2rem; border-radius: 1.5rem;
    text-align: center; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
    max-width: 90vw; animation: scaleIn 0.3s ease-out;
  }
  @keyframes scaleIn { from { transform: scale(0.9); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  #qr-canvas { background: white; padding: 10px; border-radius: 8px; margin: 1rem 0; max-width: 100%; height: auto !important;}
  .share-url {
    word-break: break-all; font-size: .8rem; max-width: 320px; margin: 0 auto;
    background: var(--field-bg); border: 1px solid var(--field-border); border-radius: .75rem; padding: .75rem;
    color: var(--input-text); text-align: left;
  }
  .modal-close, .copy-btn {
    margin-top: 1rem; padding: .5rem 1.5rem; border: none; border-radius: 999px;
    background: var(--button-bg); color: white; cursor: pointer; font-weight: 500;
  }
  .copy-btn { background: #6366f1; margin-right: .5rem; }
  .qr-tip { font-size: 0.875rem; margin-top: .5rem; color: var(--footer-text); }
  .sun-icon, .moon-icon, #button-spinner { display: none; }
  html.dark .sun-icon { display: inline-block; } html.light .moon-icon { display: inline-block; }
  @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .spinner-icon { animation: spin 1s linear infinite; }
  kbd {
    background-color: var(--kbd-bg); color: var(--kbd-text); border-radius: .25rem;
    padding: .25rem .5rem; font-size: .75rem; margin: 0 .25rem; display: inline-block;
  }
  @keyframes fadeInDown { from { opacity: 0; transform: translateY(-20px); } to { opacity: 1; transform: translateY(0); } }
  .center-card {
    width: min(100%, 26rem); margin: auto; padding: 2.5rem; border-radius: 1.5rem;
    background: var(--card-bg); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
    box-shadow: var(--card-shadow); text-align: center;
  }
  .center-card h1 { color: #fff; margin: 0 0 1.5rem; font-size: 2rem; text-shadow: 0 2px 10px rgba(0,0,0,.2); }
  .big-spinner {
    width: 3.5rem; height: 3.5rem; border: 4px solid rgba(255,255,255,.35);
    border-top-color: #fff; border-radius: 50%; animation: spin .8s linear infinite; margin: 0 auto 1.5rem;
  }
  .toast {
    position: fixed; bottom: 2rem; left: 50%; transform: translateX(-50%);
    background: rgba(15,23,42,.9); color: #fff; padding: .6rem 1.2rem; border-radius: 999px;
    font-size: .875rem; opacity: 0; pointer-events: none; transition: opacity .2s ease; z-index: 200;
  }
  .toast.show { opacity: 1; }

  .login-form { width: 100%; max-width: 34rem; }
  .login-input {
    flex: 1 1 0%; border: none; outline: none; background: transparent;
    font-size: 1.5rem; letter-spacing: .28em; text-align: center;
    padding: 1rem 1.5rem; color: var(--input-text); min-width: 0;
  }
  .login-input::placeholder { color: #9ca3af; font-size: .95rem; letter-spacing: normal; }
  .login-error {
    min-height: 1.25rem; margin-top: 1rem;
    font-size: .8rem; color: rgba(255,255,255,.78);
  }
  @media (prefers-reduced-motion: reduce) { body { animation: none; } }
`;

function renderShell(theme, title, bodyContent, script, withQrious = false) {
  return `<!DOCTYPE html>
<html lang="zh-CN" class="${theme}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  ${withQrious ? '<script src="https://cdn.bootcdn.net/ajax/libs/qrious/4.0.2/qrious.min.js" integrity="sha384-Dr98ddmUw2QkdCarNQ+OL7xLty7cSxgR0T7v1tq4UErS/qLV0132sBYTolRAFuOV" crossorigin="anonymous" referrerpolicy="no-referrer"></script>' : ''}
  <style>${STYLES}</style>
</head>
<body>
${bodyContent}
${script ? '<script>' + script + '</script>' : ''}
</body>
</html>`;
}

function renderLogin(theme, error = '') {
  const cacheKey = 'login:' + theme + ':' + error;
  const cached = htmlCache.get(cacheKey);
  if (cached) return cached;
  const body = `
  <div class="main-container">
    <main class="content">
      <h1 class="title">CF-Link-Proxy</h1>
      <form class="login-form" method="post" action="/api/login">
        <div class="form-container">
          <input class="login-input" type="password" name="password" placeholder="访问密码" aria-label="访问密码" autocomplete="current-password" required autofocus>
          <div class="action-group">
            <button class="action-btn login-submit" type="submit">
              <span>登录</span>
              <svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M3 10a.75.75 0 01.75-.75h10.638L10.23 5.29a.75.75 0 111.04-1.08l5.5 5.25a.75.75 0 010 1.08l-5.5 5.25a.75.75 0 11-1.04-1.08l4.158-3.96H3.75A.75.75 0 013 10z" clip-rule="evenodd" /></svg>
            </button>
          </div>
        </div>
      </form>
      <div class="login-error">${escapeHtml(error)}</div>
    </main>
  </div>`;
  const html = renderShell(theme, '登录 - CF-Link-Proxy', body, '');
  htmlCache.set(cacheKey, html);
  return html;
}

function renderDenied(theme) {
  const body = `
  <div class="main-container">
    <main class="content">
      <div class="center-card">
        <h1>链接无效</h1>
        <p>该分享链接已过期、无效，或与目标地址不匹配。</p>
        <a class="header-btn" href="/" style="margin-top:1rem">返回首页</a>
      </div>
    </main>
  </div>`;
  return renderShell(theme, '链接无效 - CF-Link-Proxy', body, '');
}

function renderInterstitial(directPath, theme) {
  const safe = escapeHtml(directPath);
  const body = `
  <div class="main-container">
    <main class="content">
      <div class="center-card">
        <div class="big-spinner"></div>
        <h1 style="font-size:1.5rem">正在打开</h1>
        <p>正在通过 CF 网络中继请求，请稍候…</p>
        <a class="header-btn" href="${safe}" style="margin-top:1rem">立即打开</a>
      </div>
    </main>
  </div>`;
  const script = 'setTimeout(function(){ location.replace(' + JSON.stringify(directPath) + '); }, 600);';
  return renderShell(theme, '正在打开 - CF-Link-Proxy', body, script);
}

function renderHome(theme) {
  const cacheKey = 'home:' + theme;
  const cached = htmlCache.get(cacheKey);
  if (cached) return cached;
  const body = `
  <div class="main-container">
    <header class="header">
      <a href="https://github.com/joelin818818/CF-Link-Proxy" target="_blank" rel="noopener noreferrer" class="header-btn">
        <svg class="icon" role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.466-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297 24 5.67 18.627.297 12 .297z"/></svg>
        <span>GitHub</span>
      </a>
      <div class="header-actions">
      <button id="theme-toggle" class="header-btn" aria-label="切换主题">
        <svg class="icon sun-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3a.75.75 0 01.75.75v1.5a.75.75 0 01-1.5 0v-1.5A.75.75 0 0112 3zM7.06 7.06a.75.75 0 011.06 0l1.06 1.06a.75.75 0 01-1.06 1.06l-1.06-1.06a.75.75 0 010-1.06zM3 12a.75.75 0 01.75-.75h1.5a.75.75 0 010 1.5h-1.5A.75.75 0 013 12zm3.94 4.94a.75.75 0 011.06 0l1.06 1.06a.75.75 0 01-1.06 1.06l-1.06-1.06a.75.75 0 010-1.06zM12 18a.75.75 0 01.75.75v1.5a.75.75 0 01-1.5 0v-1.5A.75.75 0 0112 18zm4.94-3.94a.75.75 0 011.06 0l1.06 1.06a.75.75 0 01-1.06 1.06l-1.06-1.06a.75.75 0 010-1.06zM21 12a.75.75 0 01-.75.75h-1.5a.75.75 0 010-1.5h1.5a.75.75 0 01.75.75zM15.88 7.06a.75.75 0 011.06 0l1.06 1.06a.75.75 0 01-1.06 1.06l-1.06-1.06a.75.75 0 010-1.06zM12 7.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9z"/></svg>
        <svg class="icon moon-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path fill-rule="evenodd" d="M9.528 1.718a.75.75 0 01.162.819A8.97 8.97 0 009 6a9 9 0 009 9 8.97 8.97 0 003.463-.69.75.75 0 01.981.98 10.503 10.503 0 01-9.694 6.46c-5.799 0-10.5-4.701-10.5-10.5 0-3.833 2.067-7.17 5.168-8.972a.75.75 0 01.818.162z" clip-rule="evenodd" /></svg>
        <span id="theme-text">Dark Mode</span>
      </button>
        <form method="post" action="/api/logout">
          <button class="header-btn" type="submit" aria-label="退出登录">
            <svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/></svg>
            <span>退出</span>
          </button>
        </form>
      </div>
    </header>

    <main class="content">
      <h1 class="title">CF-Link-Proxy</h1>
      <div class="form-container">
        <input id="url-input" type="url" placeholder="https://example.com/file.zip" autocomplete="off">
        <button id="clear-btn" class="icon-btn" title="清除并重置" aria-label="清除">
          <svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor"><path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" /></svg>
        </button>
        <div class="action-group">
          <button id="share-btn" class="action-btn" title="生成可分享链接（30 天有效）">分享</button>
          <button id="access-button" class="action-btn">
            <span id="button-text">访问</span>
            <svg id="button-arrow" class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M3 10a.75.75 0 01.75-.75h10.638L10.23 5.29a.75.75 0 111.04-1.08l5.5 5.25a.75.75 0 010 1.08l-5.5 5.25a.75.75 0 11-1.04-1.08l4.158-3.96H3.75A.75.75 0 013 10z" clip-rule="evenodd" /></svg>
            <svg id="button-spinner" class="icon spinner-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
          </button>
        </div>
      </div>
    </main>

    <div id="qr-modal" role="dialog" aria-modal="true" aria-label="分享链接">
      <div class="modal-content">
        <h3 style="margin-top:0">分享链接</h3>
        <div id="share-url-display" class="share-url"></div>
        <div>
          <button id="copy-share-btn" class="copy-btn">复制链接</button>
          <button class="modal-close" onclick="document.getElementById('qr-modal').style.display='none'">关闭</button>
        </div>
        <canvas id="qr-canvas" aria-label="分享链接二维码"></canvas>
        <p class="qr-tip">30 天内有效 · 未登录用户也可访问（仅下载）</p>
      </div>
    </div>

    <footer class="footer">
      <p>通过 CF 网络中继请求 · <kbd>/</kbd> 键快速聚焦搜索框</p>
      <p style="margin-top: 0.5rem; font-size: 0.75rem; opacity: 0.6;">v2.2.1</p>
    </footer>
  </div>
  <div id="toast" class="toast"></div>`;

  const script = `
    document.addEventListener('DOMContentLoaded', function () {
      var html = document.documentElement;
      var urlInput = document.getElementById('url-input');
      var clearBtn = document.getElementById('clear-btn');
      var shareBtn = document.getElementById('share-btn');
      var accessButton = document.getElementById('access-button');
      var buttonText = document.getElementById('button-text');
      var buttonArrow = document.getElementById('button-arrow');
      var buttonSpinner = document.getElementById('button-spinner');
      var themeToggle = document.getElementById('theme-toggle');
      var themeText = document.getElementById('theme-text');
      var qrModal = document.getElementById('qr-modal');
      var qrCanvas = document.getElementById('qr-canvas');
      var shareUrlDisplay = document.getElementById('share-url-display');
      var copyBtn = document.getElementById('copy-share-btn');
      var toast = document.getElementById('toast');
      var isLoading = false;

      function showToast(msg) {
        toast.textContent = msg;
        toast.classList.add('show');
        setTimeout(function () { toast.classList.remove('show'); }, 1800);
      }

      function resetUI() {
        isLoading = false;
        accessButton.disabled = false;
        shareBtn.disabled = false;
        buttonText.textContent = '访问';
        buttonArrow.style.display = 'inline-block';
        buttonSpinner.style.display = 'none';
      }

      function getProcessedUrl() {
        var target = urlInput.value.trim();
        if (!target) return null;
        if (!/^https?:\\/\\//i.test(target)) target = 'https://' + target;
        try {
          var u = new URL(target);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
          u.hash = '';
          return { target: u.href, proxy: window.location.origin + '/' + encodeURIComponent(u.href) };
        } catch (e) {
          return null;
        }
      }

      function handleAccess() {
        if (isLoading) return;
        var result = getProcessedUrl();
        if (!result) { alert('请输入有效的链接!'); return; }
        isLoading = true;
        accessButton.disabled = true;
        buttonText.textContent = '处理中...';
        buttonArrow.style.display = 'none';
        buttonSpinner.style.display = 'inline-block';
        window.open(result.proxy, '_blank', 'noopener,noreferrer');
        setTimeout(resetUI, 1200);
      }

      async function handleShare() {
        if (isLoading) return;
        var result = getProcessedUrl();
        if (!result) { alert('请输入链接以生成分享链接!'); return; }
        isLoading = true;
        accessButton.disabled = true;
        shareBtn.disabled = true;
        buttonText.textContent = '生成中...';
        buttonArrow.style.display = 'none';
        buttonSpinner.style.display = 'inline-block';
        try {
          var resp = await fetch('/api/share', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: result.target })
          });
          if (!resp.ok) throw new Error('生成失败');
          var data = await resp.json();
          shareUrlDisplay.textContent = data.url;
          qrModal.dataset.url = data.url;
          if (typeof QRious !== 'undefined') {
            new QRious({ element: qrCanvas, value: data.url, size: 250, level: 'M' });
          }
          qrModal.style.display = 'flex';
        } catch (e) {
          alert('生成分享链接失败，请重试');
        } finally {
          resetUI();
        }
      }

      copyBtn.addEventListener('click', async function () {
        var text = qrModal.dataset.url || '';
        try {
          await navigator.clipboard.writeText(text);
          showToast('已复制分享链接');
        } catch (e) {
          var ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); showToast('已复制分享链接'); }
          catch (err) { showToast('复制失败，请手动复制'); }
          document.body.removeChild(ta);
        }
      });

      function handleInput() {
        var hasValue = !!urlInput.value.trim();
        clearBtn.style.display = hasValue ? 'flex' : 'none';
      }

      clearBtn.addEventListener('click', function () {
        urlInput.value = '';
        handleInput();
        urlInput.focus();
        resetUI();
      });

      qrModal.addEventListener('click', function (e) {
        if (e.target === qrModal) qrModal.style.display = 'none';
      });

      function applyTheme(theme) {
        html.className = theme;
        themeText.textContent = theme === 'dark' ? 'Light Mode' : 'Dark Mode';
        var secure = window.location.protocol === 'https:' ? '; Secure' : '';
        document.cookie = 'theme=' + theme + '; path=/; max-age=31536000; SameSite=Lax' + secure;
      }

      themeToggle.addEventListener('click', function () {
        applyTheme(html.classList.contains('dark') ? 'light' : 'dark');
      });

      accessButton.addEventListener('click', handleAccess);
      shareBtn.addEventListener('click', handleShare);
      urlInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') handleAccess(); });
      urlInput.addEventListener('input', handleInput);
      window.addEventListener('pageshow', function (e) { if (e.persisted) resetUI(); });
      window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && qrModal.style.display === 'flex') qrModal.style.display = 'none';
        if (e.key === '/' && document.activeElement !== urlInput) { e.preventDefault(); urlInput.focus(); }
      });

      handleInput();
    });
  `;

  const html = renderShell(theme, 'CF-Link-Proxy', body, script, true);
  htmlCache.set(cacheKey, html);
  return html;
}

function applyHeaderRules(headers, hostname) {
  const rules = { ...(specialCases['*'] || {}), ...(specialCases[hostname] || {}) };
  for (const [key, action] of Object.entries(rules)) {
    if (action === 'DELETE') headers.delete(key);
    else if (action === 'KEEP') continue;
    else headers.set(key, action);
  }
}

function toProxyUrl(value, baseUrl, proxyOrigin) {
  const v = value.trim();
  if (!v || v.startsWith('#') || /^(?:javascript|mailto|tel|data|blob):/i.test(v)) return value;
  let absolute;
  try {
    if (/^https?:\/\//i.test(v)) absolute = new URL(v).href;
    else if (v.startsWith('//')) absolute = new URL('https:' + v).href;
    else absolute = new URL(v, baseUrl).href;
  } catch (e) {
    return value;
  }
  if (absolute.startsWith(proxyOrigin + '/')) return value;
  return proxyOrigin + '/' + encodeURIComponent(absolute);
}

function rewriteHtmlLinks(html, finalUrl, proxyOrigin) {
  const base = new URL(finalUrl);
  return html.replace(/<[^>]+>/g, tag => tag.replace(
    /(\s(?:href|src|action|poster)\s*=\s*)(["'])(.*?)\2/gi,
    (match, prefix, quote, value) => prefix + quote + escapeHtml(toProxyUrl(value, base, proxyOrigin)) + quote
  ));
}

function injectBaseTag(html, finalUrl) {
  if (/<base\b/i.test(html)) return html;
  const baseTag = '<base href="' + escapeHtml(finalUrl) + '">';
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, match => match + baseTag) : baseTag + html;
}

async function resolveDownloadUrl(targetUrl) {
  if (!QQ_SIGN_HOSTS.has(targetUrl.hostname) || targetUrl.searchParams.has('sign')) return targetUrl;
  try {
    const res = await fetch(QQ_SIGN_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-oidb': JSON.stringify({ uint32_command: '0x9b8e', uint32_service_type: 1 })
      },
      body: JSON.stringify({ url: targetUrl.toString() }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error('签名接口 HTTP ' + res.status);
    const data = await res.json();
    if (data.retcode !== 0 || !data.data || !data.data.url) {
      throw new Error('签名接口返回异常: ' + data.retcode);
    }
    return new URL(data.data.url);
  } catch (e) {
    console.error('QQ 下载签名失败，回退原地址:', e);
    return targetUrl;
  }
}

async function doProxy(request, targetUrl, renewedCookie) {
  const dropRequest = new Set([
    'cookie', 'authorization', 'proxy-authorization', 'host', 'content-length',
    'origin', 'referer', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest',
    'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'
  ]);
  targetUrl = await resolveDownloadUrl(targetUrl);
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    if (!dropRequest.has(key.toLowerCase())) headers.append(key, value);
  }
  headers.set('Host', targetUrl.host);
  applyHeaderRules(headers, targetUrl.hostname);

  const init = { method: request.method, headers, redirect: 'follow' };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

  let upstream;
  try {
    upstream = await fetch(targetUrl.toString(), init);
  } catch (e) {
    console.error('代理请求失败:', e);
    return textResponse('代理请求失败', 502, CORS_HEADERS);
  }

  const skipResponse = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-encoding',
    'content-length', 'set-cookie',
    'content-security-policy', 'content-security-policy-report-only'
  ]);
  const outHeaders = new Headers();
  for (const [key, value] of upstream.headers) {
    if (!skipResponse.has(key.toLowerCase())) outHeaders.append(key, value);
  }
  for (const [key, value] of Object.entries(CORS_HEADERS)) outHeaders.set(key, value);
  if (renewedCookie) outHeaders.append('Set-Cookie', renewedCookie);

  let body = upstream.body;
  const contentType = upstream.headers.get('content-type') || '';
  if (request.method !== 'HEAD' && contentType.includes('text/html')) {
    const finalUrl = upstream.url || targetUrl.toString();
    const html = await upstream.text();
    body = injectBaseTag(rewriteHtmlLinks(html, finalUrl, new URL(request.url).origin), finalUrl);
  }

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders
  });
}

async function handleLogin(request, url, env) {
  if (request.method !== 'POST') return textResponse('方法不允许', 405);
  if (!sameOrigin(request, url)) return textResponse('请求来源无效', 403);
  if (!env.ACCESS_PASSWORD) return textResponse('未配置 ACCESS_PASSWORD，请在 Pages Secrets 中设置', 500);
  if (!allowLoginAttempt(request)) {
    return textResponse('尝试次数过多，请稍后再试', 429, { 'Retry-After': String(LOGIN_WINDOW_SECONDS) });
  }

  let form;
  try { form = await request.formData(); } catch (e) { return textResponse('请求格式无效', 400); }
  const password = String(form.get('password') || '');
  const expected = await derivedSecret('login-check:', env.ACCESS_PASSWORD);
  if (!constantTimeEqual(await derivedSecret('login-check:', password), expected)) {
    return redirect('/login?error=1');
  }

  loginAttempts.delete(loginKey(request));
  const exp = nowSec() + AUTH_DAYS * DAY;
  const secret = await getAuthSecret(env);
  const signature = await hmac(secret, String(exp));
  return redirect('/', { 'Set-Cookie': authCookie(exp, signature, url.protocol === 'https:') });
}

function handleLogout(request, url) {
  if (request.method !== 'POST') return textResponse('方法不允许', 405);
  if (!sameOrigin(request, url)) return textResponse('请求来源无效', 403);
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return redirect('/login', {
    'Set-Cookie': COOKIE_AUTH + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + secure
  });
}

async function handleShare(request, url, env) {
  if (request.method !== 'POST') return jsonResponse({ error: '方法不允许' }, 405);
  if (!sameOrigin(request, url)) return jsonResponse({ error: '请求来源无效' }, 403);

  const auth = await readAuth(request, env);
  if (!auth.valid) return jsonResponse({ error: '请先登录' }, 401);

  let body;
  try { body = await request.json(); } catch (e) { return jsonResponse({ error: '请求格式无效' }, 400); }
  const target = normalizeTarget(body.target);
  if (!target) return jsonResponse({ error: '目标地址无效' }, 400);

  const signedDay = Math.floor(nowSec() / DAY);
  const dayStr = signedDay.toString(36).padStart(3, '0');
  const secret = await getShareSecret(env);
  const token = await hmac(secret + ':' + dayStr, target, SHARE_SIG_BYTES);
  const sharePath = '/s/' + dayStr + '/' + token + '/' + encodeURIComponent(target);
  const shareUrl = new URL(sharePath, url.origin).toString();

  const extra = auth.cookieHeader ? { 'Set-Cookie': auth.cookieHeader } : {};
  return jsonResponse({ url: shareUrl, expiresAt: (signedDay + SHARE_DAYS + 1) * DAY * 1000 }, 200, extra);
}

async function verifyShare(token, target, env, dayStr) {
  if (token.length !== Math.ceil(SHARE_SIG_BYTES * 8 / 6)) return false;
  const expDay = parseInt(dayStr, 36);
  const today = Math.floor(nowSec() / DAY);
  if (!Number.isFinite(expDay) || expDay > today || today - expDay > SHARE_DAYS) return false;
  let secret;
  try { secret = await getShareSecret(env); } catch (e) { return false; }
  return constantTimeEqual(token, await hmac(secret + ':' + dayStr, target, SHARE_SIG_BYTES));
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: baseHeaders(CORS_HEADERS) });
  }

  try {
    if (path === '/api/login') return await handleLogin(request, url, env);
    if (path === '/api/logout') return handleLogout(request, url);
    if (path === '/api/share') return await handleShare(request, url, env);

    const cookies = parseCookies(request.headers.get('Cookie'));
    const auth = await readAuth(request, env, cookies);
    const theme = getTheme(request, cookies);

    if (path === '/login') {
      if (auth.valid) return redirect('/');
      const error = url.searchParams.has('error') ? '密码错误，请重试' : '';
      return htmlResponse(renderLogin(theme, error));
    }

    if (path === '/') {
      if (!auth.valid) return redirect('/login');
      const extra = auth.cookieHeader ? { 'Set-Cookie': auth.cookieHeader } : {};
      return htmlResponse(renderHome(theme), 200, extra);
    }

    let mode = 'raw';
    let dayStr = '';
    let token = '';
    let encodedTarget = path.slice(1);
    if (path.startsWith('/s/') || path.startsWith('/d/')) {
      mode = path[1];
      const rest = path.slice(3);
      const slash = rest.indexOf('/');
      if (slash <= 0) return htmlResponse(renderDenied(theme), 400);
      dayStr = rest.slice(0, slash);
      const rest2 = rest.slice(slash + 1);
      const slash2 = rest2.indexOf('/');
      if (slash2 <= 0) return htmlResponse(renderDenied(theme), 400);
      token = rest2.slice(0, slash2);
      encodedTarget = rest2.slice(slash2 + 1);
    }

    let targetStr;
    try {
      targetStr = decodeURIComponent(encodedTarget);
    } catch (e) {
      return textResponse('目标地址无效', 400);
    }
    if (url.search && !targetStr.includes('?')) targetStr += url.search;

    const targetUrl = normalizeTarget(targetStr);
    if (!targetUrl) return textResponse('无效的目标 URL', 400);

    if (!auth.valid) {
      if (!token) return redirect('/login');
      const allowed = await verifyShare(token, targetStr, env, dayStr);
      if (!allowed) return htmlResponse(renderDenied(theme), 403);
      if (mode === 's') {
        const direct = '/d/' + dayStr + '/' + token + '/' + encodedTarget + url.search;
        return htmlResponse(renderInterstitial(direct, theme));
      }
    }

    const method = request.method.toUpperCase();
    const allowedMethods = auth.valid ? ['GET', 'HEAD', 'POST'] : ['GET', 'HEAD'];
    if (!allowedMethods.includes(method)) {
      return textResponse('方法不允许', 405, CORS_HEADERS);
    }

    return await doProxy(request, new URL(targetUrl), auth.cookieHeader);
  } catch (e) {
    console.error('处理请求时出错:', e);
    return textResponse('服务暂时不可用', 500);
  }
}
