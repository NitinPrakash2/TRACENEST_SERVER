import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import {
  getPullRequestDetail,
  getPullRequestFiles,
  getUserGitHubToken,
  listPullRequests,
} from '../services/github.service.js';
import { computeImpactAnalysis } from '../services/impact.service.js';
import { generateGroundedCompletion } from '../services/ai.service.js';

const router = Router({ mergeParams: true });

/**
 * @openapi
 * /api/repositories/{repoId}/prs:
 *   get:
 *     tags: [Pull Request Intelligence]
 *     summary: List GitHub pull requests for a repository
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: state
 *         schema: { type: string, enum: [open, closed, all], default: open }
 *     responses:
 *       200:
 *         description: GitHub pull requests
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const token = await getUserGitHubToken(req.user.id);
    const state = ['open', 'closed', 'all'].includes(req.query.state) ? req.query.state : 'open';
    const prs = await listPullRequests(repo.owner, repo.name, { state }, token);

    return sendSuccess(
      res,
      prs.map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        author: pr.user?.login,
        baseBranch: pr.base?.ref,
        headBranch: pr.head?.ref,
        htmlUrl: pr.html_url,
        createdAt: pr.created_at,
        updatedAt: pr.updated_at,
      }))
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/prs/{prNumber}/analyze:
 *   post:
 *     tags: [Pull Request Intelligence]
 *     summary: Analyze a GitHub pull request with impact analysis, breaking change detection, and test suggestions
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: prNumber
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       201:
 *         description: PR impact report created
 */
router.post(
  '/:prNumber/analyze',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const prNumber = Number.parseInt(req.params.prNumber, 10);
    if (!Number.isFinite(prNumber) || prNumber <= 0) {
      throw new AppError('Invalid PR number.', 400, 'INVALID_PR_NUMBER');
    }

    const token = await getUserGitHubToken(req.user.id);
    const [prDetail, prFiles] = await Promise.all([
      getPullRequestDetail(repo.owner, repo.name, prNumber, token),
      getPullRequestFiles(repo.owner, repo.name, prNumber, token),
    ]);

    const modifiedFiles = prFiles.map((f) => ({
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
    }));

    const impact = await computeImpactAnalysis(repo.id, {
      inputType: 'files',
      filePaths: modifiedFiles.map((f) => f.path),
    });

    const changeSummary = `PR #${prNumber} modifies ${modifiedFiles.length} file(s), impacting ${impact.impactedApis.length} API endpoint(s), ${impact.impactedModels.length} DB model(s), and ${impact.impactedFrontend.length} frontend consumer(s). Risk level: ${impact.riskLevel}.`;

    const aiRes = await generateGroundedCompletion({
      systemPrompt:
        'You are TraceNest PR Reviewer. Produce a concise impact review grounded strictly in the provided PR files, patches, and graph impact facts. Distinguish detected facts from recommendations.',
      userPrompt: JSON.stringify({
        pr: { number: prNumber, title: prDetail.title, author: prDetail.user?.login },
        modifiedFiles,
        impact,
      }),
    });

    const supabase = getSupabase();
    const { data: saved, error } = await supabase
      .from('pr_analyses')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        pr_number: prNumber,
        title: prDetail.title,
        author: prDetail.user?.login || null,
        state: prDetail.state,
        base_branch: prDetail.base?.ref || null,
        head_branch: prDetail.head?.ref || null,
        html_url: prDetail.html_url || null,
        modified_files: modifiedFiles,
        impacted_apis: impact.impactedApis,
        impacted_models: impact.impactedModels,
        breaking_changes: impact.breakingChanges,
        suggested_tests: impact.suggestedTests,
        risk_level: impact.riskLevel,
        change_summary: changeSummary,
        ai_report: aiRes.available ? aiRes.text : null,
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'PR impact analysis completed', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/prs/history:
 *   get:
 *     tags: [Pull Request Intelligence]
 *     summary: Get pull request analysis history for a repository
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: PR analysis history
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('pr_analyses')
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
 * /api/repositories/{repoId}/prs/history/{analysisId}:
 *   get:
 *     tags: [Pull Request Intelligence]
 *     summary: Get a specific pull request analysis report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: analysisId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: PR analysis report detail
 */
router.get(
  '/history/:analysisId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('pr_analyses')
      .select('*')
      .eq('id', req.params.analysisId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!data) throw new AppError('PR analysis not found.', 404, 'PR_ANALYSIS_NOT_FOUND');
    return sendSuccess(res, data);
  })
);

export default router;
