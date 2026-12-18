import { getFirebaseAuth } from '../config/firebase.js';
import { getSupabase } from '../config/supabase.js';
import { AppError } from '../utils/errors.js';

export async function requireAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      throw new AppError(
        'Missing or invalid Authorization header. Expected: Bearer <firebase_id_token>',
        401,
        'UNAUTHORIZED'
      );
    }

    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      throw new AppError('Firebase ID token is empty.', 401, 'UNAUTHORIZED');
    }

    const firebaseAuth = getFirebaseAuth();
    let decoded;
    try {
      decoded = await firebaseAuth.verifyIdToken(idToken);
    } catch (err) {
      throw new AppError(
        `Invalid or expired Firebase ID token: ${err.message}`,
        401,
        'INVALID_TOKEN'
      );
    }

    const supabase = getSupabase();
    const { data: user, error } = await supabase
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

    if (error) {
      throw new AppError(`Failed to sync user profile: ${error.message}`, 500, 'DB_ERROR');
    }

    req.user = user;
    req.firebaseToken = decoded;
    return next();
  } catch (err) {
    return next(err);
  }
}
