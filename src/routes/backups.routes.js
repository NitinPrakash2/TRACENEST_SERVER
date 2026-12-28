import { Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireRole } from '../middleware/rbac.middleware.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { listBackups, runDatabaseBackup } from '../services/backup.service.js';
import { enqueueJob, getQueueStats } from '../services/jobQueue.service.js';

const router = Router();

/**
 * @openapi
 * /api/backups:
 *   get:
 *     tags: [Health]
 *     summary: Admin only — list automated database backup archives
 */
router.get(
  '/',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (_req, res) => {
    const backups = await listBackups();
    return sendSuccess(res, { total: backups.length, backups });
  })
);

/**
 * @openapi
 * /api/backups/run:
 *   post:
 *     tags: [Health]
 *     summary: Admin only — trigger an immediate compressed database backup
 */
router.post(
  '/run',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    if (req.query.sync === 'true') {
      const result = await runDatabaseBackup('manual');
      return sendSuccess(res, result, 'Backup completed successfully', 201);
    }

    const job = enqueueJob({
      type: 'database_backup',
      label: 'Manual compressed Supabase backup',
      handler: () => runDatabaseBackup('manual'),
      maxAttempts: 2,
    });
    return sendSuccess(res, job, 'Backup queued in background', 202);
  })
);

/**
 * @openapi
 * /api/backups/queue:
 *   get:
 *     tags: [Health]
 *     summary: Admin only — inspect live background job queue stats
 */
router.get(
  '/queue',
  requireAuth,
  requireRole('admin'),
  (_req, res) => sendSuccess(res, getQueueStats())
);

export default router;
