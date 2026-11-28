import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, Response } from 'express';

const COOKIE_NAME = 'agy_webui_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days

interface RateRecord {
  count: number;
  resetAt: number;
}

export class AuthService {
  private readonly tokenDigest: Buffer;
  private readonly signingKey: Buffer;
  private readonly loginAttempts = new Map<string, RateRecord>();
  private sessionEpoch = 1;

  constructor(authToken: string) {
    this.tokenDigest = crypto.createHash('sha256').update(authToken, 'utf8').digest();
    this.signingKey = crypto.createHash('sha256').update(`agy-webui-cookie-v1:${authToken}`, 'utf8').digest();
  }

  verifyRawToken(candidate: string): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    const candidateDigest = crypto.createHash('sha256').update(candidate.trim(), 'utf8').digest();
    return crypto.timingSafeEqual(this.tokenDigest, candidateDigest);
  }

  revokeAllSessions(): void {
    this.sessionEpoch += 1;
  }

  createSessionCookieValue(nowMs: number = Date.now()): string {
    const iat = Math.floor(nowMs / 1000);
    const payload = `v2.${this.sessionEpoch}.${iat}`;
    const sig = crypto.createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifySessionCookieValue(value: string | undefined, nowMs: number = Date.now()): boolean {
    if (!value) return false;
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== 'v2') return false;
    const epoch = Number(parts[1]);
    const iat = Number(parts[2]);
    if (!Number.isInteger(epoch) || epoch !== this.sessionEpoch) return false;
    if (!Number.isFinite(iat)) return false;
    const nowSec = Math.floor(nowMs / 1000);
    if (nowSec - iat > SESSION_MAX_AGE_SEC || iat > nowSec + 300) return false;

    const payload = `${parts[0]}.${parts[1]}.${parts[2]}`;
    const expectedSig = crypto.createHmac('sha256', this.signingKey).update(payload).digest();
    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(parts[3], 'base64url');
    } catch {
      return false;
    }
    if (actualSig.length !== expectedSig.length) return false;
    return crypto.timingSafeEqual(expectedSig, actualSig);
  }

  isAuthenticatedRequest(req: IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      if (this.verifyRawToken(authHeader.slice(7))) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    return this.verifySessionCookieValue(cookies[COOKIE_NAME]);
  }

  setSessionCookie(res: Response, req?: IncomingMessage): void {
    const value = this.createSessionCookieValue();
    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=${SESSION_MAX_AGE_SEC}`
    );
  }

  clearSessionCookie(res: Response, req?: IncomingMessage): void {
    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=0`);
  }

  checkLoginRateLimit(ip: string, nowMs: number = Date.now()): { allowed: boolean; retryAfterSec?: number } {
    this.pruneLoginAttempts(nowMs);
    const key = ip || 'unknown';
    const existing = this.loginAttempts.get(key);
    const windowMs = 10 * 60 * 1000;
    const maxAttempts = 15;

    if (!existing || nowMs >= existing.resetAt) {
      this.loginAttempts.set(key, { count: 1, resetAt: nowMs + windowMs });
      return { allowed: true };
    }
    if (existing.count >= maxAttempts) {
      return { allowed: false, retryAfterSec: Math.ceil((existing.resetAt - nowMs) / 1000) };
    }
    existing.count += 1;
    return { allowed: true };
  }

  private pruneLoginAttempts(nowMs: number): void {
    if (this.loginAttempts.size <= 500) return;
    for (const [k, rec] of this.loginAttempts.entries()) {
      if (nowMs >= rec.resetAt) {
        this.loginAttempts.delete(k);
      }
    }
    while (this.loginAttempts.size > 2000) {
      const oldestKey = this.loginAttempts.keys().next().value;
      if (oldestKey === undefined) break;
      this.loginAttempts.delete(oldestKey);
    }
  }

  clearLoginRateLimit(ip: string): void {
    this.loginAttempts.delete(ip || 'unknown');
  }

  requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (this.isAuthenticatedRequest(req)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}

export function isHttpsRequest(req: IncomingMessage | undefined): boolean {
  if (!req) return false;
  if ('secure' in req && Boolean((req as Request).secure)) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}
