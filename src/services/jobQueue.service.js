import crypto from 'node:crypto';
import { logger } from '../utils/logger.js';

const CONCURRENCY = Math.max(1, Number.parseInt(process.env.JOB_QUEUE_CONCURRENCY, 10) || 2);
const MAX_HISTORY = 50;

const queue = [];
const activeJobs = new Map();
const recentJobs = [];
const counters = { completed: 0, failed: 0, retried: 0 };

function recordRecent(entry) {
  recentJobs.unshift(entry);
  if (recentJobs.length > MAX_HISTORY) recentJobs.pop();
}

function drain() {
  while (activeJobs.size < CONCURRENCY && queue.length > 0) {
    const job = queue.shift();
    activeJobs.set(job.id, job);
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    job.attempts += 1;

    Promise.resolve()
      .then(() => job.handler())
      .then((result) => {
        job.status = 'completed';
        job.finishedAt = new Date().toISOString();
        job.resultSummary = result && typeof result === 'object' ? { ok: true, fileName: result.fileName } : { ok: true };
        counters.completed += 1;
        recordRecent(serializeJob(job));
      })
      .catch((err) => {
        job.lastError = err?.message || String(err);
        if (job.attempts < job.maxAttempts) {
          counters.retried += 1;
          job.status = 'queued';
          const delayMs = Math.min(5000, 1000 * 2 ** (job.attempts - 1));
          logger.warn(
            `[JobQueue] Retrying "${job.type}" (${job.id}) attempt ${job.attempts + 1}/${job.maxAttempts} in ${delayMs}ms: ${job.lastError}`
          );
          const retryTimer = setTimeout(() => {
            queue.push(job);
            drain();
          }, delayMs);
          if (typeof retryTimer.unref === 'function') retryTimer.unref();
        } else {
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          counters.failed += 1;
          logger.error(`[JobQueue] Job "${job.type}" (${job.id}) failed permanently: ${job.lastError}`);
          recordRecent(serializeJob(job));
        }
      })
      .finally(() => {
        activeJobs.delete(job.id);
        drain();
      });
  }
}

function serializeJob(job) {
  return {
    id: job.id,
    type: job.type,
    label: job.label,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    lastError: job.lastError || null,
  };
}

/**
 * Enqueues heavy async work so HTTP requests respond immediately without blocking users.
 */
export function enqueueJob({ type, label, handler, maxAttempts = 2 }) {
  const job = {
    id: crypto.randomUUID(),
    type,
    label: label || type,
    handler,
    maxAttempts: Math.max(1, maxAttempts),
    attempts: 0,
    status: 'queued',
    createdAt: new Date().toISOString(),
  };

  queue.push(job);
  logger.info(`[JobQueue] Enqueued "${job.type}" (${job.id}) — queue depth: ${queue.length}`);
  setImmediate(drain);
  return serializeJob(job);
}

export function getQueueStats() {
  return {
    concurrency: CONCURRENCY,
    queued: queue.length,
    running: activeJobs.size,
    completed: counters.completed,
    failed: counters.failed,
    retried: counters.retried,
    activeJobs: [...activeJobs.values()].map(serializeJob),
    pendingJobs: queue.map(serializeJob),
    recentJobs: recentJobs.slice(0, 15),
  };
}
