import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

const COOKIE_NAME = 'agy_webui_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 15;
const DEFAULT_GLOBAL_AUTH_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_GLOBAL_AUTH_FAILURES = 60;

export type TrustProxyMode = 'off' | 'loopback' | 'cloudflare';

export interface AuthServiceOptions {
  globalMaxFailures?: number;
  globalWindowMs?: number;
  /** Optional path to persist monotonic sessionEpoch so revoked cookies stay invalid across restarts. */
  epochFile?: string;
}

export interface AuthRequestResult {
  authenticated: boolean;
  method?: 'bearer' | 'cookie';
  rateLimited?: boolean;
  retryAfterSec?: number;
}

export function parseTrustProxyMode(raw: string | undefined): { mode: TrustProxyMode; invalidRaw?: string } {
  const trimmed = (raw || '').trim().toLowerCase();
  if (!trimmed || trimmed === 'loopback') return { mode: 'loopback' };
  if (trimmed === 'off' || trimmed === 'false' || trimmed === '0' || trimmed === 'none') return { mode: 'off' };
  if (trimmed === 'cloudflare' || trimmed === 'cf') return { mode: 'cloudflare' };
  return { mode: 'loopback', invalidRaw: raw?.trim() };
}

interface RateRecord {
  count: number;
  resetAt: number;
}

export class AuthService {
  private readonly tokenDigest: Buffer;
  private signingKey: Buffer;
  private readonly trustProxy: TrustProxyMode;
  private readonly globalMaxFailures: number;
  private readonly globalWindowMs: number;
  private readonly epochFile?: string;
  private readonly loginAttempts = new Map<string, RateRecord>();
  private globalAuthFailures: RateRecord = { count: 0, resetAt: 0 };
  private sessionEpoch = 1;

  constructor(authToken: string, trustProxy: TrustProxyMode = 'loopback', options: AuthServiceOptions = {}) {
    this.tokenDigest = crypto.createHash('sha256').update(authToken, 'utf8').digest();
    this.signingKey = crypto.createHash('sha256').update(`agy-webui-cookie-v1:${authToken}`, 'utf8').digest();
    this.trustProxy = trustProxy;
    this.epochFile = options.epochFile?.trim() || undefined;
    this.globalMaxFailures =
      typeof options.globalMaxFailures === 'number' && Number.isFinite(options.globalMaxFailures) && options.globalMaxFailures >= 15
        ? Math.floor(options.globalMaxFailures)
        : DEFAULT_MAX_GLOBAL_AUTH_FAILURES;
    this.globalWindowMs =
      typeof options.globalWindowMs === 'number' && Number.isFinite(options.globalWindowMs) && options.globalWindowMs >= 10_000
        ? Math.floor(options.globalWindowMs)
        : DEFAULT_GLOBAL_AUTH_WINDOW_MS;
    if (this.epochFile) {
      const loaded = readPersistedSessionEpoch(this.epochFile);
      if (loaded.corrupted) {
        // Fail closed: corrupted/unreadable epoch file rotates to an ephemeral per-process signing key
        // AND advances sessionEpoch to a monotonic high-water mark so any later logout write cannot
        // wrap back to an earlier sequential epoch (1, 2, 3...) on subsequent restarts (R08-03, R09-01).
        console.error(
          `[auth] Session epoch file is unreadable or corrupted (${loaded.error || this.epochFile}); using ephemeral signing key to invalidate prior cookies.`
        );
        this.signingKey = crypto.randomBytes(32);
        this.sessionEpoch = Math.max(2, Date.now());
      } else {
        this.sessionEpoch = loaded.epoch;
      }
    }
  }

  getClientIp(req: IncomingMessage | undefined): string {
    return getClientIp(req, this.trustProxy);
  }

  formatClientLogMeta(req: IncomingMessage | undefined): string {
    return formatClientLogMeta(req, this.trustProxy);
  }

  verifyRawToken(candidate: string): boolean {
    if (!candidate || typeof candidate !== 'string') return false;
    const candidateDigest = crypto.createHash('sha256').update(candidate.trim(), 'utf8').digest();
    return crypto.timingSafeEqual(this.tokenDigest, candidateDigest);
  }

