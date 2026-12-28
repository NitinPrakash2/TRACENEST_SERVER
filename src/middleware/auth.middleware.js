import { getFirebaseAuth } from '../config/firebase.js';
import { getSupabase } from '../config/supabase.js';
import { AppError } from '../utils/errors.js';
import { ID_TOKEN_COOKIE, parseCookies } from '../utils/cookies.js';
import { resolveUserRole } from './rbac.middleware.js';

// Short-lived in-memory cache (60s) to avoid remote Firebase + Supabase upsert round-trip on every single request
const AUTH_CACHE_TTL_MS = 60 * 1000;
const authCache = new Map();

export async function requireAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const cookies = parseCookies(req.headers.cookie);
    const idToken = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : cookies[ID_TOKEN_COOKIE] || '';

    if (!idToken) {
      throw new AppError(
        'Missing authentication token. Provide an HttpOnly session cookie or Bearer token.',
        401,
        'UNAUTHORIZED'
      );
    }

    // Serve verified user from cache if fresh & token not expired
    const cached = authCache.get(idToken);
    if (cached && cached.expiresAt > Date.now() && cached.tokenExp > Date.now()) {
      const role = resolveUserRole(cached.user, cached.decoded);
      req.user = { ...cached.user, role };
      req.userRole = role;
      req.firebaseToken = cached.decoded;
      return next();
    }

    const firebaseAuth = getFirebaseAuth();
    let decoded;
    try {
      decoded = await firebaseAuth.verifyIdToken(idToken);
    } catch (err) {
      authCache.delete(idToken);
      const isExpired = err?.code === 'auth/id-token-expired' || /expired/i.test(err?.message || '');
      throw new AppError(
        isExpired ? 'Your session expired. Please log in again.' : 'Invalid authentication token. Please log in again.',
        401,
        isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN'
      );
    }

    const supabase = getSupabase();
    // Try fast read first; only upsert if user doesn't exist yet
    let { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('firebase_uid', decoded.uid)
      .maybeSingle();

    if (!user && !error) {
      const upserted = await supabase
        .from('users')
        .upsert(
          {
            firebase_uid: decoded.uid,
            email: decoded.email || null,
            display_name: decoded.name || decoded.email?.split('@')[0] || 'Developer',
            photo_url: decoded.picture || null,
          },
          { onConflict: 'firebase_uid' }
        )
        .select('*')
        .single();
      user = upserted.data;
      error = upserted.error;
    }

    if (error) {
      throw new AppError(`Failed to sync user profile: ${error.message}`, 500, 'DB_ERROR');
    }

    // Cache safely with bounded size
    if (authCache.size > 500) authCache.clear();
    authCache.set(idToken, {
      user,
      decoded,
      expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
      tokenExp: (decoded.exp || 0) * 1000,
    });

    const role = resolveUserRole(user, decoded);
    req.user = { ...user, role };
    req.userRole = role;
    req.firebaseToken = decoded;
    return next();
  } catch (err) {
    return next(err);
  }
}
