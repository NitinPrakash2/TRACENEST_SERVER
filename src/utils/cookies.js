import { env } from '../config/env.js';

export const ID_TOKEN_COOKIE = 'tn_id_token';
export const REFRESH_TOKEN_COOKIE = 'tn_refresh_token';

function isSecureCookie() {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  return env.nodeEnv === 'production';
}

function getSameSite() {
  const raw = String(process.env.COOKIE_SAME_SITE || 'lax').toLowerCase();
  if (raw === 'strict' || raw === 'none') return raw;
  return 'lax';
}

export function parseCookies(headerValue) {
  const out = {};
  if (!headerValue) return out;
  for (const part of String(headerValue).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function setAuthCookies(res, { idToken, refreshToken } = {}) {
  const secure = isSecureCookie();
  const sameSite = getSameSite();

  if (idToken) {
    res.cookie(ID_TOKEN_COOKIE, idToken, {
      httpOnly: true,
      secure,
      sameSite,
      path: '/',
      maxAge: 60 * 60 * 1000, // 1 hour (matches Firebase ID token TTL)
    });
  }

  if (refreshToken) {
    res.cookie(REFRESH_TOKEN_COOKIE, refreshToken, {
      httpOnly: true,
      secure,
      sameSite,
      path: '/api/auth', // scoped strictly to auth routes
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    });
  }
}

export function clearAuthCookies(res) {
  const secure = isSecureCookie();
  const sameSite = getSameSite();

  res.clearCookie(ID_TOKEN_COOKIE, {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
  });

  res.clearCookie(REFRESH_TOKEN_COOKIE, {
    httpOnly: true,
    secure,
    sameSite,
    path: '/api/auth',
  });
}
