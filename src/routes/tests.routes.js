import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';

const router = Router({ mergeParams: true });

const suggestSchema = z.object({
  targetType: z.enum(['repository', 'file', 'endpoint']).default('repository'),
  targetId: z.string().uuid().optional(),
});

/**
 * @openapi
 * /api/repositories/{repoId}/tests/suggest:
 *   post:
 *     tags: [Automated Test Suggestions]
 *     summary: Generate unit tests, API test scenarios, edge cases, and coverage gaps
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
 *             properties:
 *               targetType:
 *                 type: string
 *                 enum: [repository, file, endpoint]
 *                 default: repository
 *               targetId:
 *                 type: string
 *                 format: uuid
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

    const coverageNotes = [];
    if (!hasExistingTests) {
      coverageNotes.push('No matching automated test files were detected for this target.');
    }
    if (selectedEndpoints.filter((e) => e.auth_required).length > 0) {
      coverageNotes.push('Auth-protected endpoints detected: prioritize negative authorization tests (401/403).');
    }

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
        coverage_notes: coverageNotes,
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

/**
 * @openapi
 * /api/repositories/{repoId}/tests/history/{suggestionId}:
 *   get:
 *     tags: [Automated Test Suggestions]
 *     summary: Get a specific test suggestion report
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: suggestionId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Test suggestion detail
 */
router.get(
  '/history/:suggestionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('test_suggestions')
      .select('*')
      .eq('id', req.params.suggestionId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!data) throw new AppError('Test suggestion report not found.', 404, 'TEST_SUGGESTION_NOT_FOUND');
    return sendSuccess(res, data);
  })
);

export default router;
