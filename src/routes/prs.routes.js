import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import {
  getPullRequestDetail,
  getPullRequestDiff,
  getPullRequestFiles,
  getUserGitHubToken,
  listPullRequests,
} from '../services/github.service.js';
import { analyzePullRequest } from '../services/prAnalysis.service.js';
import { generateGroundedCompletion } from '../services/ai.service.js';

const router = Router({ mergeParams: true });

/**
 * @openapi
 * /api/repositories/{repoId}/prs:
 *   get:
 *     tags: [Pull Request Intelligence]
 *     summary: List GitHub pull requests with accurate Open/Merged/Closed status and latest risk badge
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: state
 *         schema: { type: string, enum: [open, closed, all], default: all }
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
    const state = ['open', 'closed', 'all'].includes(req.query.state) ? req.query.state : 'all';

    const supabase = getSupabase();
    const [prs, { data: history = [] }] = await Promise.all([
      listPullRequests(repo.owner, repo.name, { state, perPage: 30 }, token),
      supabase
        .from('pr_analyses')
        .select('id, pr_number, risk_level, created_at')
        .eq('repository_id', repo.id)
        .order('created_at', { ascending: false }),
    ]);

    // Map latest analysis per PR number so UI shows risk badge beside each PR
    const latestByPr = new Map();
    for (const h of history || []) {
      if (!latestByPr.has(h.pr_number)) latestByPr.set(h.pr_number, h);
    }

    return sendSuccess(
      res,
      (prs || []).map((pr) => {
        const isMerged = Boolean(pr.merged_at);
        const latest = latestByPr.get(pr.number) || null;
        return {
          number: pr.number,
          title: pr.title,
          state: pr.state,
          status: isMerged ? 'merged' : pr.state, // NEVER confuse closed with merged!
          isMerged,
          mergedAt: pr.merged_at || null,
          draft: Boolean(pr.draft),
          author: pr.user?.login || 'unknown',
          authorAvatar: pr.user?.avatar_url || null,
          baseBranch: pr.base?.ref || '',
          headBranch: pr.head?.ref || '',
          htmlUrl: pr.html_url,
          createdAt: pr.created_at,
          updatedAt: pr.updated_at,
          latestRiskLevel: latest?.risk_level || null,
          latestAnalysisId: latest?.id || null,
        };
      })
    );
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/prs/{prNumber}/analyze:
 *   post:
 *     tags: [Pull Request Intelligence]
 *     summary: Analyze a GitHub pull request using actual diff, graph dependencies, and Gemini AI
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
    const [prDetail, prFiles, diffObj] = await Promise.all([
      getPullRequestDetail(repo.owner, repo.name, prNumber, token),
      getPullRequestFiles(repo.owner, repo.name, prNumber, token),
      getPullRequestDiff(repo.owner, repo.name, prNumber, token),
    ]);

    const analysis = await analyzePullRequest(repo.id, prDetail, prFiles, {
      diffTruncated: diffObj.truncated,
    });

    const aiRes = await generateGroundedCompletion({
      systemPrompt:
        'You are TraceNest PR Reviewer. Produce a concise Markdown executive review with sections: ### Executive Summary, ### Confirmed Breaking Risks, ### Potential Impacts & Scope Notes, and ### Recommended Pre-Merge Checks. Strictly use ONLY the provided PR diff facts, file paths, line numbers, and dependency graph results. Never invent files, APIs, or models. Explicitly note whether the PR is open, merged, or closed-without-merge.',
      userPrompt: JSON.stringify({
        repository: repo.full_name,
        pr: {
          number: prNumber,
          title: prDetail.title,
          author: prDetail.user?.login,
          status: analysis.prStatus,
          isMerged: analysis.isMerged,
          baseBranch: prDetail.base?.ref,
          headBranch: prDetail.head?.ref,
          totalAdditions: analysis.totalAdditions,
          totalDeletions: analysis.totalDeletions,
        },
        riskScore: analysis.riskScore,
        riskLevel: analysis.riskLevel,
        riskFormula: analysis.riskFormula,
        scoreBreakdown: analysis.scoreBreakdown,
        changedFiles: analysis.modifiedFiles.slice(0, 40),
        apiChanges: analysis.apiChanges.slice(0, 20),
        dbChanges: analysis.dbChanges.slice(0, 15),
        brokenImports: analysis.brokenImports.slice(0, 15),
        impactedFrontendCount: analysis.impactedFrontend.length,
        suggestedTests: analysis.suggestedTests.slice(0, 12),
        diffPreview: (diffObj.diff || '').slice(0, 6000),
      }),
    });

    // Store rich structured metadata inside modified_files/breaking_changes/ai_report without needing SQL migration
    const supabase = getSupabase();
    const { data: saved, error } = await supabase
      .from('pr_analyses')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        pr_number: prNumber,
        title: prDetail.title,
        author: prDetail.user?.login || null,
        state: analysis.prStatus, // open | merged | closed
        base_branch: prDetail.base?.ref || null,
        head_branch: prDetail.head?.ref || null,
        html_url: prDetail.html_url || null,
        modified_files: analysis.modifiedFiles,
        impacted_apis: analysis.impactedApis,
        impacted_models: analysis.impactedModels,
        breaking_changes: analysis.breakingChanges,
        suggested_tests: analysis.suggestedTests,
        risk_level: analysis.riskLevel,
        change_summary: analysis.changeSummary,
        ai_report: aiRes.available ? aiRes.text : null,
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    // Return enriched live analysis metadata alongside persisted DB row
    return sendSuccess(
      res,
      {
        ...saved,
        isMerged: analysis.isMerged,
        mergedAt: analysis.mergedAt,
        totalAdditions: analysis.totalAdditions,
        totalDeletions: analysis.totalDeletions,
        riskScore: analysis.riskScore,
        riskFormula: analysis.riskFormula,
        scoreBreakdown: analysis.scoreBreakdown,
        apiChanges: analysis.apiChanges,
        dbChanges: analysis.dbChanges,
        middlewareChanges: analysis.middlewareChanges,
        brokenImports: analysis.brokenImports,
        directDependencies: analysis.directDependencies,
        transitiveDependencies: analysis.transitiveDependencies,
        upstreamConsumers: analysis.upstreamConsumers,
        authenticationDependents: analysis.authenticationDependents,
      },
      'PR impact analysis completed',
      201
    );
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
 *   delete:
 *     tags: [Pull Request Intelligence]
 *     summary: Delete a PR analysis report from history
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
 *         description: PR analysis deleted
 */
router.delete(
  '/history/:analysisId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('pr_analyses')
      .delete()
      .eq('id', req.params.analysisId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.analysisId }, 'PR analysis deleted');
  })
);

export default router;
