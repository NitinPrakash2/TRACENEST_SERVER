import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getFirebaseAuth } from '../config/firebase.js';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireRole, ROLE_PERMISSIONS, ROLES } from '../middleware/rbac.middleware.js';
import { authLimiter, otpSendLimiter, otpVerifyLimiter } from '../middleware/rateLimit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import {
  clearAuthCookies,
  parseCookies,
  REFRESH_TOKEN_COOKIE,
  setAuthCookies,
} from '../utils/cookies.js';
import {
  consumeVerificationToken,
  issueOtp,
  verifyOtpCode,
} from '../services/otp.service.js';

const router = Router();

const sendOtpSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  purpose: z.enum(['signup', 'reset_password']),
});

const verifyOtpSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits'),
  purpose: z.enum(['signup', 'reset_password']),
});

const resetPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  verificationToken: z.string().trim().min(10),
  newPassword: z
    .string()
    .min(6, 'Password must be at least 6 characters')
    .refine((v) => v.trim().length >= 6, 'Password cannot be blank spaces'),
});

const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z
    .string()
    .min(6, 'Password must be at least 6 characters')
    .refine((v) => v.trim().length >= 6, 'Password cannot be blank spaces'),
  displayName: z.string().trim().min(1).max(100).optional(),
  verificationToken: z.string().trim().min(10).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z
    .string()
    .min(1, 'Password is required')
    .refine((v) => v.trim().length > 0, 'Password cannot be blank spaces'),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10).optional(),
});

const sessionCookieSchema = z.object({
  idToken: z.string().min(10),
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
    const rawMsg = data.error?.message || res.statusText;
    const isInvalidCreds =
      rawMsg === 'INVALID_LOGIN_CREDENTIALS' ||
      rawMsg === 'INVALID_PASSWORD' ||
      rawMsg === 'EMAIL_NOT_FOUND';
    throw new AppError(
      isInvalidCreds ? 'Invalid email or password' : `Firebase Auth error: ${rawMsg}`,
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
/**
 * @openapi
 * /api/auth/send-otp:
 *   post:
 *     tags: [Auth]
 *     summary: Send a 6-digit OTP for email signup verification or password reset
 *     security: []
 */
router.post(
  '/send-otp',
  otpSendLimiter,
  validate(sendOtpSchema),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const { email, purpose } = req.body;
    const normEmail = email.trim().toLowerCase();

    if (purpose === 'signup') {
      try {
        await firebaseAuth.getUserByEmail(normEmail);
        throw new AppError('An account with this email already exists. Please log in instead.', 409, 'EMAIL_EXISTS');
      } catch (err) {
        if (err instanceof AppError) throw err;
        // auth/user-not-found is expected for new signup
      }
    } else if (purpose === 'reset_password') {
      try {
        await firebaseAuth.getUserByEmail(normEmail);
      } catch {
        throw new AppError('No TraceNest account found for this email address.', 404, 'USER_NOT_FOUND');
      }
    }

    const result = await issueOtp(normEmail, purpose);
    return sendSuccess(
      res,
      result,
      result.deliveredViaEmail
        ? 'Verification OTP sent to your email.'
        : 'OTP generated (configure GMAIL_USER + GMAIL_APP_PASSWORD in .env for real email delivery).'
    );
  })
);

/**
 * @openapi
 * /api/auth/verify-otp:
 *   post:
 *     tags: [Auth]
 *     summary: Verify a 6-digit OTP and issue a short-lived verification token
 *     security: []
 */
router.post(
  '/verify-otp',
  otpVerifyLimiter,
  validate(verifyOtpSchema),
  asyncHandler(async (req, res) => {
    const { email, otp, purpose } = req.body;
    const result = await verifyOtpCode(email, otp, purpose);
    return sendSuccess(res, result, 'OTP verified successfully');
  })
);

/**
 * @openapi
 * /api/auth/reset-password:
 *   post:
 *     tags: [Auth]
 *     summary: Reset Firebase Auth password after OTP verification
 *     security: []
 */
router.post(
  '/reset-password',
  otpVerifyLimiter,
  validate(resetPasswordSchema),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const { email, verificationToken, newPassword } = req.body;
    const normEmail = email.trim().toLowerCase();

    await consumeVerificationToken(verificationToken, normEmail, 'reset_password');

    let fbUser;
    try {
      fbUser = await firebaseAuth.getUserByEmail(normEmail);
      await firebaseAuth.updateUser(fbUser.uid, { password: newPassword });
    } catch (err) {
      throw new AppError(err.message || 'Failed to update password in Firebase.', 400, 'PASSWORD_RESET_FAILED');
    }

    return sendSuccess(res, { reset: true, email: normEmail }, 'Password updated successfully. You can now log in.');
  })
);

