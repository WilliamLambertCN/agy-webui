import type { WebSocket, WebSocketServer } from 'ws';
import type { ClientWsMessage, ImageAttachment } from '../shared/protocol.js';
import type { AuthService } from './auth.js';
import { isValidAttachmentId } from './attachment-store.js';

export interface WsSessionGuard {
  attachSocket(ws: WebSocket, sessionId?: string): void;
  isSocketAuthorized(ws: WebSocket, nowMs?: number): boolean;
  ensureSocketAuthorized(ws: WebSocket, nowMs?: number): boolean;
  disconnectSessionSockets(sessionId: string): void;
  disconnectAllSockets(): void;
  dispose(): void;
}

/**
 * Unifies WebSocket session authorization across explicit logout, TTL expiry, and capacity eviction (R26-01).
 * Subscribes to `AuthService` invalidations so expired/evicted/revoked cookie sessions are immediately closed
 * with `4001 Session revoked`, and re-checks active registry membership on inbound messages & outbound sends.
 */
export function createWsSessionGuard(auth: AuthService, wss: WebSocketServer): WsSessionGuard {
  const socketSessionIds = new WeakMap<WebSocket, string | null>();

  const closeRevokedSocket = (client: WebSocket): void => {
    if (client.readyState !== client.OPEN && client.readyState !== client.CONNECTING) return;
    try {
      client.close(4001, 'Session revoked');
    } catch {
      // ignore close errors
    }
  };

  const disconnectSessionSockets = (sessionId: string): void => {
    for (const client of wss.clients) {
      if (socketSessionIds.get(client) !== sessionId) continue;
      closeRevokedSocket(client);
    }
  };

  const disconnectAllSockets = (): void => {
    for (const client of wss.clients) {
      closeRevokedSocket(client);
    }
  };

  const isSocketAuthorized = (ws: WebSocket, nowMs?: number): boolean => {
    const sid = socketSessionIds.get(ws);
    if (!sid) return true;
    return auth.isSessionActive(sid, nowMs);
  };

  const ensureSocketAuthorized = (ws: WebSocket, nowMs?: number): boolean => {
    if (!isSocketAuthorized(ws, nowMs)) {
      closeRevokedSocket(ws);
      return false;
    }
    return true;
  };

  auth.setSessionInvalidationListener((sid) => {
    if (sid) {
      disconnectSessionSockets(sid);
    } else {
      disconnectAllSockets();
    }
  });

  return {
    attachSocket(ws: WebSocket, sessionId?: string): void {
      socketSessionIds.set(ws, sessionId ?? null);
    },
    isSocketAuthorized,
    ensureSocketAuthorized,
    disconnectSessionSockets,
    disconnectAllSockets,
    dispose(): void {
      auth.setSessionInvalidationListener(null);
    },
  };
}

/**
 * Validates the WebSocket Upgrade `Origin` header against the target `Host` header
 * and optional explicitly configured `ALLOWED_ORIGINS`.
 * Non-browser clients without an Origin header are permitted (they still require Bearer/Cookie auth).
 */
export function validateWsOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  allowedOrigins: string[] = []
): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  if (allowedOrigins.some((o) => o.toLowerCase() === normalizedOrigin)) {
    return true;
  }

  if (!hostHeader) return false;
  return parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

function normalizeHostForProtocol(rawHost: string | undefined, protocol: 'http:' | 'https:'): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\?#]/.test(trimmed)) return null;
  try {
    return new URL(`${protocol}//${trimmed}`).host.toLowerCase();
  } catch {
    return null;
  }
}

function isTrustedHttpOriginUrl(
  rawUrl: string,
  hostHeader: string | undefined,
  allowedOrigins: string[],
  isHttps: boolean,
  secFetchSite: string | undefined
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const normalizedOrigin = parsed.origin.toLowerCase();
  if (allowedOrigins.some((o) => o.toLowerCase() === normalizedOrigin)) {
    return true;
  }

  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  if (isHttps && parsed.protocol !== 'https:') {
    return false;
  }

  const normalizedHost = normalizeHostForProtocol(hostHeader, parsed.protocol);
  if (!normalizedHost) return false;
  return parsed.host.toLowerCase() === normalizedHost;
}

