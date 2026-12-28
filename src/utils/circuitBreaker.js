import { logger } from './logger.js';
import { AppError } from './errors.js';

const registry = new Map();

/**
 * Lightweight 3-state Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN).
 * Prevents cascading timeouts when external services (Gemini AI, GitHub API) degrade.
 */
export function createCircuitBreaker(
  name,
  { failureThreshold = 4, resetTimeoutMs = 30_000, shouldTrip = () => true } = {}
) {
  const state = {
    name,
    status: 'CLOSED', // CLOSED | OPEN | HALF_OPEN
    failures: 0,
    successes: 0,
    totalTrips: 0,
    lastFailureAt: null,
    nextAttemptAt: 0,
    lastError: null,
  };

  registry.set(name, state);

  async function execute(fn) {
    const now = Date.now();

    if (state.status === 'OPEN') {
      if (now < state.nextAttemptAt) {
        const retryInSec = Math.ceil((state.nextAttemptAt - now) / 1000);
        throw new AppError(
          `Service "${name}" is temporarily unavailable (circuit OPEN). Retrying in ${retryInSec}s.`,
          503,
          'CIRCUIT_OPEN'
        );
      }
      state.status = 'HALF_OPEN';
      logger.info(`[CircuitBreaker] "${name}" transitioning OPEN -> HALF_OPEN (probe request).`);
    }

    try {
      const result = await fn();
      if (state.status === 'HALF_OPEN') {
        logger.info(`[CircuitBreaker] "${name}" recovered -> CLOSED.`);
      }
      state.status = 'CLOSED';
      state.failures = 0;
      state.successes += 1;
      state.lastError = null;
      return result;
    } catch (err) {
      if (shouldTrip(err)) {
        state.failures += 1;
        state.lastFailureAt = new Date().toISOString();
        state.lastError = err?.message || String(err);

        if (state.status === 'HALF_OPEN' || state.failures >= failureThreshold) {
          state.status = 'OPEN';
          state.totalTrips += 1;
          state.nextAttemptAt = Date.now() + resetTimeoutMs;
          logger.warn(
            `[CircuitBreaker] "${name}" tripped -> OPEN for ${Math.round(resetTimeoutMs / 1000)}s (failures=${state.failures}).`
          );
        }
      }
      throw err;
    }
  }

  return {
    execute,
    getState: () => ({
      name: state.name,
      status: state.status,
      failures: state.failures,
      successes: state.successes,
      totalTrips: state.totalTrips,
      lastFailureAt: state.lastFailureAt,
      lastError: state.lastError,
    }),
  };
}

export function getAllCircuitStates() {
  const out = {};
  for (const [name, s] of registry.entries()) {
    out[name] = {
      status: s.status,
      failures: s.failures,
      successes: s.successes,
      totalTrips: s.totalTrips,
      lastFailureAt: s.lastFailureAt,
    };
  }
  return out;
}
