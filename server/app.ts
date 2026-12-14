import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createSubagentObserver } from './subagent-observer.js';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientWsMessage, ServerWsMessage } from '../shared/protocol.js';
import { AcpClient } from './acp-client.js';
import { AttachmentStore } from './attachment-store.js';
import { AuthService } from './auth.js';
import { CliBridge } from './cli-bridge.js';
import { createJsonGzipMiddleware } from './compression.js';
import { getAccessibleUrls, loadServerConfig, readWebuiVersion, resolveProjectRoot } from './config.js';
import { createApiRouter } from './routes.js';
import { SessionManager } from './session-manager.js';
import { TURN_METRICS_FILE_NAME, TurnMetricsStore } from './turn-metrics-store.js';
import {
  reportSelfUpdateListening,
  resolveProcessReleaseIdentity,
  spawnDetachedSelfRestart,
  UpdateService,
} from './update-service.js';
import { WorkspaceService } from './workspace-service.js';
import { createWsSessionGuard, parseClientWsMessage, validateWsOrigin } from './ws-guard.js';

if (process.argv.includes('--self-check')) {
  const checkConfig = loadServerConfig();
  const checkRuntimeRoot = checkConfig.runtimeRoot || checkConfig.projectRoot;
  const checkClientIndex = path.join(checkRuntimeRoot, 'dist', 'client', 'index.html');
  if (!fs.existsSync(checkClientIndex)) {
    console.error(`[self-check] missing client entry: ${checkClientIndex}`);
    process.exit(1);
  }
  fs.accessSync(path.join(import.meta.dirname, 'subagent-observer-handler.mjs'), fs.constants.R_OK);
  const checkVersion = readWebuiVersion(checkRuntimeRoot);
  express();
  console.log(`AGY_SELF_CHECK_OK ${checkVersion}`);
  process.exit(0);
}

const config = loadServerConfig();
const appFilePath = fileURLToPath(import.meta.url);
const isDevSource = appFilePath.endsWith('.ts');
const loadedModuleRoot = resolveProjectRoot(path.dirname(appFilePath));
const processIdentity = resolveProcessReleaseIdentity(config.projectRoot, process.env, {
  loadedModuleRoot,
  isDevSource,
});
const runtimeRoot =
  processIdentity.mode === 'release' && processIdentity.runtimeRoot ? processIdentity.runtimeRoot : loadedModuleRoot;
const bootId = crypto.randomBytes(6).toString('hex');
const webuiVersion = readWebuiVersion(runtimeRoot);
const runningReleaseMode = processIdentity.mode;
const runningReleaseHead = processIdentity.head || undefined;
const runningReleaseDirName = processIdentity.releaseDirName || undefined;
const runningIdentityUnknown = processIdentity.identityUnknown;
const runningIdentityReason = processIdentity.unknownReason;

const auth = new AuthService(config.authToken, config.trustProxy, {
  globalMaxFailures: config.authGlobalMaxFailures,
  globalWindowMs: config.authGlobalWindowMs,
  epochFile: path.join(path.dirname(config.authTokenFile), '.agy-webui.epoch'),
});
const workspaces = new WorkspaceService(config);
const attachments = new AttachmentStore();
const turnMetrics = new TurnMetricsStore({
  filePath: path.join(config.projectRoot, TURN_METRICS_FILE_NAME),
});
const cli = new CliBridge(config);
const observerKey = crypto.createHash('sha256').update(config.projectRoot).digest('hex').slice(0, 16);
const observer = await createSubagentObserver({
  dataRoot: path.join(os.homedir(), '.agy-webui', observerKey),
  runtimeRoot,
  onChange: row => sessions.publishSubagents(row.rootConversationId, row),
  onError: stage => console.warn('[observer] Metadata operation failed:', stage),
}).catch(() => {
  console.warn('[observer] Unable to enable background agent observation');
  return undefined;
});
const acp = new AcpClient({
  agyBin: config.agyBin,
  processPerSession: config.processPerSession,
  cwd: config.projectRoot,
  env: observer?.envForAcp(config.childEnv) ?? config.childEnv,
  observerDirectory: observer?.additionalDirectory,
  clientVersion: webuiVersion,
});
const sessions: SessionManager = new SessionManager(acp, workspaces, {
  observer,
  agySettingsPath: config.agySettingsPath,
  webuiSettingsPath: config.webuiSettingsPath,
  applyCliPermissions: config.applyCliPermissions,
  attachments,
  turnMetrics,
  sessionLabelsPath: path.join(config.projectRoot, '.agy-webui.session-labels.json'),
  compactionHistoryPath: path.join(config.projectRoot, '.agy-webui.compactions.json'),
  bootId,
  isSocketAuthorized: (ws) => wsSessionGuard.isSocketAuthorized(ws),
  onTurnFinished: () => {
    if (updates.isCliMaintenanceActive()) return;
    void cli
      .refreshUsageIfStale()
      .then((usage) => {
        if (usage && !usage.error) {
          sessions.broadcastGlobal({ type: 'quota_updated', usage });
        }
      })
      .catch(() => {});
  },
});

