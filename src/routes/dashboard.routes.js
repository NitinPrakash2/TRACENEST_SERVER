import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';

const router = Router({ mergeParams: true });

/**
 * @openapi
 * /api/repositories/{repoId}/dashboard:
 *   get:
 *     tags: [Dashboard]
 *     summary: Unified repository dashboard overview, language distribution, history counts, and codebase health score
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Unified dashboard payload
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [
      { count: filesCount },
      { count: endpointsCount },
      { count: duplicateEndpointsCount },
      { count: protectedEndpointsCount },
      { count: modelsCount },
      { count: relationshipsCount },
      { count: frontendLinksCount },
      { count: impactReportsCount },
      { count: prAnalysesCount },
      { count: bugInvestigationsCount },
      { count: aiConversationsCount },
      { data: largeFiles = [] },
      { data: latestJob },
    ] = await Promise.all([
      supabase.from('repo_files').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('api_endpoints').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('api_endpoints').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id).eq('is_duplicate', true),
      supabase.from('api_endpoints').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id).eq('auth_required', true),
      supabase.from('db_models').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('db_relationships').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('api_frontend_links').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('impact_reports').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('pr_analyses').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('bug_investigations').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('ai_conversations').select('*', { count: 'exact', head: true }).eq('repository_id', repo.id),
      supabase.from('repo_files').select('path, loc, role').eq('repository_id', repo.id).order('loc', { ascending: false }).limit(5),
      supabase.from('analysis_jobs').select('*').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ]);

    const testFileCount = repo.architecture_summary?.testFileCount || 0;
    let healthScore = 100;
    const healthInsights = [];

    if ((duplicateEndpointsCount || 0) > 0) {
      healthScore -= Math.min(25, duplicateEndpointsCount * 5);
      healthInsights.push(`${duplicateEndpointsCount} duplicate or conflicting API endpoint(s) detected.`);
    }
    if ((largeFiles || []).some((f) => f.loc > 500)) {
      healthScore -= 10;
      healthInsights.push('One or more files exceed 500 LOC; consider modularizing.');
    }
    if (testFileCount === 0 && (filesCount || 0) > 0) {
      healthScore -= 15;
      healthInsights.push('No automated test files detected in the repository.');
    }
    healthScore = Math.max(0, healthScore);

    return sendSuccess(res, {
      repository: {
        id: repo.id,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch,
        languages: repo.languages,
        frameworks: repo.frameworks,
        fileCount: filesCount || 0,
        totalLoc: repo.total_loc,
        lastAnalyzedAt: repo.last_analyzed_at,
        architectureSummary: repo.architecture_summary,
      },
      metrics: {
        endpoints: endpointsCount || 0,
        protectedEndpoints: protectedEndpointsCount || 0,
        duplicateEndpoints: duplicateEndpointsCount || 0,
        dbModels: modelsCount || 0,
        dbRelationships: relationshipsCount || 0,
        frontendApiLinks: frontendLinksCount || 0,
        impactReports: impactReportsCount || 0,
        prAnalyses: prAnalysesCount || 0,
        bugInvestigations: bugInvestigationsCount || 0,
        aiConversations: aiConversationsCount || 0,
      },
      health: {
        score: healthScore,
        largestFiles: largeFiles || [],
        insights: healthInsights,
      },
      latestAnalysisJob: latestJob || null,
    });
  })
);

export default router;
