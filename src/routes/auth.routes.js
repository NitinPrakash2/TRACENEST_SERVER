import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getFirebaseAuth } from '../config/firebase.js';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  displayName: z.string().min(1).max(100).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  photoUrl: z.string().url().optional(),
});

async function firebaseIdentityPost(endpoint, payload) {
  if (!env.firebase.webApiKey) {
    throw new AppError(
      'FIREBASE_WEB_API_KEY is not configured in .env. Set it to use /api/auth/login or /api/auth/refresh without a frontend.',
      503,
      'FIREBASE_WEB_API_KEY_MISSING'
    );
  }
  const url = `${endpoint}?key=${encodeURIComponent(env.firebase.webApiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new AppError(
      `Firebase Auth error: ${data.error?.message || res.statusText}`,
      401,
      'FIREBASE_AUTH_FAILED'
    );
  }
  return data;
}

/**
 * @openapi
 * /api/auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Register a new user in Firebase Auth and sync to Supabase (no frontend needed)
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 example: dev@tracenest.io
 *               password:
 *                 type: string
 *                 example: Secret123!
 *               displayName:
 *                 type: string
 *                 example: TraceNest Dev
 *     responses:
 *       201:
 *         description: User registered (includes idToken if FIREBASE_WEB_API_KEY is configured)
 */
router.post(
  '/register',
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const { email, password, displayName } = req.body;

    let fbUser;
    try {
      fbUser = await firebaseAuth.createUser({
        email,
        password,
        displayName: displayName || email.split('@')[0],
      });
    } catch (err) {
      throw new AppError(err.message, 400, 'FIREBASE_REGISTER_FAILED');
    }

    const supabase = getSupabase();
    const { data: user, error } = await supabase
      .from('users')
      .upsert(
        {
          firebase_uid: fbUser.uid,
          email: fbUser.email || email,
          display_name: fbUser.displayName || displayName || email.split('@')[0],
        },
        { onConflict: 'firebase_uid' }
      )
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    let tokens = null;
    if (env.firebase.webApiKey) {
      try {
        const authData = await firebaseIdentityPost(
          'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword',
          { email, password, returnSecureToken: true }
        );
        tokens = {
          idToken: authData.idToken,
          refreshToken: authData.refreshToken,
          expiresIn: authData.expiresIn,
        };
      } catch {
        tokens = null;
      }
    }

    return sendSuccess(
      res,
      {
        user,
        tokens,
        note: tokens
          ? 'Copy tokens.idToken into Swagger Authorize button.'
          : 'Set FIREBASE_WEB_API_KEY in .env to auto-return idToken on register/login.',
      },
      'User registered successfully',
      201
    );
  })
);

/**
 * @openapi
 * /api/auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Login with email/password via Firebase REST API to get an idToken for Swagger testing
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 example: dev@tracenest.io
 *               password:
 *                 type: string
 *                 example: Secret123!
 *     responses:
 *       200:
 *         description: Returns Firebase idToken, refreshToken, and synced Supabase user
 */
router.post(
  '/login',
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const authData = await firebaseIdentityPost(
      'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword',
      {
        email: req.body.email,
        password: req.body.password,
        returnSecureToken: true,
      }
    );

    const supabase = getSupabase();
    const { data: user, error } = await supabase
      .from('users')
      .upsert(
        {
          firebase_uid: authData.localId,
          email: authData.email || req.body.email,
          display_name: authData.displayName || req.body.email.split('@')[0],
        },
        { onConflict: 'firebase_uid' }
      )
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    return sendSuccess(res, {
      user,
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
      expiresIn: authData.expiresIn,
      note: 'Paste idToken into Swagger Authorize button (without Bearer prefix).',
    }, 'Login successful');
  })
);

/**
 * @openapi
 * /api/auth/refresh:
 *   post:
 *     tags: [Auth]
 *     summary: Exchange a Firebase refreshToken for a new idToken
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [refreshToken]
 *             properties:
 *               refreshToken:
 *                 type: string
 *     responses:
 *       200:
 *         description: Fresh Firebase idToken
 */
router.post(
  '/refresh',
  validate(refreshSchema),
  asyncHandler(async (req, res) => {
    const data = await firebaseIdentityPost('https://securetoken.googleapis.com/v1/token', {
      grant_type: 'refresh_token',
      refresh_token: req.body.refreshToken,
    });
    return sendSuccess(res, {
      idToken: data.id_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in,
      userId: data.user_id,
    }, 'Token refreshed');
  })
);

/**
 * @openapi
 * /api/auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Get current authenticated user profile (synced from Firebase to Supabase)
 *     responses:
 *       200:
 *         description: Authenticated user profile
 *       401:
 *         description: Unauthorized
 */
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const supabase = getSupabase();
    const { data: ghConn } = await supabase
      .from('github_connections')
      .select('github_username, avatar_url, scopes, updated_at')
      .eq('user_id', req.user.id)
      .maybeSingle();

    return sendSuccess(res, {
      user: req.user,
      githubConnected: Boolean(ghConn),
      githubAccount: ghConn || null,
    });
  })
);

/**
 * @openapi
 * /api/auth/me:
 *   patch:
 *     tags: [Auth]
 *     summary: Update current user profile metadata in Supabase
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               displayName:
 *                 type: string
 *               photoUrl:
 *                 type: string
 *     responses:
 *       200:
 *         description: Updated profile
 */
router.patch(
  '/me',
  requireAuth,
  validate(updateProfileSchema),
  asyncHandler(async (req, res) => {
    const supabase = getSupabase();
    const patch = {};
    if (req.body.displayName !== undefined) patch.display_name = req.body.displayName;
    if (req.body.photoUrl !== undefined) patch.photo_url = req.body.photoUrl;

    const { data, error } = await supabase
      .from('users')
      .update(patch)
      .eq('id', req.user.id)
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data, 'Profile updated');
  })
);

/**
 * @openapi
 * /api/auth/me:
 *   delete:
 *     tags: [Auth]
 *     summary: Delete current authenticated user from Firebase Auth and Supabase
 *     responses:
 *       200:
 *         description: Account deleted
 */
router.delete(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const supabase = getSupabase();
    await supabase.from('users').delete().eq('id', req.user.id);
    await firebaseAuth.deleteUser(req.user.firebase_uid);
    return sendSuccess(res, { deleted: true }, 'User account deleted');
  })
);

export default router;
