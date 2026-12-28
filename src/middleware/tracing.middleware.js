import crypto from 'node:crypto';
import { logger } from '../utils/logger.js';

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'tracenest-server';
const OTLP_ENDPOINT = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').replace(/\/+$/, '');
const SLOW_SPAN_MS = Number.parseInt(process.env.OTEL_SLOW_SPAN_MS, 10) || 1000;
const FLUSH_INTERVAL_MS = 5000;
const MAX_BATCH = 50;

const spanBuffer = [];
let flushTimer = null;

function parseTraceParent(header) {
  if (!header) return null;
  const m = String(header).trim().match(TRACEPARENT_RE);
  if (!m) return null;
  return { traceId: m[1].toLowerCase(), parentSpanId: m[2].toLowerCase(), flags: m[3].toLowerCase() };
}

function toNanoString(bigintMs) {
  return String(bigintMs);
}

async function flushSpans() {
  if (!OTLP_ENDPOINT || spanBuffer.length === 0) return;
  const batch = spanBuffer.splice(0, MAX_BATCH);

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: SERVICE_NAME } },
            { key: 'deployment.environment', value: { stringValue: process.env.NODE_ENV || 'development' } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'tracenest.http.tracer', version: '1.0.0' },
            spans: batch,
          },
        ],
      },
    ],
  };

  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    await fetch(`${OTLP_ENDPOINT}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).finally(() => clearTimeout(t));
  } catch {
    // Non-blocking: never fail user requests if collector is offline
  }
}

function ensureFlushTimer() {
  if (!OTLP_ENDPOINT || flushTimer) return;
  flushTimer = setInterval(flushSpans, FLUSH_INTERVAL_MS);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

/**
 * Lightweight W3C Trace Context + OpenTelemetry OTLP/HTTP tracing middleware.
 * Propagates `traceparent` & `X-Trace-Id` headers on every request and exports
 * standards-compliant OTLP JSON spans when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
 */
export function openTelemetryTracing() {
  ensureFlushTimer();

  return (req, res, next) => {
    const incoming = parseTraceParent(req.headers.traceparent);
    const traceId = incoming?.traceId || crypto.randomBytes(16).toString('hex');
    const parentSpanId = incoming?.parentSpanId || undefined;
    const spanId = crypto.randomBytes(8).toString('hex');
    const flags = incoming?.flags || '01';

    req.traceId = traceId;
    req.spanId = spanId;
    req.parentSpanId = parentSpanId;

    res.setHeader('traceparent', `00-${traceId}-${spanId}-${flags}`);
    res.setHeader('X-Trace-Id', traceId);

    const startWallNs = BigInt(Date.now()) * 1_000_000n;
    const startHr = process.hrtime.bigint();

    res.on('finish', () => {
      const durationNs = process.hrtime.bigint() - startHr;
      const durationMs = Number(durationNs) / 1_000_000;
      const endWallNs = startWallNs + durationNs;
      const routeLabel = req.route?.path
        ? `${req.baseUrl || ''}${req.route.path}`
        : (req.originalUrl || req.url || '/').split('?')[0];

      if (durationMs >= SLOW_SPAN_MS) {
        logger.warn(
          `[OTel] Slow span ${req.method} ${routeLabel} -> ${res.statusCode} (${durationMs.toFixed(1)}ms) traceId=${traceId}`
        );
      }

      if (!OTLP_ENDPOINT) return;

      const span = {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: `${req.method} ${routeLabel}`,
        kind: 2, // SPAN_KIND_SERVER
        startTimeUnixNano: toNanoString(startWallNs),
        endTimeUnixNano: toNanoString(endWallNs),
        status: { code: res.statusCode >= 500 ? 2 : 1 }, // 2=ERROR, 1=OK
        attributes: [
          { key: 'http.request.method', value: { stringValue: req.method } },
          { key: 'url.path', value: { stringValue: routeLabel } },
          { key: 'http.response.status_code', value: { intValue: res.statusCode } },
          { key: 'http.duration_ms', value: { doubleValue: Number(durationMs.toFixed(2)) } },
          ...(res.getHeader('X-Cache')
            ? [{ key: 'tracenest.cache', value: { stringValue: String(res.getHeader('X-Cache')) } }]
            : []),
          ...(req.userRole
            ? [{ key: 'enduser.role', value: { stringValue: String(req.userRole) } }]
            : []),
        ],
      };

      if (spanBuffer.length < 500) spanBuffer.push(span);
    });

    return next();
  };
}