/**
 * Validates that a Cookie-authenticated state-changing HTTP request originates from the same origin
 * or an explicitly configured `ALLOWED_ORIGINS` entry (R28-01).
 *
 * `SameSite=Strict` still sends cookies on same-site cross-origin requests (e.g. another port on the
 * same host or a sibling subdomain). Fails closed when no trusted origin/referer/Sec-Fetch-Site signal
 * is present; non-browser clients should authenticate with `Authorization: Bearer`.
 */
export function validateCookieWriteOrigin(opts: {
  originHeader: string | undefined;
  refererHeader: string | undefined;
  secFetchSiteHeader: string | undefined;
  hostHeader: string | undefined;
  allowedOrigins?: string[];
  isHttps?: boolean;
}): boolean {
  const allowedOrigins = opts.allowedOrigins ?? [];
  const isHttps = Boolean(opts.isHttps);
  const rawSecFetchSite =
    typeof opts.secFetchSiteHeader === 'string' ? opts.secFetchSiteHeader.trim().toLowerCase() : undefined;
  const secFetchSite = rawSecFetchSite || undefined;

  if (opts.originHeader !== undefined) {
    return isTrustedHttpOriginUrl(opts.originHeader, opts.hostHeader, allowedOrigins, isHttps, secFetchSite);
  }
  if (opts.refererHeader !== undefined) {
    return isTrustedHttpOriginUrl(opts.refererHeader, opts.hostHeader, allowedOrigins, isHttps, secFetchSite);
  }
  return secFetchSite === 'same-origin' || secFetchSite === 'none';
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

export function parseImages(raw: unknown): ImageAttachment[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10) return null;
  const out: ImageAttachment[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.mimeType !== 'string' || typeof item.data !== 'string') return null;
    if (!item.mimeType.startsWith('image/')) return null;
    out.push({
      mimeType: item.mimeType,
      data: item.data,
      name: typeof item.name === 'string' ? item.name : undefined,
    });
  }
  return out;
}

export function parseAttachmentIds(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (!isValidAttachmentId(item)) return null;
    out.push(item);
  }
  return out;
}

export function parseClientMessageId(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(trimmed)) return null;
  return trimmed;
}

export function parsePreferredConfig(
  raw: unknown
): { model?: string; thoughtLevel?: string } | null | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) return null;
  const model =
    typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
  const thoughtLevel =
    typeof raw.thoughtLevel === 'string' && raw.thoughtLevel.trim() ? raw.thoughtLevel.trim() : undefined;
  if (!model && !thoughtLevel) return undefined;
  return { model, thoughtLevel };
}

/**
 * Parses and strictly validates an incoming client WebSocket JSON frame.
 * Prevents malformed payloads (e.g. `null`, arrays, missing fields) from throwing unhandled errors.
 */
