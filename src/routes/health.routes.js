import { Router } from 'express';
import { getConfigStatus } from '../config/env.js';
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
  });
});

export default router;
