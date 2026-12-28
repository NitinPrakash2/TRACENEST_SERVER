import { env, getConfigStatus } from './config/env.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';
import { startAutomatedBackupScheduler } from './services/backup.service.js';

const app = createApp();

const isPrimaryScheduler = process.env.IS_PRIMARY_SCHEDULER !== 'false';
let isShuttingDown = false;

export function isServerShuttingDown() {
  return isShuttingDown;
}

const server = app.listen(env.port, () => {
  const status = getConfigStatus();
  logger.info(
    `TraceNest server running at http://localhost:${env.port} (pid=${process.pid}, scheduler=${isPrimaryScheduler})`
  );
  logger.info(`Swagger UI available at http://localhost:${env.port}/api-docs`);
  logger.info('Config status:', status);
});

// Protect against hung sockets and slow-client attacks
server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;
server.requestTimeout = 95_000;

if (isPrimaryScheduler) {
  startAutomatedBackupScheduler();
}

function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info(`[Server] Received ${signal} (pid=${process.pid}). Draining in-flight requests...`);
  server.close(() => {
    logger.info(`[Server] Closed cleanly (pid=${process.pid}).`);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
