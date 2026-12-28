import zlib from 'node:zlib';

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_RE =
  /^(?:application\/(?:json|javascript|xml|x-javascript)|text\/|image\/svg\+xml)/i;

/**
 * Lightweight zero-dependency Express compression middleware.
 * Prefers Brotli (`br`, quality 4 — optimal speed/ratio for JSON APIs)
 * and falls back to `gzip` when clients do not advertise `br`.
 */
export function brotliCompression() {
  return (req, res, next) => {
    if (req.method === 'HEAD') return next();

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const useBrotli = /\bbr\b/i.test(acceptEncoding);
    const useGzip = !useBrotli && /\bgzip\b/i.test(acceptEncoding);
    if (!useBrotli && !useGzip) return next();

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    function compressAndSend(buffer, contentType) {
      if (
        res.headersSent ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader('Content-Encoding') ||
        /no-transform/i.test(String(res.getHeader('Cache-Control') || '')) ||
        !COMPRESSIBLE_RE.test(contentType) ||
        buffer.length < MIN_COMPRESS_BYTES
      ) {
        return false;
      }

      const encoding = useBrotli ? 'br' : 'gzip';
      const done = (err, compressed) => {
        if (err || !compressed || compressed.length >= buffer.length) {
          originalSend(buffer);
          return;
        }
        res.setHeader('Content-Encoding', encoding);
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.length);
        res.end(compressed);
      };

      if (useBrotli) {
        zlib.brotliCompress(
          buffer,
          {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
              [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
            },
          },
          done
        );
      } else {
        zlib.gzip(buffer, { level: zlib.constants.Z_DEFAULT_COMPRESSION }, done);
      }

      return true;
    }

    res.json = (body) => {
      if (body === undefined) return originalJson(body);
      const serialized = JSON.stringify(body);
      const buf = Buffer.from(serialized, 'utf8');
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      if (compressAndSend(buf, String(res.getHeader('Content-Type')))) {
        return res;
      }
      return originalSend(buf);
    };

    res.send = (body) => {
      if (typeof body === 'string' || Buffer.isBuffer(body)) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const ct = String(res.getHeader('Content-Type') || 'text/plain; charset=utf-8');
        if (compressAndSend(buf, ct)) {
          return res;
        }
      }
      return originalSend(body);
    };

    return next();
  };
}
