import os from 'node:os';
import { Router, type Request, type Response } from 'express';
import type { SystemStatus } from '../shared/protocol.js';
import type { AcpClient } from './acp-client.js';
import type { AuthService } from './auth.js';
import type { CliBridge } from './cli-bridge.js';
import { readAgySettingsFile, type ServerConfig } from './config.js';
import type { SessionManager } from './session-manager.js';
import { WorkspaceError, type WorkspaceService } from './workspace-service.js';

export interface RouteDeps {
  config: ServerConfig;
  auth: AuthService;
  acp: AcpClient;
  cli: CliBridge;
  workspaces: WorkspaceService;
  sessions: SessionManager;
  disconnectAllSockets?: () => void;
}

export function createApiRouter(deps: RouteDeps): Router {
  const router = Router();
  const { config, auth, acp, cli, workspaces, sessions, disconnectAllSockets } = deps;

  // Public auth endpoints
  router.get('/auth/me', (req: Request, res: Response) => {
    res.json({ authenticated: auth.isAuthenticatedRequest(req) });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = auth.checkLoginRateLimit(ip);
    if (!limit.allowed) {
      const retryAfter = limit.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `Too many login attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }

    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!auth.verifyRawToken(token)) {
      res.status(401).json({ error: 'Invalid access token' });
      return;
    }

    auth.clearLoginRateLimit(ip);
    auth.setSessionCookie(res, req);
    res.json({ ok: true });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    if (auth.isAuthenticatedRequest(req)) {
      auth.revokeAllSessions();
      disconnectAllSockets?.();
    }
    auth.clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  // Everything below requires authentication
  router.use(auth.requireAuth);

  router.get('/status', async (_req: Request, res: Response) => {
    try {
      const acpStatus = acp.getStatus();
      const agyVersion = acpStatus.version !== 'unknown' ? acpStatus.version : await cli.getVersion();
      const learned = sessions.getLearnedDefaults();
      const fallback = cli.getDefaultSessionOptions();
      const payload: SystemStatus = {
        agyVersion,
        acpServerName: acpStatus.serverName,
        acpConnected: acpStatus.connected,
        hostname: os.hostname(),
        platform: process.platform,
        workspaces: workspaces.listTrusted(),
        processPerSession: config.processPerSession,
        defaultConfigOptions: learned.configOptions || fallback.configOptions,
        defaultModes: learned.modes || fallback.modes,
        cachedUsage: typeof cli.getCachedUsage === 'function' ? cli.getCachedUsage() : null,
      };
      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/usage', async (req: Request, res: Response) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const usage = await cli.getUsage(force);
      res.json(usage);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/config', (_req: Request, res: Response) => {
    const settings = readAgySettingsFile(config.agySettingsPath);
    res.json({
      settingsPath: config.agySettingsPath,
      settings: sanitizeSettingsForDisplay(settings),
    });
  });

  router.get('/cli/:command', async (req: Request, res: Response) => {
    try {
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await cli.runInfoCommand(req.params.command, force);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions', async (req: Request, res: Response) => {
    try {
      const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
      if (workspace) {
        workspaces.assertTrusted(workspace);
      }
      // Strictly restrict session enumeration to trustedWorkspaces
      const list = await sessions.listSessions(workspace, false);
      res.json({ sessions: list });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.body?.cwd === 'string' ? req.body.cwd : '';
      const initialPrefs = {
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
        thoughtLevel: typeof req.body?.thoughtLevel === 'string' ? req.body.thoughtLevel : undefined,
        mode: typeof req.body?.mode === 'string' ? req.body.mode : undefined,
      };
      const snapshot = await sessions.createSession(cwd, initialPrefs);
      res.status(201).json(snapshot);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const reload = req.query.reload === '1' || req.query.reload === 'true';
      const model = typeof req.query.model === 'string' && req.query.model.trim() ? req.query.model.trim() : undefined;
      const thoughtLevel =
        typeof req.query.thoughtLevel === 'string' && req.query.thoughtLevel.trim()
          ? req.query.thoughtLevel.trim()
          : undefined;
      const preferredConfig = model || thoughtLevel ? { model, thoughtLevel } : undefined;
      const snapshot = await sessions.loadOrGetSession(req.params.id, cwd, reload, preferredConfig);
      res.json(snapshot);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/sessions/:id', async (req: Request, res: Response) => {
    try {
      await sessions.closeSession(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/git/status', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const status = await workspaces.getGitStatus(cwd);
      res.json(status);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/git/diff', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const file = typeof req.query.file === 'string' ? req.query.file : undefined;
      const result = await workspaces.getGitDiff(cwd, file);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/files', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const files = await workspaces.searchFiles(cwd, q, 30);
      res.json({ files });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/file', async (req: Request, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const preview = await workspaces.readFilePreview(filePath, cwd);
      res.json(preview);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  return router;
}

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private_?key)/i;
const SENSITIVE_CONTAINER_KEYS = new Set(['env', 'headers', 'httpheaders']);

export function sanitizeSettingsForDisplay(value: unknown, parentKey = ''): unknown {
  if (typeof value === 'string') {
    // Redact embedded credentials in URLs like http://user:pass@host:port
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/.test(value)) {
      return value.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+:[^/\s@]+@/, '$1***:***@');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSettingsForDisplay(item, parentKey));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const parentLower = parentKey.toLowerCase();
    const isSensitiveContainer = SENSITIVE_CONTAINER_KEYS.has(parentLower);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveContainer || SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeSettingsForDisplay(v, k);
      }
    }
    return out;
  }
  return value;
}

function handleRouteError(res: Response, err: unknown): void {
  if (err instanceof WorkspaceError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const statusCode = /^Session not found:/i.test(msg) ? 404 : /unsupported/i.test(msg) ? 400 : 500;
  res.status(statusCode).json({ error: msg });
}
