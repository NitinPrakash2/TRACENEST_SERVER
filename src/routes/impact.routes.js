import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { computeImpactAnalysis } from '../services/impact.service.js';
import { generateGroundedCompletion } from '../services/ai.service.js';

const router = Router({ mergeParams: true });

const analyzeImpactSchema = z.object({
  inputType: z.enum(['files', 'diff', 'route', 'symbol']),
  filePaths: z.array(z.string()).optional().default([]),
  route: z.string().optional().default(''),
  symbol: z.string().optional().default(''),
  diffText: z.string().optional().default(''),
  includeAiSummary: z.boolean().optional().default(true),
});

/**
 * @openapi
 * /api/repositories/{repoId}/impact/analyze:
 *   post:
 *     tags: [Change Impact Analysis]
 *     summary: Analyze the blast radius of proposed code changes (files, diff, route, or symbol)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [inputType]
 *             properties:
 *               inputType:
 *                 type: string
 *                 enum: [files, diff, route, symbol]
 *               filePaths:
 *                 type: array
 *                 items: { type: string }
 *                 example: ["src/middleware/auth.middleware.js"]
 *               route:
 *                 type: string
 *                 example: "/api/auth/login"
 *               symbol:
 *                 type: string
 *               diffText:
 *                 type: string
 *               includeAiSummary:
 *                 type: boolean
 *                 default: true
 *     responses:
 *       201:
 *         description: Impact analysis report generated
 */
router.post(
  '/analyze',
  requireAuth,
  validate(analyzeImpactSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const analysis = await computeImpactAnalysis(repo.id, req.body);

    let aiSummary = null;
    let factsOnly = true;

    if (req.body.includeAiSummary) {
      const aiRes = await generateGroundedCompletion({
        systemPrompt:
          'You are TraceNest Impact Analyst. Explain ONLY the provided repository impact facts clearly and concisely. Never invent files, APIs, or models not listed in the facts.',
        userPrompt: JSON.stringify({
          repository: repo.full_name,
          input: req.body,
          facts: analysis,
        }),
      });
      if (aiRes.available && aiRes.text) {
        aiSummary = aiRes.text;
        factsOnly = false;
      }
    }

    const supabase = getSupabase();
    const { data: report, error } = await supabase
      .from('impact_reports')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        input_type: req.body.inputType,
        input_payload: {
          filePaths: req.body.filePaths,
          route: req.body.route,
          symbol: req.body.symbol,
          hasDiff: Boolean(req.body.diffText),
        },
        directly_affected_files: analysis.directlyAffectedFiles,
        indirectly_affected_files: analysis.indirectlyAffectedFiles,
        impacted_apis: analysis.impactedApis,
        protected_routes: analysis.protectedRoutes,
        impacted_models: analysis.impactedModels,
        impacted_frontend: analysis.impactedFrontend,
        breaking_changes: analysis.breakingChanges,
        suggested_tests: analysis.suggestedTests,
        risk_level: analysis.riskLevel,
        ai_summary: aiSummary,
        facts_only: factsOnly,
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, report, 'Impact analysis report created', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/impact/reports:
 *   get:
 *     tags: [Change Impact Analysis]
 *     summary: List change impact report history
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Impact reports list
 */
router.get(
  '/reports',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('impact_reports')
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
 * /api/repositories/{repoId}/impact/reports/{reportId}:
 *   get:
 *     tags: [Change Impact Analysis]
 *     summary: Get a specific change impact report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: reportId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Impact report detail
 */
router.get(
  '/reports/:reportId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('impact_reports')
      .select('*')
      .eq('id', req.params.reportId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!data) throw new AppError('Impact report not found.', 404, 'REPORT_NOT_FOUND');
    return sendSuccess(res, data);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/impact/reports/{reportId}:
 *   delete:
 *     tags: [Change Impact Analysis]
 *     summary: Delete a change impact report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: reportId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Impact report deleted
 */
router.delete(
  '/reports/:reportId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('impact_reports')
      .delete()
      .eq('id', req.params.reportId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.reportId }, 'Impact report deleted');
  })
);

export default router;
