import type { ClientWsMessage, ImageAttachment } from '../shared/protocol.js';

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

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function parseImages(raw: unknown): ImageAttachment[] | null {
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

    case 'subscribe': {
      if (!isNonEmptyString(parsed.sessionId)) {
        return { ok: false, error: 'subscribe requires a non-empty string sessionId' };
      }
      let preferredConfig: { model?: string; thoughtLevel?: string } | undefined;
      if (isPlainObject(parsed.preferredConfig)) {
        const model =
          typeof parsed.preferredConfig.model === 'string' && parsed.preferredConfig.model.trim()
            ? parsed.preferredConfig.model.trim()
            : undefined;
        const thoughtLevel =
          typeof parsed.preferredConfig.thoughtLevel === 'string' && parsed.preferredConfig.thoughtLevel.trim()
            ? parsed.preferredConfig.thoughtLevel.trim()
            : undefined;
        if (model || thoughtLevel) {
          preferredConfig = { model, thoughtLevel };
        }
      }
      return {
        ok: true,
        msg: {
          type: 'subscribe',
          sessionId: parsed.sessionId,
          skipSnapshot: parsed.skipSnapshot === true,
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
      return {
        ok: true,
        msg: { type: 'prompt', sessionId: parsed.sessionId, text: parsed.text, images },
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

    case 'permission_response':
      if (
        !isNonEmptyString(parsed.sessionId) ||
        !isNonEmptyString(parsed.requestId) ||
        (parsed.outcome !== 'selected' && parsed.outcome !== 'cancelled')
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
          optionId: typeof parsed.optionId === 'string' ? parsed.optionId : undefined,
        },
      };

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
