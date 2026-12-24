import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import {
  executeRegressionTests,
  findImpactedRegressionTests,
  generateRegressionTestSuite,
} from '../services/regressionTest.service.js';

const router = Router({ mergeParams: true });

const suggestSchema = z.object({
  targetType: z.enum(['repository', 'file', 'endpoint']).default('repository'),
  targetId: z.string().uuid().optional(),
});

const runSchema = z.object({
  suiteId: z.string().uuid().optional(),
  mode: z.enum(['all', 'selected', 'failed', 'impacted']).default('all'),
  selectedIds: z.array(z.string()).optional().default([]),
  changedFiles: z.array(z.string()).optional().default([]),
});

/**
 * Helper to load the latest generated test suite row for a repository.
 */
async function getLatestSuiteRow(supabase, repoId, suiteId = null) {
  let query = supabase
    .from('test_suggestions')
    .select('*')
    .eq('repository_id', repoId);
  if (suiteId) query = query.eq('id', suiteId);
  const { data } = await query.order('created_at', { ascending: false }).limit(10);
  const rows = data || [];
  // Prefer a suite row generated via /generate (contains structured testCases inside edge_cases meta)
  return rows.find((r) => Array.isArray(r.api_tests) && r.api_tests.some((t) => t?.id?.startsWith?.('tc_'))) || rows[0] || null;
}

/**
 * Extract structured test suite object stored in a `test_suggestions` row.
 */
function unpackSuiteRow(row) {
  if (!row) return null;
  const apiCases = (row.api_tests || []).filter((t) => t && t.id && t.assertionType);
  const unitCases = (row.unit_tests || []).filter((t) => t && t.id && t.assertionType);
  const metaNote = (row.coverage_notes || []).find((n) => n && typeof n === 'object' && n.__meta);
  const allCases = [...apiCases, ...unitCases];
  return {
    id: row.id,
    targetName: row.target_name,
    targetType: row.target_type,
    hasExistingTests: row.has_existing_tests,
    createdAt: row.created_at,
    framework: metaNote?.framework || 'node:test',
    frameworkDetected: Boolean(metaNote?.frameworkDetected),
    existingTestFileCount: metaNote?.existingTestFileCount || 0,
    existingTestFiles: metaNote?.existingTestFiles || [],
    skippedDuplicates: metaNote?.skippedDuplicates || [],
    executableCode: metaNote?.executableCode || '',
    testCases: allCases,
    runs: Array.isArray(metaNote?.runs) ? metaNote.runs : [],
    stats: metaNote?.stats || { total: allCases.length, apiTests: apiCases.length, unitTests: unitCases.length, dbTests: 0, duplicatesSkipped: 0 },
  };
}

/**
 * @openapi
 * /api/repositories/{repoId}/tests/generate:
 *   post:
 *     tags: [Automated Test Suggestions]
 *     summary: Generate executable unit, API contract, and DB integrity tests (deduplicated against existing tests)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Executable test suite generated
 */
