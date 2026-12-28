import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { oauthLimiter } from '../middleware/rateLimit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { encryptToken } from '../utils/crypto.js';
import { sendSuccess } from '../utils/response.js';
import {
  buildGitHubOAuthUrl,
  exchangeCodeForToken,
  getGitHubUserProfile,
  getUserGitHubToken,
  listUserGitHubRepos,
} from '../services/github.service.js';

const router = Router();

// Stateless HMAC-SHA256 signed OAuth state token (works across all replicas with zero server memory!)
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const EPHEMERAL_STATE_KEY = crypto.randomBytes(32).toString('hex');

function getOAuthStateSecret() {
  return env.security.tokenEncryptionKey || env.github.clientSecret || EPHEMERAL_STATE_KEY;
}

function signOAuthState(userId) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: userId,
      exp: Date.now() + OAUTH_STATE_TTL_MS,
      nonce: crypto.randomBytes(12).toString('hex'),
    }),
    'utf8'
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', getOAuthStateSecret())
    .update(payload)
    .digest('base64url');

  return `${payload}.${sig}`;
}

function verifyOAuthState(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getOAuthStateSecret())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.uid || !parsed?.exp || parsed.exp < Date.now()) return null;
    return { userId: parsed.uid };
  } catch {
    return null;
  }
}

const connectTokenSchema = z.object({
  accessToken: z.string().min(10, 'Valid GitHub Personal Access Token is required'),
});

/**
 * @openapi
 * /api/github/oauth/url:
 *   get:
 *     tags: [GitHub]
 *     summary: Generate GitHub OAuth authorization URL
 *     responses:
 *       200:
 *         description: OAuth URL generated
 */
router.get(
  '/oauth/url',
  oauthLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    const state = signOAuthState(req.user.id);
    const url = buildGitHubOAuthUrl(state);
    return sendSuccess(res, { url, state });
  })
);

/**
 * @openapi
 * /api/github/callback:
 *   get:
 *     tags: [GitHub]
 *     summary: GitHub OAuth callback endpoint
 *     security: []
 *     parameters:
 *       - in: query
 *         name: code
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: state
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: GitHub account connected
 */
router.get(
  '/callback',
  oauthLimiter,
  asyncHandler(async (req, res) => {
    const { code, state } = req.query;
    if (!code || !state) {
      throw new AppError('Missing code or state parameter.', 400, 'INVALID_CALLBACK');
    }

    const entry = verifyOAuthState(String(state));
    if (!entry) {
      throw new AppError('OAuth state is invalid or expired.', 400, 'INVALID_OAUTH_STATE');
    }

    const tokenData = await exchangeCodeForToken(String(code));
    const profile = await getGitHubUserProfile(tokenData.access_token);
    const supabase = getSupabase();

    const { error } = await supabase.from('github_connections').upsert(
      {
        user_id: entry.userId,
        github_user_id: String(profile.id),
        github_username: profile.login,
        avatar_url: profile.avatar_url || null,
        scopes: tokenData.scope || null,
        access_token_encrypted: encryptToken(tokenData.access_token),
      },
      { onConflict: 'user_id' }
    );

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    // If browser expects HTML (coming from frontend button), redirect smoothly back to Settings
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/html') && req.query.format !== 'json') {
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
      return res.redirect(
        `${frontendUrl}/settings?github=connected&user=${encodeURIComponent(profile.login)}`
      );
    }

    return sendSuccess(res, {
      connected: true,
      githubUsername: profile.login,
      avatarUrl: profile.avatar_url,
    }, 'GitHub account connected successfully');
  })
);

/**
 * @openapi
 * /api/github/connect/token:
 *   post:
 *     tags: [GitHub]
 *     summary: Connect GitHub account using a Personal Access Token (useful for testing/Swagger)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [accessToken]
 *             properties:
 *               accessToken:
 *                 type: string
 *     responses:
 *       200:
 *         description: GitHub account connected
 */
router.post(
  '/connect/token',
  oauthLimiter,
  requireAuth,
  validate(connectTokenSchema),
  asyncHandler(async (req, res) => {
    const profile = await getGitHubUserProfile(req.body.accessToken);
    const supabase = getSupabase();

    const { error } = await supabase.from('github_connections').upsert(
      {
        user_id: req.user.id,
        github_user_id: String(profile.id),
        github_username: profile.login,
        avatar_url: profile.avatar_url || null,
        scopes: 'pat',
        access_token_encrypted: encryptToken(req.body.accessToken),
      },
      { onConflict: 'user_id' }
    );

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, {
      connected: true,
      githubUsername: profile.login,
      avatarUrl: profile.avatar_url,
    }, 'GitHub token verified and encrypted');
  })
);

/**
 * @openapi
 * /api/github/status:
 *   get:
 *     tags: [GitHub]
 *     summary: Check current user's GitHub connection status
 *     responses:
 *       200:
 *         description: Connection status
 */
router.get(
  '/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const supabase = getSupabase();
    const { data } = await supabase
      .from('github_connections')
      .select('github_user_id, github_username, avatar_url, scopes, updated_at')
      .eq('user_id', req.user.id)
      .maybeSingle();

    return sendSuccess(res, {
      connected: Boolean(data),
      account: data || null,
    });
  })
);

/**
 * @openapi
 * /api/github/repos:
 *   get:
 *     tags: [GitHub]
 *     summary: List GitHub repositories accessible to the connected account
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: perPage
 *         schema: { type: integer, default: 30 }
 *     responses:
 *       200:
 *         description: List of GitHub repositories
 */
router.get(
  '/repos',
  requireAuth,
  asyncHandler(async (req, res) => {
    const token = await getUserGitHubToken(req.user.id);
    if (!token) {
      throw new AppError(
        'No GitHub account connected. Connect via OAuth or /api/github/connect/token first.',
        400,
        'GITHUB_NOT_CONNECTED'
      );
    }

    const page = Number(req.query.page) || 1;
    const perPage = Math.min(Number(req.query.perPage) || 30, 100);
    const repos = await listUserGitHubRepos(token, { page, perPage });

    return sendSuccess(
      res,
      repos.map((r) => ({
        githubRepoId: String(r.id),
        owner: r.owner.login,
        name: r.name,
        fullName: r.full_name,
        description: r.description,
        isPrivate: r.private,
        defaultBranch: r.default_branch,
        language: r.language,
        htmlUrl: r.html_url,
        updatedAt: r.updated_at,
      }))
    );
  })
);

/**
 * @openapi
 * /api/github/disconnect:
 *   delete:
 *     tags: [GitHub]
 *     summary: Disconnect GitHub account and remove stored token
 *     responses:
 *       200:
 *         description: Disconnected
 */
router.delete(
  '/disconnect',
  requireAuth,
  asyncHandler(async (req, res) => {
    const supabase = getSupabase();
    await supabase.from('github_connections').delete().eq('user_id', req.user.id);
    return sendSuccess(res, { connected: false }, 'GitHub account disconnected');
  })
);

export default router;
