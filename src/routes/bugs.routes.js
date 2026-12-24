import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import {
  generateGroundedBugFix,
  investigateBug,
  verifyBugFixWithTests,
} from '../services/bugInvestigator.service.js';

const router = Router({ mergeParams: true });

const investigateSchema = z.object({
  errorMessage: z.string().min(3),
  stackTrace: z.string().optional().default(''),
  reproductionSteps: z.string().optional().default(''),
});

const applyFixSchema = z.object({
  confirmed: z.boolean(),
});

function updateCandidatesMeta(candidates = [], patch = {}) {
  const list = Array.isArray(candidates) ? [...candidates] : [];
  const idx = list.findIndex((c) => c && typeof c === 'object' && c.__meta);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...patch };
  } else {
    list.unshift({ __meta: true, ...patch });
  }
  return list;
}

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/investigate:
 *   post:
 *     tags: [Bug Investigation]
 *     summary: Investigate an error message, stack trace, and reproduction steps against real source code
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Bug investigation report created
 */
router.post(
  '/investigate',
  requireAuth,
  validate(investigateSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const result = await investigateBug(repo.id, req.body);

    const supabase = getSupabase();
    const { data: saved, error } = await supabase
      .from('bug_investigations')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        error_message: req.body.errorMessage,
        stack_trace: req.body.stackTrace || null,
        parsed_frames: result.parsedFrames,
        related_files: result.relatedFiles,
        related_symbols: result.relatedSymbols,
        related_apis: result.relatedApis,
        root_cause_candidates: result.rootCauseCandidates,
        ai_analysis: result.aiAnalysis,
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Bug investigation completed', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}/generate-fix:
 *   post:
 *     tags: [Bug Investigation]
 *     summary: Generate a source-grounded Before/After code fix for an investigated bug
 */
router.post(
  '/:investigationId/generate-fix',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: inv } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id)
      .maybeSingle();
    if (!inv) throw new AppError('Bug investigation not found.', 404, 'INVESTIGATION_NOT_FOUND');

    let proposedFix;
    try {
      proposedFix = await generateGroundedBugFix(repo.id, inv);
    } catch (err) {
      throw new AppError(err.message, 400, 'FIX_GENERATION_FAILED');
    }

    const updatedCandidates = updateCandidatesMeta(inv.root_cause_candidates, {
      fixStatus: 'proposed',
      proposedFix,
    });

    const { data: saved, error } = await supabase
      .from('bug_investigations')
      .update({ root_cause_candidates: updatedCandidates })
      .eq('id', inv.id)
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Suggested fix generated — preview changes before applying');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}/apply-fix:
 *   post:
 *     tags: [Bug Investigation]
 *     summary: Apply a previewed fix after explicit user confirmation
 */
router.post(
  '/:investigationId/apply-fix',
  requireAuth,
  validate(applyFixSchema),
  asyncHandler(async (req, res) => {
    if (!req.body.confirmed) {
      throw new AppError('User confirmation is required before applying a fix.', 400, 'CONFIRMATION_REQUIRED');
    }
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: inv } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id)
      .maybeSingle();
    if (!inv) throw new AppError('Bug investigation not found.', 404, 'INVESTIGATION_NOT_FOUND');

    const meta = (inv.root_cause_candidates || []).find((c) => c?.__meta) || {};
    const fix = meta.proposedFix;
    if (!fix?.filePath || !fix?.beforeCode || !fix?.afterCode) {
      throw new AppError('No proposed fix available. Click "Generate Fix" first.', 400, 'NO_PROPOSED_FIX');
    }

    const { data: file } = await supabase
      .from('repo_files')
      .select('id, path, content')
      .eq('repository_id', repo.id)
      .eq('path', fix.filePath)
      .maybeSingle();

    if (!file?.content || !file.content.includes(fix.beforeCode)) {
      throw new AppError(
        `Before-code snippet could not be matched verbatim in ${fix.filePath}. Review manually before applying.`,
        409,
        'FIX_CONFLICT'
      );
    }

    const updatedContent = file.content.replace(fix.beforeCode, fix.afterCode);
    const { error: fileErr } = await supabase
      .from('repo_files')
      .update({ content: updatedContent })
      .eq('id', file.id);
    if (fileErr) throw new AppError(fileErr.message, 500, 'DB_ERROR');

    const updatedCandidates = updateCandidatesMeta(inv.root_cause_candidates, {
      fixStatus: 'applied',
      appliedAt: new Date().toISOString(),
      proposedFix: { ...fix, applied: true },
    });

    const { data: saved, error } = await supabase
      .from('bug_investigations')
      .update({ root_cause_candidates: updatedCandidates })
      .eq('id', inv.id)
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Fix applied to indexed repository snapshot. Run verification tests next.');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}/verify-fix:
 *   post:
 *     tags: [Bug Investigation]
 *     summary: Run related regression tests in isolated sandbox to verify the bug fix
 */
router.post(
  '/:investigationId/verify-fix',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const { data: inv } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id)
      .maybeSingle();
    if (!inv) throw new AppError('Bug investigation not found.', 404, 'INVESTIGATION_NOT_FOUND');

    const verification = await verifyBugFixWithTests(repo.id, inv);
    const updatedCandidates = updateCandidatesMeta(inv.root_cause_candidates, {
      fixStatus: verification.fixStatus,
      verification,
    });

    const { data: saved, error } = await supabase
      .from('bug_investigations')
      .update({ root_cause_candidates: updatedCandidates })
      .eq('id', inv.id)
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Verification tests completed');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/history:
 *   get:
 *     tags: [Bug Investigation]
 *     summary: Get bug investigation history
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('repository_id', repo.id)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}:
 *   get:
 *     tags: [Bug Investigation]
 *     summary: Get a specific bug investigation report
 */
router.get(
  '/:investigationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('bug_investigations')
      .select('*')
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!data) throw new AppError('Bug investigation not found.', 404, 'INVESTIGATION_NOT_FOUND');
    return sendSuccess(res, data);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/bugs/{investigationId}:
 *   delete:
 *     tags: [Bug Investigation]
 *     summary: Delete a bug investigation report
 */
router.delete(
  '/:investigationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('bug_investigations')
      .delete()
      .eq('id', req.params.investigationId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.investigationId }, 'Bug investigation deleted');
  })
);

export default router;