const updates = new UpdateService(config, acp, cli, sessions, {
  bootId,
  runningWebuiVersion: webuiVersion,
  runningReleaseMode,
  runningReleaseDirName,
  runningReleaseHead,
  runningIdentityUnknown,
  runningIdentityReason,
  onRestart: (mode, ctx) => {
    console.log(`[update] Self-update complete; restarting server (mode=${mode})...`);
    if (mode === 'spawn') {
      const entryScript = path.join(config.projectRoot, 'dist', 'server', 'server', 'index.js');
      spawnDetachedSelfRestart({
        oldPid: process.pid,
        port: config.port,
        host: config.host,
        entryScript: fs.existsSync(entryScript) ? entryScript : process.argv[1],
        argv: process.argv.slice(2),
        cwd: config.projectRoot,
        env: process.env,
        jobId: ctx.jobId,
        restartToken: ctx.restartToken,
        targetHead: ctx.targetHead,
      });
    }
    shutdown('SELF_UPDATE');
  },
});

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16mb' }));

// Security headers for remote browser access
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
  );
  next();
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 20 * 1024 * 1024,
  perMessageDeflate: {
    threshold: 1024,
    zlibDeflateOptions: { level: 4 },
    clientNoContextTakeover: true,
    serverNoContextTakeover: true,
  },
});

const wsSessionGuard = createWsSessionGuard(auth, wss);

app.use(
  '/api',
  createJsonGzipMiddleware(),
  createApiRouter({
    config,
    auth,
    acp,
    cli,
    workspaces,
    sessions,
    attachments,
    updates,
    bootId,
    webuiVersion,
    disconnectSessionSockets: wsSessionGuard.disconnectSessionSockets,
    disconnectAllSockets: wsSessionGuard.disconnectAllSockets,
  })
);

// Serve built client assets from active runtimeRoot (base checkout or isolated release directory)
const clientDistDir = path.join(runtimeRoot, 'dist', 'client');
if (fs.existsSync(clientDistDir)) {
  // Serve hashed Vite bundles with immutable caching and strict 404 (never fall back to text/html index.html)
  app.use(
    '/assets',
    express.static(path.join(clientDistDir, 'assets'), {
      maxAge: '1y',
      immutable: true,
    })
  );
  app.use('/assets', (_req, res) => {
    res.status(404).type('text/plain').send('Asset not found');
  });

  app.use(
    express.static(clientDistDir, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/ws' || req.path.startsWith('/assets/')) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
}

// Express JSON error boundary (catches malformed JSON bodies & unexpected errors)
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
  const status =
    errObj?.type === 'entity.parse.failed'
      ? 400
      : typeof errObj?.status === 'number'
        ? errObj.status
        : typeof errObj?.statusCode === 'number'
          ? errObj.statusCode
          : 500;
  const message =
    errObj?.type === 'entity.parse.failed'
      ? 'Invalid JSON request body'
      : err instanceof Error
        ? err.message
        : 'Internal server error';
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});

