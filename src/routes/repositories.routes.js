import { Router } from 'express';
import { z } from 'zod';
import { getSupabase } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireMinRole } from '../middleware/rbac.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { asyncHandler, AppError } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { getOwnedRepository } from '../utils/repoAccess.js';
import {
  getRepositoryMetadata,
  getUserGitHubToken,
  parseGitHubRepoInput,
} from '../services/github.service.js';
import { runRepositoryAnalysisJob } from '../services/analyzers/analysisRunner.js';
import { invalidateRepoCache } from '../services/cache.service.js';
import { enqueueJob } from '../services/jobQueue.service.js';

const router = Router();

const importRepoSchema = z.object({
  repository: z.string().min(3, 'Provide "owner/repo" or GitHub URL'),
  branch: z.string().optional(),
  autoAnalyze: z.boolean().optional().default(true),
});

const analyzeSchema = z.object({
  branch: z.string().optional(),
});

/**
 * @openapi
 * /api/repositories:
 *   post:
 *     tags: [Repositories]
 *     summary: Connect and import a GitHub repository (optionally triggers async analysis)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [repository]
 *             properties:
 *               repository:
 *                 type: string
 *                 example: expressjs/express
 *               branch:
 *                 type: string
 *               autoAnalyze:
 *                 type: boolean
 *                 default: true
 *     responses:
 *       201:
 *         description: Repository imported
 */
router.post(
  '/',
  requireAuth,
  requireMinRole('developer'),
  validate(importRepoSchema),
  asyncHandler(async (req, res) => {
    const { owner, name } = parseGitHubRepoInput(req.body.repository);
    const token = await getUserGitHubToken(req.user.id);
    const meta = await getRepositoryMetadata(owner, name, token);
    const branch = req.body.branch || meta.default_branch || 'main';

    const supabase = getSupabase();
    const { data: repo, error } = await supabase
      .from('repositories')
      .upsert(
        {
          user_id: req.user.id,
          github_repo_id: String(meta.id),
          owner: meta.owner.login,
          name: meta.name,
          full_name: meta.full_name,
          description: meta.description || null,
          default_branch: branch,
          is_private: Boolean(meta.private),
          html_url: meta.html_url,
        },
        { onConflict: 'user_id,full_name' }
      )
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');

    let job = null;
    if (req.body.autoAnalyze) {
      const { data: createdJob, error: jobError } = await supabase
        .from('analysis_jobs')
        .insert({
          repository_id: repo.id,
          user_id: req.user.id,
          branch,
          status: 'queued',
          progress: 0,
          current_step: 'Queued',
        })
        .select('*')
        .single();

      if (jobError) throw new AppError(jobError.message, 500, 'DB_ERROR');
      job = createdJob;

      // Enqueue analysis in background worker pool (bounded concurrency + retries)
      enqueueJob({
        type: 'repo_analysis',
        label: `Analyze ${repo.full_name} (${branch})`,
        handler: () => runRepositoryAnalysisJob(job.id, repo, req.user.id, branch),
        maxAttempts: 2,
      });
    }

    return sendSuccess(res, { repository: repo, analysisJob: job }, 'Repository imported', 201);
  })
);

/**
 * @openapi
 * /api/repositories:
 *   get:
 *     tags: [Repositories]
 *     summary: List all connected repositories for the authenticated user
 *     responses:
 *       200:
 *         description: Connected repositories
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('repositories')
      .select('*')
      .eq('user_id', req.user.id)
      .order('updated_at', { ascending: false });

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    return sendSuccess(res, data || []);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}:
 *   get:
 *     tags: [Repositories]
 *     summary: Get repository details and latest analysis summary
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Repository details
 */
router.get(
  '/:repoId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    return sendSuccess(res, repo);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}:
 *   patch:
 *     tags: [Repositories]
 *     summary: Update repository default branch or description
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
 *               defaultBranch:
 *                 type: string
 *               description:
 *                 type: string
 *     responses:
 *       200:
 *         description: Repository updated
 */
router.patch(
  '/:repoId',
  requireAuth,
  requireMinRole('developer'),
  validate(
    z.object({
      defaultBranch: z.string().min(1).optional(),
      description: z.string().max(500).optional(),
    })
  ),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const patch = {};
    if (req.body.defaultBranch !== undefined) patch.default_branch = req.body.defaultBranch;
    if (req.body.description !== undefined) patch.description = req.body.description;

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('repositories')
      .update(patch)
      .eq('id', repo.id)
      .eq('user_id', req.user.id)
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    await invalidateRepoCache(repo.id);
    return sendSuccess(res, data, 'Repository updated');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}:
 *   delete:
 *     tags: [Repositories]
 *     summary: Delete a connected repository and all associated analysis data
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Repository deleted
 */
router.delete(
  '/:repoId',
  requireAuth,
  requireMinRole('developer'),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    await supabase
      .from('repositories')
      .delete()
      .eq('id', repo.id)
      .eq('user_id', req.user.id);
    await invalidateRepoCache(repo.id);
    return sendSuccess(res, { deleted: true, id: repo.id }, 'Repository deleted');
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/analyze:
 *   post:
 *     tags: [Repositories]
 *     summary: Trigger a fresh asynchronous codebase, API, and database analysis job
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               branch:
 *                 type: string
 *     responses:
 *       202:
 *         description: Analysis job queued
 */
router.post(
  '/:repoId/analyze',
  requireAuth,
  requireMinRole('developer'),
  validate(analyzeSchema),
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const branch = req.body.branch || repo.default_branch || 'main';
    const supabase = getSupabase();

    const { data: job, error } = await supabase
      .from('analysis_jobs')
      .insert({
        repository_id: repo.id,
        user_id: req.user.id,
        branch,
        status: 'queued',
        progress: 0,
        current_step: 'Queued',
      })
      .select('*')
      .single();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    await invalidateRepoCache(repo.id);

    enqueueJob({
      type: 'repo_analysis',
      label: `Analyze ${repo.full_name} (${branch})`,
      handler: () => runRepositoryAnalysisJob(job.id, repo, req.user.id, branch),
      maxAttempts: 2,
    });

    return sendSuccess(res, job, 'Analysis job queued', 202);
  })
);

/**
 * @openapi
 * /api/repositories/{repoId}/jobs:
 *   get:
 *     tags: [Repositories]
 *     summary: Get analysis job history for a repository
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Analysis jobs list
 */
router.get(
  '/:repoId/jobs',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('analysis_jobs')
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
 * /api/repositories/{repoId}/jobs/{jobId}:
 *   get:
 *     tags: [Repositories]
 *     summary: Get live status, progress, logs, and errors for a specific analysis job
 *     parameters:
 *       - in: path
 *         name: repoId
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: jobId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Analysis job status
 */
router.get(
  '/:repoId/jobs/:jobId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const repo = await getOwnedRepository(req.params.repoId, req.user.id);
    const supabase = getSupabase();
    const { data: job, error } = await supabase
      .from('analysis_jobs')
      .select('*')
      .eq('id', req.params.jobId)
      .eq('repository_id', repo.id)
      .maybeSingle();

    if (error) throw new AppError(error.message, 500, 'DB_ERROR');
    if (!job) throw new AppError('Analysis job not found.', 404, 'JOB_NOT_FOUND');
    return sendSuccess(res, job);
  })
);

export default router;