router.post(
  '/generate',
  requireAuth,
  validate(suggestSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const suite = await generateRegressionTestSuite(repo.id, req.body);

    const apiTests = suite.testCases.filter((t) => t.kind === 'api');
    const unitAndDbTests = suite.testCases.filter((t) => t.kind !== 'api');

    const supabase = getSupabase();
    const { data: saved, error } = await supabase
      .from('test_suggestions')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        target_type: req.body.targetType,
        target_id: req.body.targetId || null,
        target_name: `${repo.full_name} — Regression Suite`,
        file_path: suite.targetFilePath,
        unit_tests: unitAndDbTests,
        api_tests: apiTests,
        edge_cases: suite.skippedDuplicates.map((d) => `Skipped duplicate: ${d.target} (${d.reason})`),
        has_existing_tests: suite.hasExistingTests,
        coverage_notes: [
          {
            __meta: true,
            framework: suite.framework,
            frameworkDetected: suite.frameworkDetected,
            existingTestFileCount: suite.existingTestFileCount,
            existingTestFiles: suite.existingTestFiles,
            skippedDuplicates: suite.skippedDuplicates,
            executableCode: suite.executableCode,
            stats: suite.stats,
            runs: [],
          },
        ],
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, unpackSuiteRow(saved), 'Executable regression test suite generated', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/tests/run:
 *   post:
 *     tags: [Automated Test Suggestions]
 *     summary: Execute generated tests in an isolated temp sandbox (node --test --test-reporter=tap)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Real test execution report with coverage
 */
router.post(
  '/run',
  requireAuth,
  validate(runSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const row = await getLatestSuiteRow(supabase, repo.id, req.body.suiteId || null);
    if (!row) {
      throw new AppError('No generated test suite found. Click "Generate Tests" first.', 404, 'TEST_SUITE_NOT_FOUND');
    }

    const suite = unpackSuiteRow(row);
    let casesToRun = suite.testCases;
    let changedFilesUsed = req.body.changedFiles || [];

    if (req.body.mode === 'selected') {
      const idSet = new Set(req.body.selectedIds || []);
      casesToRun = suite.testCases.filter((tc) => idSet.has(tc.id));
    } else if (req.body.mode === 'failed') {
      const lastRun = suite.runs[0];
      const failedIds = new Set((lastRun?.results || []).filter((r) => r.status === 'failed').map((r) => r.id));
      casesToRun = suite.testCases.filter((tc) => failedIds.has(tc.id));
    } else if (req.body.mode === 'impacted') {
      if (changedFilesUsed.length === 0) {
        const { data: latestPr } = await supabase
          .from('pr_analyses')
          .select('modified_files')
          .eq('repository_id', repo.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        changedFilesUsed = (latestPr?.modified_files || []).map((f) => f.path).filter(Boolean);
      }
      casesToRun = await findImpactedRegressionTests(repo.id, suite.testCases, changedFilesUsed);
    }

    const runReport = await executeRegressionTests(repo.id, casesToRun);
    runReport.mode = req.body.mode;
    runReport.changedFiles = changedFilesUsed.slice(0, 20);

    // Persist run report into existing coverage_notes JSONB (keep latest 15 runs)
    const nextRuns = [runReport, ...suite.runs].slice(0, 15);
    const updatedNotes = [
      {
        __meta: true,
        framework: suite.framework,
        frameworkDetected: suite.frameworkDetected,
        existingTestFileCount: suite.existingTestFileCount,
        existingTestFiles: suite.existingTestFiles,
        skippedDuplicates: suite.skippedDuplicates,
        executableCode: suite.executableCode,
        stats: suite.stats,
        runs: nextRuns,
      },
    ];

    const { error: updErr } = await supabase
      .from('test_suggestions')
      .update({ coverage_notes: updatedNotes })
      .eq('id', row.id);

    if (updErr) throw new AppError(updErr.message, 500, 'DB_ERROR');
    return sendSuccess(res, { suiteId: row.id, run: runReport, runs: nextRuns }, 'Tests executed in isolated sandbox');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/tests/suite:
 *   get:
 *     tags: [Automated Test Suggestions]
 *     summary: Get the latest generated executable test suite and run history
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Latest test suite and runs
 */
router.get(
  '/suite',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const row = await getLatestSuiteRow(supabase, repo.id);
    return sendSuccess(res, row ? unpackSuiteRow(row) : null);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/tests/suggest:
 *   post:
 *     tags: [Automated Test Suggestions]
 *     summary: Generate unit tests, API test scenarios, edge cases, and coverage gaps (legacy compatible)
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Test suggestions generated
 */
router.post(
  '/suggest',
  requireAuth,
  validate(suggestSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { targetType, targetId } = req.body;

    const [{ data: files = [] }, { data: endpoints = [] }, { data: symbols = [] }] = await Promise.all([
      supabase.from('repo_files').select('id, path, name, role, is_test_file').eq('repository_id', repo.id),
      supabase.from('api_endpoints').select('*').eq('repository_id', repo.id),
      supabase.from('code_symbols').select('*').eq('repository_id', repo.id).eq('is_exported', true),
    ]);

    const testFiles = (files || []).filter((f) => f.is_test_file);
    const testFilePathsLower = testFiles.map((t) => t.path.toLowerCase());
    const fileById = new Map((files || []).map((f) => [f.id, f]));

    let targetName = repo.full_name;
    let filePath = null;
    let selectedEndpoints = endpoints || [];
    let selectedSymbols = symbols || [];

    if (targetType === 'file' && targetId) {
      const f = fileById.get(targetId);
      if (!f) throw new AppError('Target file not found.', 404, 'FILE_NOT_FOUND');
      targetName = f.path;
      filePath = f.path;
      selectedEndpoints = (endpoints || []).filter((e) => e.file_id === targetId);
      selectedSymbols = (symbols || []).filter((s) => s.file_id === targetId);
    } else if (targetType === 'endpoint' && targetId) {
      const ep = (endpoints || []).find((e) => e.id === targetId);
      if (!ep) throw new AppError('Target endpoint not found.', 404, 'ENDPOINT_NOT_FOUND');
      targetName = `${ep.method} ${ep.path}`;
      filePath = fileById.get(ep.file_id)?.path || null;
      selectedEndpoints = [ep];
      selectedSymbols = [];
    }

    const hasExistingTests = filePath
      ? testFilePathsLower.some((tp) => tp.includes(filePath.split('/').pop().replace(/\.[a-z]+$/, '').toLowerCase()))
      : testFiles.length > 0;

    const apiTests = [];
    const edgeCases = [];
    for (const ep of selectedEndpoints.slice(0, 20)) {
      apiTests.push({
        endpoint: `${ep.method} ${ep.path}`,
        scenario: 'Valid request returns expected success status and JSON schema',
        expectedStatus: ep.method === 'POST' ? 201 : 200,
      });
      if (ep.auth_required) {
        apiTests.push({
          endpoint: `${ep.method} ${ep.path}`,
          scenario: 'Missing or invalid auth token is rejected',
          expectedStatus: 401,
        });
      }
      if (ep.path_params?.length) {
        edgeCases.push(`Pass invalid/non-existent ${ep.path_params.join(', ')} to ${ep.method} ${ep.path} and assert 400/404.`);
      }
      if (ep.body_fields?.length) {
        edgeCases.push(`Omit required body fields (${ep.body_fields.slice(0, 5).join(', ')}) on ${ep.method} ${ep.path} and assert 400 validation error.`);
      }
    }

    const unitTests = selectedSymbols.slice(0, 20).map((s) => ({
      symbol: s.name,
      kind: s.kind,
      filePath: fileById.get(s.file_id)?.path || null,
      scenario: `Verify ${s.name}(${(s.params || []).join(', ')}) handles valid inputs and boundary conditions.`,
    }));

    const { data: saved, error } = await supabase
      .from('test_suggestions')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        target_type: targetType,
        target_id: targetId || null,
        target_name: targetName,
        file_path: filePath,
        unit_tests: unitTests,
        api_tests: apiTests,
        edge_cases: edgeCases,
        has_existing_tests: hasExistingTests,
        coverage_notes: [],
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, saved, 'Test suggestions generated', 201);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/tests/history:
 *   get:
 *     tags: [Automated Test Suggestions]
 *     summary: List generated test suggestion reports
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Test suggestion history
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('test_suggestions')
      .select('*')
      .eq('repository_id', repo.id)
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

router.delete(
  '/history/:suggestionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('test_suggestions')
      .delete()
      .eq('id', req.params.suggestionId)
      .eq('repository_id', repo.id);
    return sendSuccess(res, { deleted: true, id: req.params.suggestionId }, 'Test report deleted');
  })
);

export default router;