  revokeAllSessions(): { persisted: boolean; error?: string } {
    this.sessionEpoch += 1;
    if (!this.epochFile) {
      return { persisted: true };
    }
    const writeRes = writePersistedSessionEpoch(this.epochFile, this.sessionEpoch);
    if (!writeRes.ok) {
      // Rotate in-process signing material immediately as defense-in-depth and surface persistence error (R08-03)
      this.signingKey = crypto.randomBytes(32);
      console.error(`[auth] Failed to persist session epoch (${this.epochFile}): ${writeRes.error}`);
      return { persisted: false, error: writeRes.error };
    }
    return { persisted: true };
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

  authenticateRequest(req: IncomingMessage, nowMs: number = Date.now()): AuthRequestResult {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
      const trimmed = authHeader.trim();
      const match = trimmed.match(/^bearer(?:\s+(.*))?$/i);
      if (match) {
        const ip = this.getClientIp(req);
        const limit = this.checkLoginRateLimit(ip, nowMs);
        if (!limit.allowed) {
          const retryAfter = limit.retryAfterSec ?? 60;
          console.warn(
            `[auth] ${new Date(nowMs).toISOString()} bearer rate-limited ${this.formatClientLogMeta(req)} retryAfter=${retryAfter}s`
          );
          return {
            authenticated: false,
            method: 'bearer',
            rateLimited: true,
            retryAfterSec: retryAfter,
          };
        }
        const candidate = (match[1] || '').trim();
        if (this.verifyRawToken(candidate)) {
          this.clearLoginRateLimit(ip);
          return { authenticated: true, method: 'bearer' };
        }
        this.recordGlobalAuthFailure(nowMs);
        console.warn(`[auth] ${new Date(nowMs).toISOString()} bearer failed ${this.formatClientLogMeta(req)}`);
        return { authenticated: false, method: 'bearer' };
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    if (this.verifySessionCookieValue(cookies[COOKIE_NAME], nowMs)) {
      return { authenticated: true, method: 'cookie' };
    }
    return { authenticated: false };
  }

  isAuthenticatedRequest(req: IncomingMessage): boolean {
    return this.authenticateRequest(req).authenticated;
  }

  setSessionCookie(res: Response, req?: IncomingMessage): void {
    const value = this.createSessionCookieValue();
    const secureFlag = isHttpsRequest(req, this.trustProxy) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=${SESSION_MAX_AGE_SEC}`
    );
  }

  clearSessionCookie(res: Response, req?: IncomingMessage): void {
    const secureFlag = isHttpsRequest(req, this.trustProxy) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=0`);
  }

  checkLoginRateLimit(ip: string, nowMs: number = Date.now()): { allowed: boolean; retryAfterSec?: number } {
    if (this.globalAuthFailures.count >= this.globalMaxFailures && nowMs < this.globalAuthFailures.resetAt) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((this.globalAuthFailures.resetAt - nowMs) / 1000)),
      };
    }

    this.pruneLoginAttempts(nowMs);
    const key = toRateLimitKey(ip);
    const existing = this.loginAttempts.get(key);

    if (!existing || nowMs >= existing.resetAt) {
      this.loginAttempts.set(key, { count: 1, resetAt: nowMs + LOGIN_WINDOW_MS });
      return { allowed: true };
    }
    if (existing.count >= MAX_LOGIN_ATTEMPTS) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)) };
    }
    existing.count += 1;
    return { allowed: true };
  }

  recordGlobalAuthFailure(nowMs: number = Date.now()): void {
    if (nowMs >= this.globalAuthFailures.resetAt) {
      this.globalAuthFailures = { count: 1, resetAt: nowMs + this.globalWindowMs };
    } else {
      this.globalAuthFailures.count += 1;
    }
  }

  private pruneLoginAttempts(nowMs: number): void {
    if (this.loginAttempts.size <= 500) return;
    for (const [k, rec] of this.loginAttempts.entries()) {
      if (nowMs >= rec.resetAt) {
        this.loginAttempts.delete(k);
      }
    }
    if (this.loginAttempts.size <= 2000) return;
    // Evict non-locked entries first so high-cardinality floods cannot flush active IP bans
    for (const [k, rec] of this.loginAttempts.entries()) {
      if (this.loginAttempts.size <= 2000) break;
      if (rec.count < MAX_LOGIN_ATTEMPTS) {
        this.loginAttempts.delete(k);
      }
    }
    while (this.loginAttempts.size > 4000) {
      const oldestKey = this.loginAttempts.keys().next().value;
      if (oldestKey === undefined) break;
      this.loginAttempts.delete(oldestKey);
    }
  }

  clearLoginRateLimit(ip: string): void {
    this.loginAttempts.delete(toRateLimitKey(ip));
  }

  requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const result = this.authenticateRequest(req);
    if (result.authenticated) {
      next();
      return;
    }
    if (result.rateLimited) {
      const retryAfter = result.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ error: `Too many authentication attempts. Retry in ${retryAfter}s.` });
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}

