import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';

const router = Router();

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  photoUrl: z.string().url().optional(),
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

export default router;
