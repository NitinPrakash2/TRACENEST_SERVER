import { Router } from 'express';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import { buildVerifiedDatabaseMap } from '../services/databaseMap.service.js';
import { detectFrameworksFromPackageJson } from '../services/analyzers/fileClassifier.js';
import { getOrSetCache } from '../services/cache.service.js';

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
    const payload = await getOrSetCache(res, `tn:repo:${repo.id}:dashboard`, 120, async () => {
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
      { data: latestTestRow },
      { data: pkgFiles = [] },
      verifiedDbMap,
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
      supabase.from('test_suggestions').select('coverage_notes').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(3),
      supabase.from('repo_files').select('path, content').eq('repository_id', repo.id).ilike('path', '%package.json'),
      buildVerifiedDatabaseMap(repo.id).catch(() => null),
    ]);

    // Dynamically detect & verify complete tech stack using shared analyzer detector
    const detectedFromPkg = new Set();
    for (const f of pkgFiles || []) {
      for (const fw of detectFrameworksFromPackageJson(f.content || '')) {
        detectedFromPkg.add(fw);
      }
    }

    const frameworkSet = new Set(detectedFromPkg);
    for (const fw of repo.frameworks || []) {
      const lower = String(fw).toLowerCase();
      // Remove stale/false Prisma or Mongoose pills when package.json is present and doesn't include them
      if (detectedFromPkg.size > 0 && (lower === 'prisma' || lower === 'mongoose')) {
        if (!detectedFromPkg.has(fw)) continue;
      }
      frameworkSet.add(fw);
    }

    // Ensure Node.js appears when backend JS frameworks exist even on older analyses
    if (frameworkSet.has('Express') || frameworkSet.has('Mongoose') || frameworkSet.has('Fastify') || frameworkSet.has('NestJS')) {
      frameworkSet.add('Node.js');
    }

    const verifiedFrameworks = [...frameworkSet];

    // Latest real test execution summary (if tests have been run)
    let latestTestSummary = null;
    for (const row of latestTestRow || []) {
      const meta = (row.coverage_notes || []).find((n) => n && typeof n === 'object' && n.__meta);
      if (meta?.runs?.[0]?.summary) {
        latestTestSummary = meta.runs[0].summary;
        break;
      }
    }

    const dbModelsCount = verifiedDbMap?.stats?.modelCount ?? (modelsCount || 0);
    const dbRelsCount = verifiedDbMap?.stats?.relationshipCount ?? (relationshipsCount || 0);
    const dbArrayRefs = verifiedDbMap?.stats?.arrayRefCount ?? 0;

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

    return {
      repository: {
        id: repo.id,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch,
        languages: repo.languages,
        frameworks: verifiedFrameworks,
        fileCount: filesCount || 0,
        totalLoc: repo.total_loc,
        lastAnalyzedAt: repo.last_analyzed_at,
        architectureSummary: repo.architecture_summary,
      },
      metrics: {
        endpoints: endpointsCount || 0,
        protectedEndpoints: protectedEndpointsCount || 0,
        duplicateEndpoints: duplicateEndpointsCount || 0,
        dbModels: dbModelsCount,
        dbRelationships: dbRelsCount,
        dbArrayRefs,
        frontendApiLinks: frontendLinksCount || 0,
        impactReports: impactReportsCount || 0,
        prAnalyses: prAnalysesCount || 0,
        bugInvestigations: bugInvestigationsCount || 0,
        aiConversations: aiConversationsCount || 0,
        latestTestSummary,
      },
      health: {
        score: healthScore,
        largestFiles: largeFiles || [],
        insights: healthInsights,
      },
      latestAnalysisJob: latestJob || null,
    };
    });
    return sendSuccess(res, payload);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/dashboard/health:
 *   get:
 *     tags: [Dashboard]
 *     summary: Detailed codebase health insights (orphaned files, large files, duplicate APIs, missing tests)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Detailed health report
 */
router.get(
  '/health',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [{ data: files = [] }, { data: deps = [] }, { data: endpoints = [] }] = await Promise.all([
      supabase.from('repo_files').select('id, path, role, loc, is_entry_point, is_test_file').eq('repository_id', repo.id),
      supabase.from('file_dependencies').select('source_file_id, target_file_id').eq('repository_id', repo.id).not('target_file_id', 'is', null),
      supabase.from('api_endpoints').select('id, method, path, is_duplicate, auth_required').eq('repository_id', repo.id),
    ]);

    const inboundSet = new Set((deps || []).map((d) => d.target_file_id));
    const orphanedFiles = (files || [])
      .filter((f) => !f.is_entry_point && !f.is_test_file && !inboundSet.has(f.id))
      .map((f) => ({ path: f.path, role: f.role, loc: f.loc }));

    const largeFiles = (files || [])
      .filter((f) => f.loc >= 300)
      .sort((a, b) => b.loc - a.loc)
      .map((f) => ({ path: f.path, role: f.role, loc: f.loc }));

    const duplicateEndpoints = (endpoints || []).filter((e) => e.is_duplicate);
    const testFiles = (files || []).filter((f) => f.is_test_file);

    return sendSuccess(res, {
      totalFiles: (files || []).length,
      testFileCount: testFiles.length,
      orphanedFiles: orphanedFiles.slice(0, 30),
      largeFiles: largeFiles.slice(0, 20),
      duplicateEndpoints,
      unprotectedEndpointCount: (endpoints || []).filter((e) => !e.auth_required).length,
      protectedEndpointCount: (endpoints || []).filter((e) => e.auth_required).length,
    });
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/dashboard/history:
 *   get:
 *     tags: [Dashboard]
 *     summary: Unified activity timeline across analysis jobs, impact reports, PR reviews, bugs, and AI chats
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Unified activity history
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();

    const [
      { data: jobs = [] },
      { data: impacts = [] },
      { data: prs = [] },
      { data: bugs = [] },
      { data: chats = [] },
    ] = await Promise.all([
      supabase.from('analysis_jobs').select('id, status, branch, created_at').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(10),
      supabase.from('impact_reports').select('id, input_type, risk_level, created_at').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(10),
      supabase.from('pr_analyses').select('id, pr_number, title, risk_level, created_at').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(10),
      supabase.from('bug_investigations').select('id, error_message, created_at').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(10),
      supabase.from('ai_conversations').select('id, title, created_at').eq('repository_id', repo.id).order('created_at', { ascending: false }).limit(10),
    ]);

    const timeline = [
      ...(jobs || []).map((j) => ({ type: 'analysis_job', id: j.id, title: `Analysis (${j.branch}) - ${j.status}`, createdAt: j.created_at })),
      ...(impacts || []).map((i) => ({ type: 'impact_report', id: i.id, title: `Impact (${i.input_type}) - ${i.risk_level}`, createdAt: i.created_at })),
      ...(prs || []).map((p) => ({ type: 'pr_analysis', id: p.id, title: `PR #${p.pr_number}: ${p.title}`, createdAt: p.created_at })),
      ...(bugs || []).map((b) => ({ type: 'bug_investigation', id: b.id, title: b.error_message.slice(0, 80), createdAt: b.created_at })),
      ...(chats || []).map((c) => ({ type: 'ai_conversation', id: c.id, title: c.title, createdAt: c.created_at })),
    ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return sendSuccess(res, timeline.slice(0, 40));
  })
);

export default router;