export function parseClientWsMessage(
  rawText: string
): { ok: true; msg: ClientWsMessage } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Invalid JSON WebSocket frame' };
  }

  if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
    return { ok: false, error: 'WebSocket frame must be a JSON object with a string type' };
  }

  switch (parsed.type) {
    case 'ping':
      return { ok: true, msg: { type: 'ping' } };

    case 'sync_quota':
      return { ok: true, msg: { type: 'sync_quota' } };

    case 'subscribe': {
      if (!isNonEmptyString(parsed.sessionId)) {
        return { ok: false, error: 'subscribe requires a non-empty string sessionId' };
      }
      let messageLimit: number | 'auto' | 'auto-desktop' | undefined;
      if (parsed.messageLimit === 'auto' || parsed.messageLimit === 'auto-desktop') {
        messageLimit = parsed.messageLimit;
      } else if (
        typeof parsed.messageLimit === 'number' &&
        Number.isFinite(parsed.messageLimit) &&
        parsed.messageLimit >= 0
      ) {
        messageLimit = Math.min(500, Math.floor(parsed.messageLimit));
      }
      const parsedPreferred = parsePreferredConfig(parsed.preferredConfig);
      const preferredConfig = parsedPreferred || undefined;
      return {
        ok: true,
        msg: {
          type: 'subscribe',
          sessionId: parsed.sessionId,
          skipSnapshot: parsed.skipSnapshot === true,
          messageLimit,
          preferredConfig,
        },
      };
    }

    case 'unsubscribe':
      if (!isNonEmptyString(parsed.sessionId)) {
        return { ok: false, error: 'unsubscribe requires a non-empty string sessionId' };
      }
      return { ok: true, msg: { type: 'unsubscribe', sessionId: parsed.sessionId } };

    case 'prompt': {
      if (!isNonEmptyString(parsed.sessionId) || typeof parsed.text !== 'string') {
        return { ok: false, error: 'prompt requires string sessionId and text' };
      }
      const images = parseImages(parsed.images);
      if (images === null) {
        return { ok: false, error: 'prompt images must be an array of valid image attachments' };
      }
      const attachmentIds = parseAttachmentIds(parsed.attachmentIds);
      if (attachmentIds === null) {
        return { ok: false, error: 'prompt attachmentIds must be an array of valid attachment IDs' };
      }
      const clientMessageId = parseClientMessageId(parsed.clientMessageId);
      if (clientMessageId === null) {
        return { ok: false, error: 'prompt clientMessageId must be an 8-64 char alphanumeric/dash/underscore string' };
      }
      return {
        ok: true,
        msg: {
          type: 'prompt',
          sessionId: parsed.sessionId,
          text: parsed.text,
          images,
          attachmentIds,
          ...(clientMessageId ? { clientMessageId } : {}),
        },
      };
    }

    case 'cancel':
      if (!isNonEmptyString(parsed.sessionId)) {
        return { ok: false, error: 'cancel requires a non-empty string sessionId' };
      }
      return { ok: true, msg: { type: 'cancel', sessionId: parsed.sessionId } };

    case 'set_config':
      if (!isNonEmptyString(parsed.sessionId) || !isNonEmptyString(parsed.configId) || typeof parsed.value !== 'string') {
        return { ok: false, error: 'set_config requires string sessionId, configId, and value' };
      }
      return {
        ok: true,
        msg: {
          type: 'set_config',
          sessionId: parsed.sessionId,
          configId: parsed.configId,
          value: parsed.value,
        },
      };

    case 'set_mode':
      if (!isNonEmptyString(parsed.sessionId) || !isNonEmptyString(parsed.modeId)) {
        return { ok: false, error: 'set_mode requires string sessionId and modeId' };
      }
      return {
        ok: true,
        msg: { type: 'set_mode', sessionId: parsed.sessionId, modeId: parsed.modeId },
      };

    case 'permission_response': {
      const optionId =
        typeof parsed.optionId === 'string' && parsed.optionId.trim() ? parsed.optionId.trim() : undefined;
      if (
        !isNonEmptyString(parsed.sessionId) ||
        !isNonEmptyString(parsed.requestId) ||
        (parsed.outcome !== 'selected' && parsed.outcome !== 'cancelled') ||
        (parsed.outcome === 'selected' && !optionId)
      ) {
        return { ok: false, error: 'permission_response has invalid fields' };
      }
      return {
        ok: true,
        msg: {
          type: 'permission_response',
          sessionId: parsed.sessionId,
          requestId: parsed.requestId,
          outcome: parsed.outcome,
          optionId,
        },
      };
    }

    case 'elicitation_response':
      if (
        !isNonEmptyString(parsed.sessionId) ||
        !isNonEmptyString(parsed.requestId) ||
        (parsed.action !== 'accept' && parsed.action !== 'decline' && parsed.action !== 'cancel')
      ) {
        return { ok: false, error: 'elicitation_response has invalid fields' };
      }
      if (parsed.content !== undefined && !isPlainObject(parsed.content)) {
        return { ok: false, error: 'elicitation_response content must be an object' };
      }
      return {
        ok: true,
        msg: {
          type: 'elicitation_response',
          sessionId: parsed.sessionId,
          requestId: parsed.requestId,
          action: parsed.action,
          content: parsed.content as Record<string, unknown> | undefined,
        },
      };

    default:
      return { ok: false, error: `Unsupported WebSocket message type: ${parsed.type}` };
  }
}
