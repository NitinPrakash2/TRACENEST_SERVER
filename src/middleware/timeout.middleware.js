const LONG_RUNNING_RE = /\/(assistant|analyze|prs|bugs|tests|impact)\b/i;

const DEFAULT_TIMEOUT_MS = Number.parseInt(process.env.API_TIMEOUT_MS, 10) || 30_000;
const LONG_TIMEOUT_MS = Number.parseInt(process.env.API_LONG_TIMEOUT_MS, 10) || 90_000;

/**
 * Global Express request timeout middleware.
 * Returns HTTP 504 if a handler takes longer than its allowed budget,
 * and always clears timers on finish/close to avoid leaks.
 */
export function apiTimeout() {
  return (req, res, next) => {
    const isLongRoute = LONG_RUNNING_RE.test(req.originalUrl || req.url || '');
    const timeoutMs = isLongRoute ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (res.headersSent) return;
      timedOut = true;
      res.status(504).json({
        success: false,
        error: {
          code: 'REQUEST_TIMEOUT',
          message: `Request timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`,
        },
      });
    }, timeoutMs);

    const cleanup = () => clearTimeout(timer);
    res.on('finish', cleanup);
    res.on('close', cleanup);

    // Guard helper so late handlers know response already ended
    req.timedOut = () => timedOut;
    return next();
  };
}
