import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import type {
  ApprovalModeOption,
  ConfigResponse,
  SystemStatus,
  ThinkingLevelOption,
  ToolPermissionOption,
  VerbosityOption,
} from '../shared/protocol.js';
import type { AcpClient } from './acp-client.js';
import {
  AttachmentError,
  isSafeInlineImageMime,
  isSafeInlineMediaMime,
  MAX_ATTACHMENT_BYTES,
  type AttachmentStore,
} from './attachment-store.js';
import { isHttpsRequest, type AuthService } from './auth.js';
import { extractSettingsModelPrefs, type CliBridge } from './cli-bridge.js';
import {
  MAX_CONTEXT_LIMIT_TOKENS,
  MIN_CONTEXT_LIMIT_TOKENS,
  normalizeModelContextKey,
  readAgySettingsFile,
  readWebuiSettingsFile,
  readWebuiVersion,
  sanitizeContextLimitNumber,
  writeAgySettingsFile,
  writeWebuiSettingsFile,
  type ServerConfig,
} from './config.js';
import { DEFAULT_SESSION_PAGE_LIMIT, type SessionManager, type SessionMessageLimit } from './session-manager.js';
import { UpdateError, type UpdateService } from './update-service.js';
import { WorkspaceError, type WorkspaceService } from './workspace-service.js';
import {
  parseAttachmentIds,
  parseClientMessageId,
  parseImages,
  parsePreferredConfig,
  validateCookieWriteOrigin,
} from './ws-guard.js';

export interface RouteDeps {
  config: ServerConfig;
  auth: AuthService;
  acp: AcpClient;
  cli: CliBridge;
  workspaces: WorkspaceService;
  sessions: SessionManager;
  attachments?: AttachmentStore;
  updates?: UpdateService;
  bootId?: string;
  webuiVersion?: string;
  disconnectSessionSockets?: (sessionId: string) => void;
  disconnectAllSockets?: () => void;
}

