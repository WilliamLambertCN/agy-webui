import zlib from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

export function acceptsGzip(acceptEncoding: string | string[] | undefined): boolean {
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
  if (!raw) return false;
  for (const part of raw.split(',')) {
    const segments = part.trim().toLowerCase().split(';');
    const coding = segments[0]?.trim();
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const [k, v] = segments[i].split('=').map((s) => s.trim());
      if (k === 'q' && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

/**
 * Compresses large JSON API responses with gzip (using Node's built-in zlib)
 * to minimize upstream transfer time over Cloudflare Tunnel / WAN links.
 */
export function createJsonGzipMiddleware(minBytes = 1024, level = 4) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Always advertise Accept-Encoding variance on /api endpoints (RFC 9110 §12.5.5)
    res.vary('Accept-Encoding');

    if (req.method === 'HEAD' || !acceptsGzip(req.headers['accept-encoding'])) {
      next();
      return;
    }

    const origJson = res.json.bind(res);
    let responseCommitted = false;

    res.json = ((body: unknown): Response => {
      if (responseCommitted) {
        return res;
      }
      if (
        res.headersSent ||
        res.writableEnded ||
        res.destroyed ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader('Content-Encoding')
      ) {
        return origJson(body);
      }

      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(body);
      } catch {
        return origJson(body);
      }
      if (serialized === undefined) {
        return origJson(body);
      }

      const raw = Buffer.from(serialized, 'utf8');
      res.vary('Accept-Encoding');

      if (raw.length < minBytes) {
        responseCommitted = true;
        if (!res.getHeader('Content-Type')) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.setHeader('Content-Length', String(raw.length));
        res.end(raw);
        return res;
      }

      responseCommitted = true;
      const committedStatus = res.statusCode;
      zlib.gzip(raw, { level }, (err, compressed) => {
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        try {
          res.statusCode = committedStatus;
          if (!res.getHeader('Content-Type')) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
          }
          if (err || compressed.length >= raw.length) {
            res.setHeader('Content-Length', String(raw.length));
            res.end(raw);
            return;
          }
          res.removeHeader('ETag');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', String(compressed.length));
          res.end(compressed);
        } catch {
          // Guard against late header/socket races crashing the single-process server
        }
      });

      return res;
    }) as Response['json'];

    next();
  };
}
