import os from 'node:os';
import { Router } from 'express';
import { getConfigStatus } from '../config/env.js';
import { getCacheStatus } from '../config/redis.js';
import { getQueueStats } from '../services/jobQueue.service.js';
import { getAllCircuitStates } from '../utils/circuitBreaker.js';
import { getSupabase } from '../config/supabase.js';
import { getOrSetCache } from '../services/cache.service.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';

const router = Router();

/**
 * @openapi
 * /api/health:
 *   get:
 *     tags: [Health]
 *     summary: Server health and configuration status
 *     security: []
 *     responses:
 *       200:
 *         description: Server is running
 */
router.get('/', (_req, res) => {
  return sendSuccess(res, {
    service: 'tracenest-server',
    status: 'healthy',
    timestamp: new Date().toISOString(),
    config: getConfigStatus(),
    cache: getCacheStatus(),
    circuitBreakers: getAllCircuitStates(),
    instance: {
      pid: process.pid,
      worker: process.env.WORKER_INDEX || 'single',
      host: os.hostname(),
    },
    queue: (() => {
      const q = getQueueStats();
      return {
        concurrency: q.concurrency,
        queued: q.queued,
        running: q.running,
        completed: q.completed,
        failed: q.failed,
      };
    })(),
  });
});

/**
 * @openapi
 * /api/health/ready:
 *   get:
 *     tags: [Health]
 *     summary: Load-balancer / Kubernetes readiness probe
 *     security: []
 */
router.get('/ready', (_req, res) => {
  return sendSuccess(res, {
    ready: true,
    pid: process.pid,
    worker: process.env.WORKER_INDEX || 'single',
    host: os.hostname(),
    uptimeSeconds: Math.round(process.uptime()),
  });
});

/**
 * @openapi
 * /api/health/stats:
 *   get:
 *     tags: [Health]
 *     summary: Public aggregate platform stats (for Landing Page — no private repo data exposed)
 *     security: []
 *     responses:
 *       200:
 *         description: Real aggregate counts from Supabase
 */
router.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    const payload = await getOrSetCache(res, 'tn:health:stats', 60, async () => {
      const supabase = getSupabase();
      const [
        { count: repositories },
        { count: filesAnalyzed },
        { count: apisDiscovered },
        { count: dbModels },
        { count: connections },
      ] = await Promise.all([
        supabase.from('repositories').select('*', { count: 'exact', head: true }),
        supabase.from('repo_files').select('*', { count: 'exact', head: true }),
        supabase.from('api_endpoints').select('*', { count: 'exact', head: true }),
        supabase.from('db_models').select('*', { count: 'exact', head: true }),
        supabase.from('file_dependencies').select('*', { count: 'exact', head: true }),
      ]);

      return {
        repositories: repositories || 0,
        filesAnalyzed: filesAnalyzed || 0,
        apisDiscovered: apisDiscovered || 0,
        dbModels: dbModels || 0,
        connections: connections || 0,
      };
    });

    return sendSuccess(res, payload);
  })
);

export default router;