function readPersistedSessionEpoch(
  epochFile: string
): { epoch: number; corrupted: boolean; error?: string } {
  try {
    if (!fs.existsSync(epochFile)) return { epoch: 1, corrupted: false };
    const raw = fs.readFileSync(epochFile, 'utf8').trim();
    if (!/^\d+$/.test(raw)) {
      return { epoch: 1, corrupted: true, error: 'invalid epoch format' };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return { epoch: 1, corrupted: true, error: 'epoch out of valid range' };
    }
    return { epoch: parsed, corrupted: false };
  } catch (err) {
    return {
      epoch: 1,
      corrupted: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function writePersistedSessionEpoch(epochFile: string, epoch: number): { ok: boolean; error?: string } {
  const dir = path.dirname(epochFile);
  const tmpFile = path.join(dir, `.${path.basename(epochFile)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpFile, `${epoch}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, epochFile);
    return { ok: true };
  } catch {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup error
    }
    try {
      fs.writeFileSync(epochFile, `${epoch}\n`, { encoding: 'utf8', mode: 0o600 });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

function getDirectPeerIp(req: IncomingMessage): string {
  const socketAddr = req.socket?.remoteAddress;
  const fallbackAddr = 'ip' in req && typeof (req as Request).ip === 'string' ? (req as Request).ip : undefined;
  return normalizeIp(socketAddr || fallbackAddr);
}

function isDirectPeerLoopback(req: IncomingMessage): boolean {
  const socketAddr = req.socket?.remoteAddress;
  const fallbackAddr = 'ip' in req && typeof (req as Request).ip === 'string' ? (req as Request).ip : undefined;
  return isLoopbackAddress(socketAddr || fallbackAddr);
}

export function isHttpsRequest(req: IncomingMessage | undefined, trustProxy: TrustProxyMode = 'loopback'): boolean {
  if (!req) return false;
  if ('secure' in req && Boolean((req as Request).secure)) return true;
  if (trustProxy === 'off' || !isDirectPeerLoopback(req)) return false;
  const rawProto = req.headers['x-forwarded-proto'];
  const parts = (Array.isArray(rawProto) ? rawProto : typeof rawProto === 'string' ? [rawProto] : [])
    .flatMap((v) => v.split(','))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  return parts.length > 0 && parts[parts.length - 1] === 'https';
}

function normalizeIp(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return trimmed;
}

export function toRateLimitKey(rawIp: string | undefined): string {
  const ip = normalizeIp(rawIp);
  if (!ip) return 'unknown';
  if (net.isIPv4(ip)) return ip;
  if (!net.isIPv6(ip)) return ip;
  if (ip === '::1') return '::1';

  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    const octets = v4Part.split('.').map(Number);
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const hi = ((octets[0] << 8) | octets[1]).toString(16);
      const lo = ((octets[2] << 8) | octets[3]).toString(16);
      normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return ip;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return ip;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return ip;

  const prefix = groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':');
  return `${prefix}::/64`;
}

export function isLoopbackAddress(raw: string | undefined): boolean {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  return ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.'));
}

function extractSingleHeaderIp(headerVal: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerVal) ? headerVal[headerVal.length - 1] : headerVal;
  if (typeof raw !== 'string' || raw.includes(',')) return null;
  const candidate = normalizeIp(raw);
  return candidate && net.isIP(candidate) !== 0 ? candidate : null;
}

function extractRightmostXffIp(headerVal: string | string[] | undefined): string | null {
  const parts = (Array.isArray(headerVal) ? headerVal : typeof headerVal === 'string' ? [headerVal] : [])
    .flatMap((v) => v.split(','))
    .map((v) => normalizeIp(v))
    .filter(Boolean);
  if (parts.length === 0) return null;
  const rightmost = parts[parts.length - 1];
  return net.isIP(rightmost) !== 0 ? rightmost : null;
}

/**
 * Resolves the real client IP for rate limiting and access logging.
 * Proxy headers are only trusted when `trustProxy !== 'off'` AND the direct TCP peer is loopback:
 * - `off`: always use direct socket IP.
 * - `loopback` (default): trust only the rightmost proxy-appended `X-Forwarded-For` entry.
 * - `cloudflare`: trust `CF-Connecting-IP` first, falling back to rightmost `X-Forwarded-For`.
 */
export function getClientIp(req: IncomingMessage | undefined, trustProxy: TrustProxyMode = 'loopback'): string {
  if (!req) return 'unknown';
  const directIp = getDirectPeerIp(req);

  if (trustProxy !== 'off' && isDirectPeerLoopback(req)) {
    if (trustProxy === 'cloudflare') {
      const cfIp = extractSingleHeaderIp(req.headers['cf-connecting-ip']);
      if (cfIp) return cfIp;
    }
    const xffIp = extractRightmostXffIp(req.headers['x-forwarded-for']);
    if (xffIp) return xffIp;
  }

  return directIp || 'unknown';
}

export function formatClientLogMeta(req: IncomingMessage | undefined, trustProxy: TrustProxyMode = 'loopback'): string {
  const ip = getClientIp(req, trustProxy);
  if (!req) return `ip=${ip}`;
  if (trustProxy === 'cloudflare' && isDirectPeerLoopback(req)) {
    const rawCountry = req.headers['cf-ipcountry'];
    const country = Array.isArray(rawCountry) ? rawCountry[rawCountry.length - 1] : rawCountry;
    if (typeof country === 'string' && /^[A-Za-z0-9]{2}$/.test(country.trim())) {
      return `ip=${ip} country=${country.trim().toUpperCase()}`;
    }
  }
  return `ip=${ip}`;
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