export function createApiRouter(deps: RouteDeps): Router {
  const router = Router();
  const {
    config,
    auth,
    acp,
    cli,
    workspaces,
    sessions,
    attachments,
    updates,
    disconnectSessionSockets,
    disconnectAllSockets,
  } = deps;
  const bootId = deps.bootId || crypto.randomBytes(6).toString('hex');
  const runningWebuiVersion = deps.webuiVersion || readWebuiVersion(config.runtimeRoot || config.projectRoot || undefined);

  const rejectIfUpdating = (res: Response): boolean => {
    if (updates?.isUpdating()) {
      res.status(503).json({ error: '正在执行系统更新，请稍候完成后再操作' });
      return true;
    }
    return false;
  };

  const rejectIfCliMaintenance = (res: Response): boolean => {
    if (updates?.isCliMaintenanceActive()) {
      res.status(503).json({ error: '正在更新 Antigravity CLI，请稍候完成后再试' });
      return true;
    }
    return false;
  };

  const readSingleHeader = (value: string | string[] | undefined): string | undefined => {
    if (value === undefined) return undefined;
    if (Array.isArray(value)) return value.length === 1 ? value[0] : '';
    return value;
  };

  const isTrustedCookieWriteOrigin = (req: Request): boolean =>
    validateCookieWriteOrigin({
      originHeader: readSingleHeader(req.headers.origin),
      refererHeader: readSingleHeader(req.headers.referer),
      secFetchSiteHeader: readSingleHeader(req.headers['sec-fetch-site']),
      hostHeader: readSingleHeader(req.headers.host),
      allowedOrigins: config.allowedOrigins ?? [],
      isHttps: isHttpsRequest(req, config.trustProxy ?? 'loopback'),
    });

  const enforceCookieWriteOrigin = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (res.locals.authMethod !== 'cookie') {
      next();
      return;
    }
    if (!isTrustedCookieWriteOrigin(req)) {
      console.warn(
        `[auth] ${new Date().toISOString()} rejected reason=origin method=${req.method} path=${req.path} ${auth.formatClientLogMeta(req)}`
      );
      res.status(403).json({ error: 'Untrusted request origin' });
      return;
    }
    next();
  };

  // Public auth endpoints
  router.get('/auth/me', (req: Request, res: Response) => {
    const result = auth.authenticateRequest(req);
    if (result.rateLimited) {
      const retryAfter = result.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        authenticated: false,
        error: `Too many authentication attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }
    res.json({ authenticated: result.authenticated });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    const ip = auth.getClientIp(req);
    const clientMeta = auth.formatClientLogMeta(req);
    const limit = auth.checkLoginRateLimit(ip);
    if (!limit.allowed) {
      const retryAfter = limit.retryAfterSec ?? 60;
      console.warn(`[auth] ${new Date().toISOString()} login rate-limited ${clientMeta} retryAfter=${retryAfter}s`);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `Too many login attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }

    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!auth.verifyRawToken(token)) {
      auth.recordGlobalAuthFailure();
      console.warn(`[auth] ${new Date().toISOString()} login failed ${clientMeta}`);
      res.status(401).json({ error: 'Invalid access token' });
      return;
    }

    auth.clearLoginRateLimit(ip);
    auth.setSessionCookie(res, req);
    console.log(`[auth] ${new Date().toISOString()} login ok ${clientMeta}`);
    res.json({ ok: true });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    const result = auth.authenticateRequest(req);
    if (result.rateLimited) {
      const retryAfter = result.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `Too many authentication attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }
    if (result.authenticated && result.method === 'cookie' && !isTrustedCookieWriteOrigin(req)) {
      console.warn(
        `[auth] ${new Date().toISOString()} rejected reason=origin method=${req.method} path=${req.path} ${auth.formatClientLogMeta(req)}`
      );
      res.status(403).json({ error: 'Untrusted request origin' });
      return;
    }

    const rawScope = req.body?.scope;
    if (rawScope !== undefined && rawScope !== 'current' && rawScope !== 'all') {
      res.status(400).json({ error: 'Invalid logout scope' });
      return;
    }

    const effectiveScope: 'current' | 'all' =
      rawScope === 'all' ? 'all' : rawScope === 'current' ? 'current' : result.sessionId ? 'current' : 'all';

    let revokeError: string | undefined;
    if (result.authenticated) {
      console.log(`[auth] ${new Date().toISOString()} logout scope=${effectiveScope} ${auth.formatClientLogMeta(req)}`);
      if (effectiveScope === 'all') {
        const revokeRes = auth.revokeAllSessions();
        if (!revokeRes.persisted) {
          revokeError = revokeRes.error || 'Failed to persist session revocation epoch';
        }
        disconnectAllSockets?.();
      } else if (result.sessionId) {
        auth.revokeSession(result.sessionId);
        if (disconnectSessionSockets) {
          disconnectSessionSockets(result.sessionId);
        } else {
          disconnectAllSockets?.();
        }
      }
    }
    auth.clearSessionCookie(res, req);
    if (revokeError) {
      res.status(500).json({
        ok: false,
        persisted: false,
        error: `已退出当前连接，但持久化会话撤销纪元失败，请检查项目目录写权限或更换 AUTH_TOKEN：${revokeError}`,
      });
      return;
    }
    res.json({ ok: true, scope: effectiveScope });
  });

  // Everything below requires authentication; Cookie-authenticated writes also require a trusted origin (R28-01)
  router.use(auth.requireAuth);
  router.use(enforceCookieWriteOrigin);

  router.get('/status', async (_req: Request, res: Response) => {
    try {
      const acpStatus = acp.getStatus();
      const agyVersion =
        acpStatus.version !== 'unknown'
          ? acpStatus.version
          : updates?.isCliMaintenanceActive()
            ? 'unknown'
            : await cli.getVersion();
      const learned = sessions.getLearnedDefaults();
      const fallback = cli.getDefaultSessionOptions();
      const statusSettings = readAgySettingsFile(config.agySettingsPath);
      const rawStatusToolPerm =
        typeof statusSettings.toolPermission === 'string' ? statusSettings.toolPermission.trim() : '';
      const statusToolPermission: ToolPermissionOption =
        rawStatusToolPerm === 'proceed-in-sandbox' ||
        rawStatusToolPerm === 'always-proceed' ||
        rawStatusToolPerm === 'strict' ||
        rawStatusToolPerm === 'request-review'
          ? rawStatusToolPerm
          : 'request-review';
      const webuiSettingsPath =
        config.webuiSettingsPath || `${config.projectRoot}/.agy-webui.settings.json`;
      const payload: SystemStatus = {
        bootId,
        webuiVersion: runningWebuiVersion,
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
        toolPermission: statusToolPermission,
        contextLimits: readWebuiSettingsFile(webuiSettingsPath),
      };
      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/usage', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const usage = await cli.getUsage(force);
      res.json(usage);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  const resolvedWebuiSettingsPath = () =>
    config.webuiSettingsPath || `${config.projectRoot}/.agy-webui.settings.json`;

  const buildConfigResponse = async (): Promise<ConfigResponse> => {
    const prewarmed =
      typeof cli.prewarmModels === 'function' ? await cli.prewarmModels().catch(() => []) : [];
    const fallbackOpts = cli.getDefaultSessionOptions();
    const fallbackModelOpt = fallbackOpts.configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const availableModels = prewarmed.length > 0 ? prewarmed : fallbackModelOpt?.options || [];
    const thoughtOpt = fallbackOpts.configOptions.find(
      (o) => o.id === 'thought_level' || o.category === 'thought_level'
    );
    const availableThoughtLevels = thoughtOpt?.options || [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Xhigh' },
    ];

    const settings = readAgySettingsFile(config.agySettingsPath);
    const webuiSettings = readWebuiSettingsFile(resolvedWebuiSettingsPath());
    const prefs = extractSettingsModelPrefs(settings, availableModels);

    const rawMode =
      typeof settings.approvalMode === 'string'
        ? settings.approvalMode
        : typeof settings.agentMode === 'string'
          ? settings.agentMode
          : 'default';
    const normMode = rawMode.trim().toLowerCase();
    const approvalMode: ApprovalModeOption =
      normMode === 'auto'
        ? 'auto'
        : normMode === 'auto-edit' || normMode === 'accept-edits'
          ? 'auto-edit'
          : normMode === 'plan'
            ? 'plan'
            : 'default';

    const rawThought = prefs.thoughtLevel || 'high';
    const thoughtLevel: ThinkingLevelOption =
      rawThought === 'low' || rawThought === 'medium' || rawThought === 'high' || rawThought === 'xhigh'
        ? rawThought
        : 'high';

    const rawToolPerm = typeof settings.toolPermission === 'string' ? settings.toolPermission.trim() : '';
    const toolPermission: ToolPermissionOption =
      rawToolPerm === 'proceed-in-sandbox' ||
      rawToolPerm === 'always-proceed' ||
      rawToolPerm === 'strict' ||
      rawToolPerm === 'request-review'
        ? rawToolPerm
        : 'request-review';

    const rawVerbosity = typeof settings.verbosity === 'string' ? settings.verbosity.trim() : '';
    const verbosity: VerbosityOption =
      rawVerbosity === 'low' || rawVerbosity === 'medium' || rawVerbosity === 'high'
        ? rawVerbosity
        : 'medium';

    return {
      settingsPath: config.agySettingsPath,
      webuiSettingsPath: resolvedWebuiSettingsPath(),
      settings: sanitizeSettingsForDisplay(settings) as Record<string, unknown>,
      availableModels,
      availableThoughtLevels,
      effective: {
        model: prefs.model || availableModels[0]?.value || 'gemini-4-neon',
        thoughtLevel,
        approvalMode,
        toolPermission,
        verbosity,
        allowNonWorkspaceAccess: settings.allowNonWorkspaceAccess === true,
        useG1Credits: settings.useG1Credits === true,
        enableTerminalSandbox: settings.enableTerminalSandbox === true,
        defaultContextLimit: webuiSettings.defaultContextLimit ?? null,
        modelContextLimits: webuiSettings.modelContextLimits,
        autoCompact: webuiSettings.autoCompact !== false,
      },
    };
  };

  router.get('/config', async (_req: Request, res: Response) => {
    try {
      const payload = await buildConfigResponse();
      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.put('/config', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
      if (!body || Array.isArray(body)) {
        res.status(400).json({ error: 'Invalid config payload' });
        return;
      }

      const nextAgy = { ...readAgySettingsFile(config.agySettingsPath) };
      let agyDirty = false;

      if (body.model !== undefined) {
        if (typeof body.model !== 'string' || !body.model.trim() || body.model.trim().length > 128) {
          res.status(400).json({ error: 'Invalid model value' });
          return;
        }
        nextAgy.model = body.model.trim();
        agyDirty = true;
      }

      if (body.thoughtLevel !== undefined) {
        if (
          typeof body.thoughtLevel !== 'string' ||
          !['low', 'medium', 'high', 'xhigh'].includes(body.thoughtLevel)
        ) {
          res.status(400).json({ error: 'Invalid thoughtLevel (expected low|medium|high|xhigh)' });
          return;
        }
        nextAgy.thoughtLevel = body.thoughtLevel;
        agyDirty = true;
      }

      if (body.approvalMode !== undefined) {
        if (
          typeof body.approvalMode !== 'string' ||
          !['default', 'auto-edit', 'auto', 'plan'].includes(body.approvalMode)
        ) {
          res.status(400).json({ error: 'Invalid approvalMode (expected default|auto-edit|auto|plan)' });
          return;
        }
        nextAgy.approvalMode = body.approvalMode;
        nextAgy.agentMode =
          body.approvalMode === 'auto'
            ? 'auto'
            : body.approvalMode === 'auto-edit'
              ? 'accept-edits'
              : body.approvalMode === 'plan'
                ? 'plan'
                : '';
        agyDirty = true;
      }

      if (body.toolPermission !== undefined) {
        if (
          typeof body.toolPermission !== 'string' ||
          !['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'].includes(body.toolPermission)
        ) {
          res.status(400).json({ error: 'Invalid toolPermission' });
          return;
        }
        nextAgy.toolPermission = body.toolPermission;
        agyDirty = true;
      }

      if (body.verbosity !== undefined) {
        if (typeof body.verbosity !== 'string' || !['low', 'medium', 'high'].includes(body.verbosity)) {
          res.status(400).json({ error: 'Invalid verbosity (expected low|medium|high)' });
          return;
        }
        nextAgy.verbosity = body.verbosity;
        agyDirty = true;
      }

      for (const boolKey of ['allowNonWorkspaceAccess', 'useG1Credits', 'enableTerminalSandbox'] as const) {
        if (body[boolKey] !== undefined) {
          if (typeof body[boolKey] !== 'boolean') {
            res.status(400).json({ error: `Invalid ${boolKey} (expected boolean)` });
            return;
          }
          nextAgy[boolKey] = body[boolKey];
          agyDirty = true;
        }
      }

      const webuiPath = resolvedWebuiSettingsPath();
      const nextWebui = readWebuiSettingsFile(webuiPath);
      let webuiDirty = false;

      if (body.defaultContextLimit !== undefined) {
        if (body.defaultContextLimit === null || body.defaultContextLimit === 0 || body.defaultContextLimit === '') {
          nextWebui.defaultContextLimit = null;
          webuiDirty = true;
        } else {
          const parsed = sanitizeContextLimitNumber(body.defaultContextLimit);
          if (parsed === null) {
            res.status(400).json({
              error: `上下文长度须为 ${MIN_CONTEXT_LIMIT_TOKENS.toLocaleString()} ~ ${MAX_CONTEXT_LIMIT_TOKENS.toLocaleString()} tokens，或设为 null（跟随模型默认）`,
            });
            return;
          }
          nextWebui.defaultContextLimit = parsed;
          webuiDirty = true;
        }
      }

      if (body.modelContextLimits !== undefined) {
        if (!body.modelContextLimits || typeof body.modelContextLimits !== 'object' || Array.isArray(body.modelContextLimits)) {
          res.status(400).json({ error: 'Invalid modelContextLimits map' });
          return;
        }
        const merged = { ...nextWebui.modelContextLimits };
        for (const [rawKey, rawVal] of Object.entries(body.modelContextLimits as Record<string, unknown>)) {
          const modelKey = normalizeModelContextKey(rawKey);
          if (!modelKey) continue;
          if (rawVal === null || rawVal === 0 || rawVal === '') {
            delete merged[modelKey];
          } else {
            const parsed = sanitizeContextLimitNumber(rawVal);
            if (parsed === null) {
              res.status(400).json({
                error: `模型 ${modelKey} 的上下文长度无效（有效范围 ${MIN_CONTEXT_LIMIT_TOKENS.toLocaleString()} ~ ${MAX_CONTEXT_LIMIT_TOKENS.toLocaleString()}）`,
              });
              return;
            }
            merged[modelKey] = parsed;
          }
        }
        nextWebui.modelContextLimits = merged;
        webuiDirty = true;
      }

      if (body.autoCompact !== undefined) {
        if (typeof body.autoCompact !== 'boolean') {
          res.status(400).json({ error: 'Invalid autoCompact (expected boolean)' });
          return;
        }
        nextWebui.autoCompact = body.autoCompact;
        webuiDirty = true;
      }

      if (agyDirty) {
        await writeAgySettingsFile(config.agySettingsPath, nextAgy);
      }
      if (webuiDirty) {
        await writeWebuiSettingsFile(webuiPath, nextWebui);
        sessions.refreshContextLimits();
      }

      const payload = await buildConfigResponse();
      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/cli/:command', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await cli.runInfoCommand(req.params.command, force);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      if (workspace) {
        workspaces.assertTrusted(workspace);
      }
      // Strictly restrict session enumeration to trustedWorkspaces; enrich with cached/SWR local disk sizes
      // using a bounded wait budget so slow CLI cold starts never stall sidebar loading.
      const sizeWaitBudgetMs = force
        ? (config.sessionSizeRefreshWaitMs ?? 2000)
        : (config.sessionSizeWaitMs ?? 500);
      const cliPaused = Boolean(updates?.isCliMaintenanceActive());
      const [list, sizeMap] = await Promise.all([
        sessions.listSessions(workspace, false),
        !cliPaused && typeof cli.getConversationSizes === 'function'
          ? cli.getConversationSizes(force, sizeWaitBudgetMs).catch(() => new Map<string, string>())
          : Promise.resolve(new Map<string, string>()),
      ]);
      const enriched =
        sizeMap.size > 0
          ? list.map((s) => {
              const size = sizeMap.get(s.sessionId);
              return size ? { ...s, size } : s;
            })
          : list;
      res.json({ sessions: enriched });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const cwd = typeof body.cwd === 'string' ? body.cwd : '';
      const clientRequestId = parseClientMessageId(body.clientRequestId);
      if (clientRequestId === null) {
        res.status(400).json({
          error: 'session clientRequestId must be an 8-64 char alphanumeric/dash/underscore string',
        });
        return;
      }
      const initialPrefs = {
        model: typeof body.model === 'string' ? body.model : undefined,
        thoughtLevel: typeof body.thoughtLevel === 'string' ? body.thoughtLevel : undefined,
        mode: typeof body.mode === 'string' ? body.mode : undefined,
      };
      const snapshot = await sessions.createSession(cwd, initialPrefs, clientRequestId);
      res.status(201).json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  const forkSession = (kind: 'fork' | 'side') => async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const cwd = typeof body.cwd === 'string' ? body.cwd : undefined;
      const prefs = parsePreferredConfig(body.preferredConfig);
      if (prefs === null) {
        res.status(400).json({ error: 'preferredConfig must be an object' });
        return;
      }
      const snapshot = await sessions.forkSession(req.params.id, cwd, kind, prefs);
      res.status(201).json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  };
  router.post('/sessions/:id/fork', forkSession('fork'));
  router.post('/sessions/:id/side-chat', forkSession('side'));

  router.put('/sessions/:id/name', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title || title.length > 200) {
        res.status(400).json({ error: '会话名称须为 1–200 个字符' });
        return;
      }
      res.json({ title: await sessions.renameSession(req.params.id, title) });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/delete-preview', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const id = req.params.id;
      await sessions.assertSessionDeletable(id);
      const size = await cli.previewConversationDeletion(id);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ size });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/sessions/:id', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const id = req.params.id;
      await sessions.assertSessionDeletable(id);
      await cli.previewConversationDeletion(id);
      if (rejectIfUpdating(res)) return;
      await sessions.deleteSavedSession(id, () => cli.deleteConversation(id));
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/compact', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      await sessions.compactSession(req.params.id);
      res.json({ ok: true, sessionId: req.params.id });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const reload = req.query.reload === '1' || req.query.reload === 'true';
      if (reload && rejectIfCliMaintenance(res)) return;
      const rawLimit = typeof req.query.limit === 'string' ? req.query.limit.trim().toLowerCase() : '';
      let messageLimit: SessionMessageLimit = 'auto';
      if (rawLimit === 'auto-desktop') {
        messageLimit = 'auto-desktop';
      } else if (rawLimit !== '' && rawLimit !== 'auto') {
        const parsed = Number(rawLimit);
        if (Number.isFinite(parsed) && parsed === 0) {
          messageLimit = undefined;
        } else if (Number.isFinite(parsed) && parsed > 0) {
          messageLimit = Math.min(500, Math.floor(parsed));
        }
      }
      const model = typeof req.query.model === 'string' && req.query.model.trim() ? req.query.model.trim() : undefined;
      const thoughtLevel =
        typeof req.query.thoughtLevel === 'string' && req.query.thoughtLevel.trim()
          ? req.query.thoughtLevel.trim()
          : undefined;
      const preferredConfig = model || thoughtLevel ? { model, thoughtLevel } : undefined;
      const startedAt = Date.now();
      const snapshot = await sessions.loadOrGetSession(req.params.id, cwd, reload, preferredConfig, messageLimit);
      const loadMs = Date.now() - startedAt;
      console.log(
        `[session] ${new Date().toISOString()} load id=${req.params.id.slice(0, 8)} messages=${snapshot.messages.length}/${snapshot.totalMessages ?? snapshot.messages.length} loadMs=${loadMs}`
      );
      res.json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/subagents', (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store').json({ subagents: sessions.listSubagents(req.params.id) });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/subagents/:childId', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const snapshot = await sessions.subagentSnapshot(req.params.id, req.params.childId);
      res.set('Cache-Control', 'no-store').json(snapshot);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/subagents/:childId/prompt', (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const mode = sessions.sendSubagentPrompt(req.params.id, req.params.childId, req.body?.key, req.body?.text);
      res.status(202).set('Cache-Control', 'no-store').json({ accepted: true, mode });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/subagents/:childId/cancel', (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      sessions.cancelSubagentPrompt(req.params.id, req.params.childId, req.body?.key);
      res.status(202).set('Cache-Control', 'no-store').json({ accepted: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/messages', async (req: Request, res: Response) => {
    try {
      const before = typeof req.query.before === 'string' ? req.query.before.trim() : '';
      if (!before) {
        res.status(400).json({ error: 'Missing required query parameter: before' });
        return;
      }
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : DEFAULT_SESSION_PAGE_LIMIT;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_SESSION_PAGE_LIMIT;
      const page = await sessions.getMessagesBefore(req.params.id, before, limit, cwd);
      res.json(page);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/tools/:toolCallId', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const tool = await sessions.getToolCallDetail(req.params.id, req.params.toolCallId, cwd);
      if (!tool) {
        res.status(404).json({ error: 'Tool call detail not found' });
        return;
      }
      res.json({ tool });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/prompt', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      if (body.text !== undefined && typeof body.text !== 'string') {
        res.status(400).json({ error: 'prompt text must be a string' });
        return;
      }
      const text = typeof body.text === 'string' ? body.text : '';
      const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
      const images = parseImages(body.images);
      if (images === null) {
        res.status(400).json({ error: 'prompt images must be an array of valid image attachments' });
        return;
      }
      const attachmentIds = parseAttachmentIds(body.attachmentIds);
      if (attachmentIds === null) {
        res.status(400).json({ error: 'prompt attachmentIds must be an array of valid attachment IDs' });
        return;
      }
      const preferredConfig = parsePreferredConfig(body.preferredConfig);
      if (preferredConfig === null) {
        res.status(400).json({ error: 'prompt preferredConfig must be an object' });
        return;
      }
      const clientMessageId = parseClientMessageId(body.clientMessageId);
      if (clientMessageId === null) {
        res.status(400).json({
          error: 'prompt clientMessageId must be an 8-64 char alphanumeric/dash/underscore string',
        });
        return;
      }
      const { message, reloaded, stateVersion, completion } = await sessions.acceptAndStartPrompt(
        req.params.id,
        text,
        images,
        attachmentIds,
        cwd,
        preferredConfig,
        clientMessageId
      );
      void completion.catch(() => {});
      res.status(202).json({ ok: true, message, reloaded, stateVersion, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/cancel', async (req: Request, res: Response) => {
    try {
      await sessions.cancelTurn(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/permissions/:requestId', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const outcome = body.outcome;
      if (outcome !== 'selected' && outcome !== 'cancelled') {
        res.status(400).json({ error: 'permission outcome must be selected or cancelled' });
        return;
      }
      const optionId = typeof body.optionId === 'string' && body.optionId.trim() ? body.optionId.trim() : undefined;
      if (outcome === 'selected' && !optionId) {
        res.status(400).json({ error: 'permission optionId is required when outcome is selected' });
        return;
      }
      const resolved = sessions.respondPermission(req.params.id, req.params.requestId, outcome, optionId);
      res.json({ ok: true, resolved });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/elicitations/:requestId', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const action = body.action;
      if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
        res.status(400).json({ error: 'elicitation action must be accept, decline, or cancel' });
        return;
      }
      if (body.content !== undefined && (!body.content || typeof body.content !== 'object' || Array.isArray(body.content))) {
        res.status(400).json({ error: 'elicitation content must be an object' });
        return;
      }
      const resolved = sessions.respondElicitation(
        req.params.id,
        req.params.requestId,
        action,
        body.content as Record<string, unknown> | undefined
      );
      res.json({ ok: true, resolved });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post(
    '/uploads',
    express.raw({ type: 'application/octet-stream', limit: MAX_ATTACHMENT_BYTES }),
    async (req: Request, res: Response) => {
      try {
        if (!attachments) {
          res.status(503).json({ error: 'Attachment uploads are not enabled' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Uploaded file body is empty' });
          return;
        }
        const rawHeaderName = req.headers['x-file-name'];
        const rawName =
          typeof rawHeaderName === 'string'
            ? decodeHeaderFileName(rawHeaderName)
            : typeof req.query.name === 'string'
              ? req.query.name
              : undefined;
        const rawHeaderMime = req.headers['x-file-mime'];
        const rawMime =
          typeof rawHeaderMime === 'string'
            ? rawHeaderMime
            : typeof req.query.mimeType === 'string'
              ? req.query.mimeType
              : undefined;
        const stored = await attachments.saveBuffer(req.body, rawName, rawMime);
        res.status(201).json(attachments.toPublicMeta(stored));
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.get('/attachments/:id', async (req: Request, res: Response) => {
    try {
      if (!attachments) {
        res.status(404).json({ error: 'Attachment not found' });
        return;
      }
      const id = req.params.id;
      const meta = attachments.get(id);
      if (!meta) {
        res.status(404).json({ error: '附件不存在或已过期清理' });
        return;
      }
      if (meta.workspacePath) {
        try {
          workspaces.assertTrusted(meta.workspacePath);
        } catch (trustErr) {
          if (meta.sessionId) {
            attachments.revokeBySession(meta.sessionId);
          } else {
            attachments.revoke(id);
          }
          throw trustErr;
        }
      }

      const isWorkspaceScoped = Boolean(meta.workspacePath || !meta.owned);
      if (req.query.preview === '1' || req.query.preview === 'true') {
        const preview = await attachments.readTextPreview(id);
        if (!preview) {
          res.status(404).json({ error: '附件不存在或已过期清理' });
          return;
        }
        if (isWorkspaceScoped) {
          res.setHeader('Cache-Control', 'private, no-store');
        }
        res.json(preview);
        return;
      }

      const buf = await attachments.readBuffer(id);
      if (!buf) {
        res.status(404).json({ error: '附件文件不存在或已过期清理' });
        return;
      }

      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      const allowInline = !forceDownload && isSafeInlineMediaMime(meta.mimeType);
      const isVideoInline = allowInline && !isSafeInlineImageMime(meta.mimeType);
      const encodedName = encodeURIComponent(meta.name);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', isWorkspaceScoped ? 'private, no-store' : 'private, max-age=3600');
      res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
      if (allowInline) {
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedName}`);
        if (isVideoInline) {
          res.setHeader('Accept-Ranges', 'bytes');
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
          if (rangeHeader) {
            const parsedRange = parseByteRange(rangeHeader, buf.length);
            if (!parsedRange) {
              res.status(416);
              res.setHeader('Content-Range', `bytes */${buf.length}`);
              res.end();
              return;
            }
            const chunk = buf.subarray(parsedRange.start, parsedRange.end + 1);
            res.status(206);
            res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${buf.length}`);
            res.setHeader('Content-Length', String(chunk.length));
            res.end(chunk);
            return;
          }
        }
      } else {
        // Force sandbox + attachment disposition for non-media files (prevents SVG/HTML stored XSS)
        res.setHeader('Content-Security-Policy', 'sandbox');
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);
      }
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);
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

  router.get('/workspaces/browse', async (req: Request, res: Response) => {
    try {
      const targetPath = typeof req.query.path === 'string' ? req.query.path : undefined;
      const result = await workspaces.browseDirectory(targetPath);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/workspaces', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const targetPath = typeof body.path === 'string' ? body.path : '';
      const result = await workspaces.addTrustedWorkspace(targetPath);
      res.status(201).json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/workspaces', async (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const targetPath =
        typeof body.path === 'string'
          ? body.path
          : typeof req.query.path === 'string'
            ? req.query.path
            : '';
      const list = await workspaces.removeTrustedWorkspace(targetPath);
      res.json({ workspaces: list });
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

  router.get('/workspaces/tree', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const tree = await workspaces.listDirectoryTree(cwd, relPath);
      res.json(tree);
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

  router.get('/workspaces/media', async (req: Request, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      const media = await workspaces.resolveMediaFile(filePath, cwd);
      streamWorkspaceMediaFile(req, res, { ...media, forceDownload });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/updates/check', async (req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await updates.checkUpdates(force);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/updates/status', (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      res.json(updates.getUpdateStatus());
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/cli', async (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const job = await updates.startCliUpdate();
      res.status(job.state === 'running' ? 202 : 200).json({ ok: true, job });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/webui', async (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const job = await updates.startWebuiUpdate();
      res.status(job.state === 'running' ? 202 : 200).json({ ok: true, job });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/webui/confirm-pending', async (req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        jobId?: unknown;
        backupDirName?: unknown;
      };
      const result = await updates.confirmPendingWebuiCleanup({
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
        backupDirName: typeof body.backupDirName === 'string' ? body.backupDirName : undefined,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Catch-all JSON 404 for unmatched /api/* endpoints (never fall through to Express HTML error pages)
  router.use((req: Request, res: Response) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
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

function parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | null {
  if (!Number.isFinite(totalSize) || totalSize <= 0) return null;
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
    return null;
  }
  return { start, end };
}

function streamWorkspaceMediaFile(
  req: Request,
  res: Response,
  media: {
    filePath: string;
    fileName: string;
    size: number;
    mimeType: string;
    forceDownload: boolean;
  }
): void {
  const encodedName = encodeURIComponent(media.fileName);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Type', media.mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader(
    'Content-Disposition',
    `${media.forceDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodedName}`
  );

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
  let streamStart = 0;
  let streamEnd = media.size > 0 ? media.size - 1 : 0;

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, media.size);
    if (!parsed) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${media.size}`);
      res.end();
      return;
    }
    streamStart = parsed.start;
    streamEnd = parsed.end;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${streamStart}-${streamEnd}/${media.size}`);
    res.setHeader('Content-Length', String(streamEnd - streamStart + 1));
  } else {
    res.status(200);
    res.setHeader('Content-Length', String(media.size));
  }

  if (media.size === 0 || req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(media.filePath, { start: streamStart, end: streamEnd });
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', cleanup);
  stream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(500).json({ error: '读取媒体文件失败' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  stream.pipe(res);
}

function decodeHeaderFileName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function handleRouteError(res: Response, err: unknown): void {
  if (err instanceof UpdateError) {
    res.status(err.statusCode).json({ error: err.message, ...(err.logs ? { logs: err.logs } : {}) });
    return;
  }
  if (err instanceof WorkspaceError || err instanceof AttachmentError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/ACP client (?:is )?paused (?:for|during) CLI update/i.test(msg)) {
    res.status(503).json({ error: '正在更新 Antigravity CLI，请稍候完成后再试' });
    return;
  }
  const statusCode = /^Session not found:/i.test(msg)
    ? 404
    : /仍在执行中/.test(msg)
      ? 409
      : /unsupported|^Prompt cannot be empty$|附件已失效/i.test(msg)
        ? 400
        : 500;
  res.status(statusCode).json({ error: msg });
}