router.post(
  '/register',
  authLimiter,
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const { email, password, displayName, verificationToken } = req.body;
    const normEmail = email.trim().toLowerCase();

    // Enforce OTP verification when verificationToken is supplied
    let emailVerified = false;
    if (verificationToken) {
      await consumeVerificationToken(verificationToken, normEmail, 'signup');
      emailVerified = true;
    }

    let fbUser;
    try {
      fbUser = await firebaseAuth.createUser({
        email: normEmail,
        password,
        displayName: displayName || normEmail.split('@')[0],
        emailVerified,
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

    if (tokens?.idToken) {
      setAuthCookies(res, { idToken: tokens.idToken, refreshToken: tokens.refreshToken });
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
 *     summary: Login with email/password via Firebase REST API to get an idToken for testing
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
  authLimiter,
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

    setAuthCookies(res, {
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
    });

    return sendSuccess(res, {
      user,
      idToken: authData.idToken,
      refreshToken: authData.refreshToken,
      expiresIn: authData.expiresIn,
      note: 'Paste idToken into Authorize button (without Bearer prefix).',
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
  authLimiter,
  validate(refreshSchema),
  asyncHandler(async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = req.body.refreshToken || cookies[REFRESH_TOKEN_COOKIE];
    if (!refreshToken) {
      throw new AppError('Missing refresh token.', 401, 'REFRESH_TOKEN_MISSING');
    }
    const data = await firebaseIdentityPost('https://securetoken.googleapis.com/v1/token', {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    setAuthCookies(res, {
      idToken: data.id_token,
      refreshToken: data.refresh_token,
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
 * /api/auth/session:
 *   post:
 *     tags: [Auth]
 *     summary: Exchange a verified Firebase ID token (e.g. from Google/GitHub popup) for HttpOnly secure cookies
 *     security: []
 */
router.post(
  '/session',
  authLimiter,
  validate(sessionCookieSchema),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    let decoded;
    try {
      decoded = await firebaseAuth.verifyIdToken(req.body.idToken);
    } catch {
      throw new AppError('Invalid or expired Firebase ID token.', 401, 'INVALID_TOKEN');
    }
    setAuthCookies(res, { idToken: req.body.idToken });
    return sendSuccess(res, { established: true, uid: decoded.uid }, 'Secure session cookie established');
  })
);

/**
 * @openapi
 * /api/auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Clear HttpOnly authentication cookies
 *     security: []
 */
router.post('/logout', (_req, res) => {
  clearAuthCookies(res);
  return sendSuccess(res, { loggedOut: true }, 'Logged out');
});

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
      role: req.userRole,
      permissions: ROLE_PERMISSIONS[req.userRole] || [],
      githubConnected: Boolean(ghConn),
      githubAccount: ghConn || null,
    });
  })
);

/**
 * @openapi
 * /api/auth/roles:
 *   get:
 *     tags: [Auth]
 *     summary: List available RBAC roles and their permissions
 *     responses:
 *       200:
 *         description: Role definitions
 */
router.get('/roles', requireAuth, (req, res) => {
  return sendSuccess(res, {
    currentRole: req.userRole,
    roles: ROLES,
    permissions: ROLE_PERMISSIONS,
  });
});

/**
 * @openapi
 * /api/auth/users/{uid}/role:
 *   patch:
 *     tags: [Auth]
 *     summary: Admin only — update a user's RBAC role via Firebase custom claims
 *     parameters:
 *       - in: path
 *         name: uid
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Role updated
 *       403:
 *         description: Forbidden (admin role required)
 */
router.patch(
  '/users/:uid/role',
  requireAuth,
  requireRole('admin'),
  validate(z.object({ role: z.enum(['viewer', 'developer', 'admin']) })),
  asyncHandler(async (req, res) => {
    const firebaseAuth = getFirebaseAuth();
    const { uid } = req.params;
    const { role } = req.body;

    const userRecord = await firebaseAuth.getUser(uid);
    const existingClaims = userRecord.customClaims || {};
    await firebaseAuth.setCustomUserClaims(uid, { ...existingClaims, role });

    return sendSuccess(
      res,
      { uid, email: userRecord.email || null, role },
      `User role updated to "${role}". User must refresh their token/re-login for the claim to apply.`
    );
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
    clearAuthCookies(res);
    return sendSuccess(res, { deleted: true }, 'User account deleted');
  })
);

export default router;