server.on('upgrade', (req, socket, head) => {
  let url: URL;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  if (!validateWsOrigin(req.headers.origin, req.headers.host, config.allowedOrigins)) {
    console.warn(`[ws] ${new Date().toISOString()} rejected reason=origin ${auth.formatClientLogMeta(req)}`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const authResult = auth.authenticateRequest(req);
  if (authResult.rateLimited) {
    const retryAfter = authResult.retryAfterSec ?? 60;
    console.warn(
      `[ws] ${new Date().toISOString()} rejected reason=rate-limit ${auth.formatClientLogMeta(req)} retryAfter=${retryAfter}s`
    );
    socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retryAfter}\r\n\r\n`);
    socket.destroy();
    return;
  }

  if (!authResult.authenticated) {
    console.warn(`[ws] ${new Date().toISOString()} rejected reason=auth ${auth.formatClientLogMeta(req)}`);
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wsSessionGuard.attachSocket(ws, authResult.sessionId);
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  if (!wsSessionGuard.ensureSocketAuthorized(ws)) {
    return;
  }
  console.log(`[ws] ${new Date().toISOString()} connected ${auth.formatClientLogMeta(req)}`);
  sessions.registerSocket(ws);

  const acpStatus = acp.getStatus();
  sendWs(ws, {
    type: 'acp_status',
    connected: acpStatus.connected,
    version: acpStatus.version,
    bootId,
  });

  // Immediately hydrate all currently pending approvals/questions so browser refreshes & reconnects restore popups
  const pending = sessions.getAllPendingInteractions();
  sendWs(ws, {
    type: 'pending_sync',
    permissions: pending.permissions,
    elicitations: pending.elicitations,
  });

  // Also hydrate the latest in-memory cached quota on WS connect/reconnect (zero extra CLI calls)
  // so clients returning from background/other tabs never miss a turn-end quota_updated broadcast.
  const cachedUsage = cli.getCachedUsage();
  if (cachedUsage) {
    sendWs(ws, { type: 'quota_updated', usage: cachedUsage });
  }

  ws.on('message', async (raw) => {
    if (!wsSessionGuard.ensureSocketAuthorized(ws)) {
      return;
    }
    const parsed = parseClientWsMessage(raw.toString('utf8'));
    if (!parsed.ok) {
      sendWs(ws, { type: 'error', message: parsed.error });
      return;
    }
    const msg: ClientWsMessage = parsed.msg;

    try {
      switch (msg.type) {
        case 'ping':
          sendWs(ws, { type: 'pong' });
          break;
        case 'sync_quota': {
          const latest = cli.getCachedUsage();
          if (latest) {
            sendWs(ws, { type: 'quota_updated', usage: latest });
          }
          break;
        }
        case 'subscribe':
          await sessions.subscribe(ws, msg.sessionId, msg.skipSnapshot, msg.preferredConfig, msg.messageLimit);
          break;
        case 'unsubscribe':
          sessions.unsubscribe(ws, msg.sessionId);
          break;
        case 'prompt':
          if (updates.isUpdating()) {
            throw new Error('正在执行系统更新，请稍候完成后再发送消息');
          }
          // Fire-and-forget async turn so WS remains responsive for cancel/steering/permission responses
          void sessions
            .sendPrompt(msg.sessionId, msg.text, msg.images || [], msg.attachmentIds || [], undefined, undefined, msg.clientMessageId)
            .catch((err) => {
              sendWs(ws, {
                type: 'error',
                sessionId: msg.sessionId,
                message: err instanceof Error ? err.message : String(err),
              });
            });
          break;
        case 'cancel':
          await sessions.cancelTurn(msg.sessionId);
          break;
        case 'set_config':
          if (updates.isUpdating()) {
            throw new Error('正在执行系统更新，请稍候完成后再修改配置');
          }
          await sessions.setConfigOption(msg.sessionId, msg.configId, msg.value);
          break;
        case 'set_mode':
          if (updates.isUpdating()) {
            throw new Error('正在执行系统更新，请稍候完成后再切换模式');
          }
          await sessions.setMode(msg.sessionId, msg.modeId);
          break;
        case 'permission_response':
          sessions.respondPermission(msg.sessionId, msg.requestId, msg.outcome, msg.optionId);
          break;
        case 'elicitation_response':
          sessions.respondElicitation(msg.sessionId, msg.requestId, msg.action, msg.content);
          break;
      }
    } catch (err) {
      sendWs(ws, {
        type: 'error',
        sessionId: 'sessionId' in msg ? msg.sessionId : undefined,
        message: err instanceof Error ? err.message : String(err),
      });
      // Server-driven rollback for failed optimistic config/mode mutations (avoids client error->subscribe loops)
      if (msg.type === 'set_config' || msg.type === 'set_mode') {
        const snap = sessions.getCachedSnapshot(msg.sessionId);
        if (snap) {
          sendWs(ws, { type: 'session_snapshot', snapshot: snap, bootId });
        }
      }
    }
  });
});

function sendWs(ws: WebSocket, payload: ServerWsMessage): void {
  if (ws.readyState === ws.OPEN && wsSessionGuard.ensureSocketAuthorized(ws)) {
    ws.send(JSON.stringify(payload));
  }
}

server.listen(config.port, config.host, () => {
  reportSelfUpdateListening(config.projectRoot, bootId, process.env, {
    loadedModuleRoot,
    isDevSource,
    identity: processIdentity,
  });
  const urls = getAccessibleUrls(config.host, config.port);
  const trusted = workspaces.listTrusted();
  const isLoopback = config.host === '127.0.0.1' || config.host === 'localhost' || config.host === '::1';
  console.log('\n========================================');
  console.log(`  AGY WebUI v${webuiVersion} (Official ACP Bridge)`);
  console.log('========================================');
  if (runningReleaseDirName && runningReleaseHead) {
    console.log(`  Active release: ${runningReleaseDirName} (${runningReleaseHead.slice(0, 7)})`);
  }
  console.log('  Access URLs:');
  for (const u of urls) console.log(`    - ${u}`);
  console.log(`  Trusted workspaces: ${trusted.length} (from ${config.agySettingsPath})`);
  console.log(`  CLI permission rules: ${config.applyCliPermissions ? 'enabled (deny > ask > allow)' : 'disabled (manual review)'}`);
  console.log(`  Trust proxy: ${config.trustProxy || 'loopback'}`);
  console.log(`  Proxy (for agy): ${config.proxySummary}`);
  console.log(
    `  WebUI self-update: ${config.enableSelfUpdate ? `enabled (restart=${config.selfUpdateRestartMode || 'exit'})` : 'disabled'}`
  );
  if (config.authTokenGenerated) {
    console.log(`  Generated Auth Token (saved to ${config.authTokenFile}):`);
    console.log(`    ${config.authToken}`);
  } else if (!process.env.AUTH_TOKEN) {
    console.log(`  Auth Token file: ${config.authTokenFile}`);
  } else {
    console.log('  Auth Token: loaded from AUTH_TOKEN env');
  }
  if (config.authTokenWeak) {
    console.warn(
      `\n  [SECURITY WARNING] Current AUTH_TOKEN is weak (<12 chars or common password)!${
        !isLoopback ? ' Server is bound to a non-loopback address!' : ''
      }\n  Please clear AUTH_TOKEN in .env to auto-generate a high-entropy token, or set a strong >=16 char token.\n`
    );
  }
  console.log('========================================\n');

  // Pre-warm ACP, local model catalog, and conversation disk sizes once asynchronously
  void acp.ensureStarted().catch((err) => {
    console.error('[acp] initial startup failed:', err instanceof Error ? err.message : err);
  });
  void cli.prewarmModels().catch(() => {});
  void cli.getConversationSizes().catch(() => {});
});

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[server] Received ${signal}, shutting down...`);
  acp.dispose();
  observer?.markDisconnected();
  const flushed = observer?.close();
  attachments.dispose();
  // Close active WS clients with standard 1001 Going Away (never 4001, so browser reconnects cleanly)
  const closeReason = signal === 'SELF_UPDATE' ? 'Server restarting' : 'Server shutting down';
  for (const client of wss.clients) {
    try {
      client.close(1001, closeReason);
    } catch {
      // ignore close errors
    }
  }
  wss.close();
  server.close(async () => {
    await flushed;
    process.exit(0);
  });
  // Immediately close idle Keep-Alive HTTP sockets so the old process exits quickly instead of holding the port
  server.closeIdleConnections?.();
  setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(0);
  }, 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
