import cluster from 'node:cluster';
import os from 'node:os';
import { logger } from './utils/logger.js';

function getWorkerCount() {
  const raw = String(process.env.CLUSTER_WORKERS || 'auto').trim().toLowerCase();
  if (raw === 'auto' || !raw) {
    const cores = typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length;
    return Math.max(1, Math.min(4, cores || 2));
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
}

if (cluster.isPrimary) {
  const workerCount = getWorkerCount();
  let shuttingDown = false;

  logger.info(
    `[Cluster] Primary PID ${process.pid} starting ${workerCount} worker(s) for horizontal scaling...`
  );

  for (let i = 0; i < workerCount; i++) {
    // Only worker #1 runs recurring scheduled jobs (avoids duplicate backups across workers)
    cluster.fork({
      WORKER_INDEX: String(i + 1),
      IS_PRIMARY_SCHEDULER: i === 0 ? 'true' : 'false',
    });
  }

  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) return;
    logger.warn(
      `[Cluster] Worker PID ${worker.process.pid} exited (code=${code}, signal=${signal}). Spawning replacement...`
    );
    cluster.fork({
      WORKER_INDEX: String(worker.id),
      IS_PRIMARY_SCHEDULER: worker.id === 1 ? 'true' : 'false',
    });
  });

  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[Cluster] Received ${signal}. Gracefully stopping all workers...`);
    for (const id of Object.keys(cluster.workers || {})) {
      cluster.workers[id]?.kill('SIGTERM');
    }
    setTimeout(() => process.exit(0), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} else {
  // Each worker runs the exact same stateless TraceNest Express server
  await import('./server.js');
}
