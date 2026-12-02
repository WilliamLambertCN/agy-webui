import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { buildElicitationContent } from '../client/lib/elicitation.js';
import { formatToolCardTitle, parseFileLinkHref, toDisplayRelativePath } from '../client/lib/fileLinks.js';
import { AcpClient } from '../server/acp-client.js';
import { AttachmentError, AttachmentStore } from '../server/attachment-store.js';
import {
  AuthService,
  formatClientLogMeta,
  getClientIp,
  isHttpsRequest,
  isLoopbackAddress,
  parseCookies,
  parseTrustProxyMode,
  toRateLimitKey,
} from '../server/auth.js';
import {
  CliBridge,
  extractSettingsModelPrefs,
  parseAgyModelsOutput,
  parseConversationsListSizes,
} from '../server/cli-bridge.js';
import { acceptsGzip, createJsonGzipMiddleware } from '../server/compression.js';
import {
  isWeakAuthToken,
  normalizeWorkspacePath,
  parseWindowsProxyServer,
  readPackageVersionFromDisk,
  readWebuiVersion,
  resolveProjectRoot,
  type ServerConfig,
} from '../server/config.js';
import {
  compileGoStyleRegex,
  evaluateCliPermission,
  extractCliPermissionRules,
  type CliPermissionRules,
} from '../server/permission-policy.js';
import { createApiRouter, sanitizeSettingsForDisplay } from '../server/routes.js';
import {
  applyAcpSessionUpdate,
  clampToolOutput,
  selectAdaptiveTailMessages,
  SessionManager,
  type ManagedSessionState,
} from '../server/session-manager.js';
import {
  buildNpmEnv,
  clampLogOutput,
  cleanupCompletedSelfUpdateBackups,
  compareSemver,
  fetchGitHubHttpsText,
  normalizeSemverTag,
  parseGitStatusDirtyFiles,
  parseGitStatusDirtySummary,
  PENDING_UPDATE_MARKER_FILE,
  redactSensitiveUrls,
  stripAnsi,
  UpdateService,
  type CommandRunner,
  type RemoteHttpFetcher,
} from '../server/update-service.js';
import {
  isSensitiveFileName,
  isSensitiveFilePath,
  parseGitStatusPorcelain,
  WorkspaceService,
} from '../server/workspace-service.js';
import { parseClientWsMessage, validateWsOrigin } from '../server/ws-guard.js';
import { SessionStateVersionTracker } from '../shared/protocol.js';

function makeEmptyManagedState(overrides: Partial<ManagedSessionState> = {}): ManagedSessionState {
  return {
    sessionId: 'sess-1',
    cwd: 'D:\\demo',
    title: 'New',
    isRunning: true,
    stateVersion: 0,
    activePromptCount: 1,
    isReplaying: false,
    silentRehydrate: false,
    pendingLocalPromptTexts: [],
    lastActiveAt: Date.now(),
    usage: null,
    configOptions: [],
    modes: null,
    acpCommands: [],
    messages: [],
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    subscribers: new Set(),
    lastError: null,
    ...overrides,
  };
}

test('normalizeWorkspacePath handles Windows ACP leading-slash paths and case insensitivity', () => {
  const fromSettings = normalizeWorkspacePath('D:\\Workspaces\\Demo\\agy-webui', 'win32');
  const fromAcp = normalizeWorkspacePath('/D:/Workspaces/Demo/agy-webui/', 'win32');
  const mixedCase = normalizeWorkspacePath('d:/workspaces/demo/agy-webui', 'win32');

  assert.equal(fromSettings, 'd:/workspaces/demo/agy-webui');
  assert.equal(fromAcp, fromSettings);
  assert.equal(mixedCase, fromSettings);
});

test('normalizeWorkspacePath handles POSIX paths cleanly', () => {
  const p1 = normalizeWorkspacePath('/Users/alice/dev/repo/', 'darwin');
  const p2 = normalizeWorkspacePath('/Users/alice/dev/repo', 'darwin');
  assert.equal(p1, '/Users/alice/dev/repo');
  assert.equal(p2, p1);
});

test('AuthService verifies token, signs/validates/revokes session cookies, and rate limits', () => {
  const auth = new AuthService('super-secret-token-12345');
  assert.equal(auth.verifyRawToken('super-secret-token-12345'), true);
  assert.equal(auth.verifyRawToken('wrong-token'), false);

  const now = 1_700_000_000_000;
  const cookie = auth.createSessionCookieValue(now);
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), true);
  assert.equal(auth.verifySessionCookieValue(`${cookie}tampered`, now + 60_000), false);
  // Expired after 31 days
  assert.equal(auth.verifySessionCookieValue(cookie, now + 31 * 86_400_000), false);

  // Server-side epoch revocation invalidates prior cookies immediately (R13)
  auth.revokeAllSessions();
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), false);
  const freshCookie = auth.createSessionCookieValue(now + 60_000);
  assert.equal(auth.verifySessionCookieValue(freshCookie, now + 120_000), true);

  const parsed = parseCookies(`foo=bar; agy_webui_session=${freshCookie}`);
  assert.equal(parsed.agy_webui_session, freshCookie);

  for (let i = 0; i < 15; i++) {
    assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, true);
  }
  assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, false);
  auth.clearLoginRateLimit('10.0.0.5');
  assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, true);
});

test('R01: parseClientWsMessage rejects null, primitives, arrays, and malformed payloads safely', () => {
  assert.equal(parseClientWsMessage('null').ok, false);
  assert.equal(parseClientWsMessage('123').ok, false);
  assert.equal(parseClientWsMessage('[]').ok, false);
  assert.equal(parseClientWsMessage('{bad json').ok, false);
  assert.equal(parseClientWsMessage('{}').ok, false);
  assert.equal(parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 123 })).ok, false);
  assert.equal(
    parseClientWsMessage(JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', images: 'not-array' })).ok,
    false
  );
  assert.equal(
    parseClientWsMessage(
      JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', images: [{ mimeType: 'text/plain', data: 'abc' }] })
    ).ok,
    false
  );

  const valid = parseClientWsMessage(
    JSON.stringify({
      type: 'prompt',
      sessionId: 's1',
      text: 'hello',
      images: [{ mimeType: 'image/png', data: 'AAAA', name: 'a.png' }],
    })
  );
  assert.equal(valid.ok, true);
});

test('R04: validateWsOrigin blocks cross-origin/different-port CSWSH while permitting same-host and ALLOWED_ORIGINS', () => {
  assert.equal(validateWsOrigin(undefined, '127.0.0.1:3080', []), true);
  assert.equal(validateWsOrigin('http://127.0.0.1:3080', '127.0.0.1:3080', []), true);
  assert.equal(validateWsOrigin('http://127.0.0.1:5173', '127.0.0.1:3080', []), false);
  assert.equal(validateWsOrigin('https://evil.example', '127.0.0.1:3080', []), false);
  assert.equal(validateWsOrigin('not-a-url', '127.0.0.1:3080', []), false);
  assert.equal(
    validateWsOrigin('https://agy.example.com', '127.0.0.1:3080', ['https://agy.example.com']),
    true
  );
});

test('R05 & R15: isWeakAuthToken detects short/common tokens and resolveProjectRoot finds agy-webui root', () => {
  assert.equal(isWeakAuthToken('admin123'), true);
  assert.equal(isWeakAuthToken('12345678901'), true);
  assert.equal(isWeakAuthToken('password123'), true);
  assert.equal(isWeakAuthToken('xK9_pQ2mN8vL4rT7zW1cB5yF'), false);

  const root = resolveProjectRoot();
  assert.equal(path.basename(root), 'agy-webui');
});

test('R08 & R25: applyAcpSessionUpdate handles steering queue, cross-message tool_call_update, and initial current_mode_update', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['first prompt', 'steer msg'] });

  // Deduplicates queued local prompts cleanly
  assert.equal(
    applyAcpSessionUpdate(state, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'first prompt' },
    }).length,
    0
  );

  // Assistant starts tool call in M1
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'npm test',
    status: 'in_progress',
  });
  assert.equal(state.messages.length, 1);
  const firstAssistantMsgId = state.messages[0].id;

  // Mid-turn user steering message M2 gets appended directly (as sendPrompt does)
  state.messages.push({
    id: 'msg_steer',
    role: 'user',
    timestamp: new Date().toISOString(),
    blocks: [{ id: 'blk_steer', kind: 'text', text: 'steer msg' }],
  });

  // Subsequent tool_call_update for call_1 must update M1 in place instead of creating a stub in M3
  const patches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'ok' },
  });
  assert.equal(state.messages.length, 2);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].kind, 'tool_upsert');
  if (patches[0].kind === 'tool_upsert') {
    assert.equal(patches[0].messageId, firstAssistantMsgId);
    assert.equal(patches[0].tool.status, 'completed');
  }

  // current_mode_update when modes was null still records currentModeId (R25)
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'current_mode_update',
    currentModeId: 'plan',
  });
  assert.equal(state.modes?.currentModeId, 'plan');
});

test('applyAcpSessionUpdate reduces streaming thoughts, text, tool calls, and usage cleanly', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['hello'] });

  const echoPatches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'hello' },
  });
  assert.equal(echoPatches.length, 0);
  assert.equal(state.messages.length, 0);

  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Checking ' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'files...' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'git status',
    status: 'in_progress',
    rawInput: { CommandLine: 'git status' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'On branch main' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'All clean!' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'usage_update',
    used: 524288,
    size: 1048576,
  });

  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].blocks.length, 3);
  assert.equal(state.messages[0].blocks[0].kind, 'thought');
  assert.equal((state.messages[0].blocks[0] as { text: string }).text, 'Checking files...');
  assert.equal(state.messages[0].blocks[1].kind, 'tool');
  const toolBlock = state.messages[0].blocks[1];
  assert.equal(toolBlock.kind, 'tool');
  assert.equal(toolBlock.tool.status, 'completed');
  assert.deepEqual(toolBlock.tool.rawInput, { CommandLine: 'git status' });
  assert.deepEqual(toolBlock.tool.rawOutput, { output: 'On branch main' });
  assert.equal(state.usage?.used, 524288);
  assert.equal(state.usage?.percentage, 50);
});

test('R16: parseGitStatusPorcelain extracts branch, ahead/behind, renames, and unquoted paths', () => {
  const sample = [
    '## main...origin/main [ahead 2, behind 1]',
    ' M server/index.ts',
    'R  old/name.ts -> new/name.ts',
    '?? "docs/中文说明.md"',
  ].join('\n');
  const parsed = parseGitStatusPorcelain(sample);
  assert.equal(parsed.isRepo, true);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.dirty, true);
  assert.equal(parsed.changedCount, 3);
  assert.deepEqual(parsed.files[0], { status: 'M', path: 'server/index.ts' });
  assert.deepEqual(parsed.files[1], { status: 'R', path: 'new/name.ts' });
  assert.deepEqual(parsed.files[2], { status: '??', path: 'docs/中文说明.md' });
});

test('parseWindowsProxyServer handles plain host:port, URLs, and multi-protocol WinINET strings', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:20808'), {
    httpProxy: 'http://127.0.0.1:20808',
    httpsProxy: 'http://127.0.0.1:20808',
  });
  assert.deepEqual(parseWindowsProxyServer('http://127.0.0.1:7890'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7891',
  });
  assert.deepEqual(parseWindowsProxyServer('socks=127.0.0.1:10808'), {
    httpProxy: 'socks5://127.0.0.1:10808',
    httpsProxy: 'socks5://127.0.0.1:10808',
  });
});

test('R13: sanitizeSettingsForDisplay redacts sensitive keys, env, headers, and proxy credentials', () => {
  const sanitized = sanitizeSettingsForDisplay({
    model: 'gemini-4-neon',
    proxy: 'http://alice:supersecret@127.0.0.1:7890',
    mcpServers: {
      demo: {
        command: 'node',
        env: { GITHUB_TOKEN: 'ghp_123', FOO: 'bar' },
        headers: { Authorization: 'Bearer xyz' },
      },
    },
    apiKey: 'AIza-secret',
  }) as Record<string, unknown>;

  assert.equal(sanitized.model, 'gemini-4-neon');
  assert.equal(sanitized.proxy, 'http://***:***@127.0.0.1:7890');
  assert.equal(sanitized.apiKey, '[REDACTED]');
  const mcp = sanitized.mcpServers as { demo: { env: Record<string, string>; headers: Record<string, string> } };
  assert.equal(mcp.demo.env.GITHUB_TOKEN, '[REDACTED]');
  assert.equal(mcp.demo.env.FOO, '[REDACTED]');
  assert.equal(mcp.demo.headers.Authorization, '[REDACTED]');
});

test('R10: buildElicitationContent serializes numbers/integers as numbers and validates required/min/max', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      count: { type: 'integer', title: '数量', minimum: 1, maximum: 10 },
      ratio: { type: 'number', title: '比例' },
      choice: { type: 'string', title: '方案', oneOf: [{ const: 'a', title: 'A' }] },
      choice_other: { type: 'string', title: '其他' },
    },
    required: ['count', 'choice'],
  };

  // Missing required field fails
  const missing = buildElicitationContent(schema, { count: '3' });
  assert.equal(missing.ok, false);

  // Out of bounds fails
  const oob = buildElicitationContent(schema, { count: '20', choice: 'a' });
  assert.equal(oob.ok, false);

  // Paired _other satisfies required choice; numeric strings become real JS numbers
  const valid = buildElicitationContent(schema, { count: '5', ratio: '0.75', choice: '', choice_other: '自定义方案' });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.strictEqual(valid.content.count, 5);
    assert.strictEqual(valid.content.ratio, 0.75);
    assert.strictEqual(valid.content.choice_other, '自定义方案');
  }
});

test('R03 & R25: isSensitiveFileName/Path blocks secrets & symlinks, and readFilePreview supports relative cwd', async () => {
  assert.equal(isSensitiveFileName('.env'), true);
  assert.equal(isSensitiveFileName('.env.local'), true);
  assert.equal(isSensitiveFileName('.agy-webui.token'), true);
  assert.equal(isSensitiveFileName('id_ed25519'), true);
  assert.equal(isSensitiveFileName('.npmrc'), true);
  assert.equal(isSensitiveFileName('server.key'), true);
  assert.equal(isSensitiveFileName('cert.pem'), true);
  assert.equal(isSensitiveFileName('local.properties'), true);
  assert.equal(isSensitiveFileName('gcp-credentials.json'), true);
  assert.equal(isSensitiveFileName('.env.example'), false);
  assert.equal(isSensitiveFileName('config.ts'), false);
  assert.equal(isSensitiveFilePath('/home/alice/.ssh/config'), true);
  assert.equal(isSensitiveFilePath('/home/alice/.aws/config'), true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-test-'));
  try {
    const safeFile = path.join(tmpDir, 'hello.txt');
    const secretFile = path.join(tmpDir, '.env');
    await fs.writeFile(safeFile, 'line1\nline2\n', 'utf8');
    await fs.writeFile(secretFile, 'SECRET=1\n', 'utf8');

    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);

    // Relative path resolves cleanly against trusted cwd (R25)
    const preview = await ws.readFilePreview('hello.txt', tmpDir);
    assert.equal(preview.content, 'line1\nline2\n');

    // Direct .env is blocked
    await assert.rejects(() => ws.readFilePreview(secretFile), /敏感文件/);

    // Symlink safe-link.txt -> .env is blocked AFTER realpath (R03)
    const linkPath = path.join(tmpDir, 'safe-link.txt');
    let symlinkCreated = false;
    try {
      await fs.symlink(secretFile, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation; skip only symlink assertion
    }
    if (symlinkCreated) {
      await assert.rejects(() => ws.readFilePreview(linkPath), /敏感文件/);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R06: SessionManager auto-rehydrates session in ACP after disconnect before sendPrompt/setMode', async () => {
  const { EventEmitter } = await import('node:events');
  const calls: string[] = [];
  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {},
    async request(method: string) {
      calls.push(method);
      if (method === 'session/new') {
        return {
          sessionId: 'sess-rehydrate-1',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/load') {
        // Emit a replay message during rehydrate; must NOT duplicate existing messages
        fakeAcp.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: 'sess-rehydrate-1',
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed' } },
          },
        });
        return { sessionId: 'sess-rehydrate-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  // Simulate ACP process crash/disconnect -> clears loadedInCurrentAcp
  fakeAcp.emit('status', { connected: false, version: '1.5.18', error: 'crashed' });
  calls.length = 0;

  // Next sendPrompt must transparently call session/load before session/prompt
  await mgr.sendPrompt('sess-rehydrate-1', 'after restart');
  assert.deepEqual(calls, ['session/load', 'session/prompt']);

  const snap = await mgr.loadOrGetSession('sess-rehydrate-1', 'D:\\Projects\\demo', false);
  // Only the new prompt should exist (silent rehydrate suppressed replay duplicate)
  assert.equal(snap.messages.length, 1);
});

test('SessionManager prefers fresh ACP session/list title over stale cached title after CLI /rename', async () => {
  const { EventEmitter } = await import('node:events');
  let acpTitle = 'Old Title';
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/list') {
        return {
          sessions: [
            {
              sessionId: 'sess-rename-1',
              cwd: '/D:/Projects/demo',
              title: acpTitle,
              updatedAt: '2026-11-28T05:37:00Z',
            },
          ],
        };
      }
      if (method === 'session/load') {
        return { sessionId: 'sess-rename-1', configOptions: [] };
      }
      if (method === 'session/close') {
        return {};
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  const loaded = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo');
  assert.equal(loaded.title, 'Old Title');

  // Simulate external CLI /rename
  acpTitle = '[agy-webui] feat & fix';
  const listAfterRename = await mgr.listSessions(undefined, true);
  assert.equal(listAfterRename[0].title, '[agy-webui] feat & fix');

  // In-memory active session snapshot should also reflect the renamed title immediately
  const cachedSnap = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo', false);
  assert.equal(cachedSnap.title, '[agy-webui] feat & fix');
});

test('parseFileLinkHref parses Windows/POSIX file:// links with line ranges and rejects http links', () => {
  assert.deepEqual(
    parseFileLinkHref('file:///D:/Workspaces/Demo/agy-webui/server/config.ts#L140-L234'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/server/config.ts',
      startLine: 140,
      endLine: 234,
    }
  );
  assert.deepEqual(parseFileLinkHref('file:///Users/alice/my%20app/main.py#L12'), {
    path: '/Users/alice/my app/main.py',
    startLine: 12,
    endLine: 12,
  });
  assert.deepEqual(
    parseFileLinkHref('file:///D:/Workspaces/Demo/sample-app/启动脚本(示例).vbs#L1-L47'),
    {
      path: 'D:/Workspaces/Demo/sample-app/启动脚本(示例).vbs',
      startLine: 1,
      endLine: 47,
    }
  );
  assert.equal(parseFileLinkHref('https://antigravity.google/terms'), null);
  assert.equal(parseFileLinkHref(''), null);

  // Relative markdown links: ignored without baseFilePath, resolved cleanly when previewing a file on disk
  assert.equal(parseFileLinkHref('../.env.example'), null);
  assert.deepEqual(
    parseFileLinkHref('../.env.example', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\CLOUDFLARE_TUNNEL.md'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/.env.example',
      startLine: undefined,
      endLine: undefined,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('./RESOLUTION_20261202_03.md#L15-L30', 'D:/Workspaces/Demo/agy-webui/review/REVIEW_20261202_04.md'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/review/RESOLUTION_20261202_03.md',
      startLine: 15,
      endLine: 30,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('../server/routes.ts#L42', '/Users/alice/repo/docs/guide.md'),
    {
      path: '/Users/alice/repo/server/routes.ts',
      startLine: 42,
      endLine: 42,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('./guide.md#section-2', '/Users/alice/repo/docs/index.md'),
    {
      path: '/Users/alice/repo/docs/guide.md',
      startLine: undefined,
      endLine: undefined,
    }
  );
  // Anchors, directories (including trailing `.`/`..`), non-file schemes, absolute root, and non-absolute attachment base paths are rejected
  assert.equal(parseFileLinkHref('#section-1', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./subdir/', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('.', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('../..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./sub/..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('sub\\.', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\guide.md'), null);
  assert.equal(parseFileLinkHref('sub\\..', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\guide.md'), null);
  assert.equal(parseFileLinkHref('mailto:test@example.com', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('javascript:alert(1)', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('//cdn.example.com/a.md', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('/etc/passwd', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./sibling.md', 'notes.md'), null);
});

test('SessionManager handles ACP elicitation/create requests and returns accept content', async () => {
  const { EventEmitter } = await import('node:events');
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/new') {
        return { sessionId: 'sess-elicit-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  let repliedPayload: unknown = null;
  fakeAcp.emit('serverRequest', {
    id: '1',
    method: 'elicitation/create',
    params: {
      sessionId: 'sess-elicit-1',
      toolCallId: 'call_ask_1',
      mode: 'form',
      message: 'The agent has 1 question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick one', oneOf: [{ const: '1', title: 'A' }] },
        },
      },
    },
    respond: (res: unknown) => {
      repliedPayload = res;
    },
    reject: () => {
      throw new Error('should not reject');
    },
  });

  const snap = await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(snap.pendingElicitations.length, 1);
  const reqId = snap.pendingElicitations[0].requestId;

  // getAllPendingInteractions exposes pending elicitations across sessions for refresh/reconnect hydration
  const allPendingBefore = mgr.getAllPendingInteractions();
  assert.equal(allPendingBefore.elicitations.length, 1);
  assert.equal(allPendingBefore.elicitations[0].requestId, reqId);

  const ok = mgr.respondElicitation('sess-elicit-1', reqId, 'accept', { q1: '1' });
  assert.equal(ok, true);
  assert.deepEqual(repliedPayload, { action: 'accept', content: { q1: '1' } });
  assert.equal(mgr.getAllPendingInteractions().elicitations.length, 0);
  assert.equal(fakeAcp.recycleCount, 0);

  // Now that session is idle, an explicit reload=true recycles ACP to reconcile fresh CLI turns from disk
  await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(fakeAcp.recycleCount, 1);
});

test('parseAgyModelsOutput collapses effort-suffixed slugs into base ACP model choices', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(sample), [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]);
});

test('parseConversationsListSizes extracts session disk sizes cleanly from agy conversations list stdout', () => {
  const sample = [
    'Saved conversations: 2 (total 44.0 MB)',
    '',
    'ID                                    SIZE     MODIFIED          STATUS  TITLE',
    '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-30 01:41  idle    [agy-webui] feat & fix',
    '5b87be64-b316-4c32-b6e2-ce4971029f9a  920 KB   2026-11-30 01:02  active  Tool Call Generation Request',
  ].join('\n');
  const map = parseConversationsListSizes(sample);
  assert.equal(map.size, 2);
  assert.equal(map.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(map.get('5b87be64-b316-4c32-b6e2-ce4971029f9a'), '920 KB');
});

test('evaluateCliPermission enforces deny > ask > allow with Go regex flags, ../* containment, and fail-closed safety', () => {
  const rules: CliPermissionRules = {
    allow: ['read_file(*)', 'write_file(*)', 'command(*)'],
    deny: [
      'read_file(*.env*)',
      'read_file(*local.properties)',
      'read_file(*.key)',
      'read_file(~/.ssh/*)',
      'read_file(~/.gemini/*)',
    ],
    ask: [
      'command(regex:(?is)^.*?\\bgit\\b.*\\s+(push|reset|checkout|clean|restore)\\b.*)',
      'command(regex:(?is)^.*?\\b(rm|del|remove-item|rmdir|erase)\\b.*)',
      'command(regex:(?is)^.*?\\b(curl|invoke-webrequest|irm|iwr)\\b.*)',
      'command(regex:(?s)^.*?\\bpython(\\.exe)?[\'"]?\\s+-c\\s+.*(shutil\\.(rmtree|move)|os\\.(remove|unlink|system)|subprocess\\.(Popen|run|call)|rmdir).*)',
      'command(regex:(?s)^.*?\\bnode(\\.exe)?[\'"]?\\s+(-e|--eval)\\s+.*(rmSync|unlinkSync|rmdirSync|child_process|execSync|spawnSync).*)',
      'command(regex:(?is)^.*?\\b(taskkill|stop-process)\\b.*)',
      'command(regex:(?is)^.*?\\badb(\\.exe)?.*\\s+(install|uninstall).*)',
      'command(regex:(?is)^.*?\\bdocker\\b.*\\s+(rm|rmi|prune|volume\\s+rm).*)',
      'read_file(../*)',
      'write_file(../*)',
    ],
  };
  const base = {
    sessionCwd: 'D:\\Workspaces\\Demo\\agy-webui',
    platform: 'win32' as const,
    homeDir: 'C:\\Users\\alice',
  };

  // Routine workspace edits and read-only/test commands are allowed
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'edit',
        toolName: 'edit_file',
        rawInput: { Path: 'D:\\Workspaces\\Demo\\agy-webui\\server\\index.ts' },
      },
      rules
    ).action,
    'allow'
  );
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'execute',
        toolName: 'run_command',
        rawInput: { CommandLine: 'npm run typecheck; npm test' },
      },
      rules
    ).action,
    'allow'
  );

  // Sensitive reads are auto-denied (Deny > Allow)
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'read',
        toolName: 'read_file',
        rawInput: { Path: 'D:\\Workspaces\\Demo\\agy-webui\\.env.local' },
      },
      rules
    ).action,
    'deny'
  );
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'read',
        toolName: 'read_file',
        rawInput: { Path: 'C:\\Users\\alice\\.ssh\\id_ed25519' },
      },
      rules
    ).action,
    'deny'
  );

  // Out-of-workspace writes hit write_file(../*) -> ask
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'edit',
        toolName: 'write_file',
        rawInput: { Path: 'D:\\Projects\\OtherRepo\\notes.md' },
      },
      rules
    ).action,
    'ask'
  );

  // Dangerous commands hit Go-style (?is) / (?s) regex ask rules
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'git push --force origin main' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'node -e "require(\'node:child_process\').spawn(\'x\')"' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'python -c "import os\nos.remove(\'a.txt\')"' } },
      rules
    ).action,
    'ask'
  );

  // Unclassified / unknown tool always fails closed to ask
  assert.equal(
    evaluateCliPermission({ ...base, kind: 'other', toolName: 'custom_mcp_tool', rawInput: { foo: 1 } }, rules).action,
    'ask'
  );

  // Malformed ask/deny regex fails closed to ask (never auto-allows)
  const brokenRules: CliPermissionRules = {
    allow: ['command(*)'],
    deny: [],
    ask: ['command(regex:[unclosed)'],
  };
  assert.equal(
    evaluateCliPermission({ ...base, kind: 'execute', rawInput: { CommandLine: 'echo hi' } }, brokenRules).action,
    'ask'
  );

  // extractCliPermissionRules parses settings cleanly
  const extracted = extractCliPermissionRules({ permissions: { allow: ['command(*)'], deny: [], ask: ['read_file(../*)'] } });
  assert.deepEqual(extracted.allow, ['command(*)']);
  assert.deepEqual(extracted.ask, ['read_file(../*)']);
});

test('SessionManager applies settings.json permissions (allow_once / reject_once / manual ask) and syncs approvalMode', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-perm-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        approvalMode: 'auto-edit',
        permissions: {
          allow: ['write_file(*)', 'command(*)'],
          deny: ['read_file(*.env*)'],
          ask: ['command(regex:(?is)^.*?\\bgit\\b.*\\s+push\\b.*)', 'write_file(../*)'],
        },
      }),
      'utf8'
    );

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-perm-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const created = await mgr.createSession(tmpDir);
    // approvalMode: "auto-edit" automatically aligned ACP mode to "accept-edits"
    assert.deepEqual(modeChanges, ['accept-edits']);
    assert.equal(created.modes?.currentModeId, 'accept-edits');

    const stdOptions = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];

    // 1. Safe workspace edit -> auto-allowed with allow_once (never allow_always, no pending popup)
    let editReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 10,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c1', kind: 'edit', title: 'Edit app.ts', rawInput: { Path: path.join(tmpDir, 'app.ts') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        editReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(editReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 2. Denied .env read -> auto-denied with reject_once
    let denyReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 11,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c2', kind: 'read', title: 'Read .env', rawInput: { Path: path.join(tmpDir, '.env') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        denyReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(denyReply, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 3. Dangerous `git push` -> NOT auto-approved, queued in pendingPermissions for manual approval
    let askReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 12,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c3', kind: 'execute', title: 'git push origin main', rawInput: { CommandLine: 'git push origin main' } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        askReply = r;
      },
      reject: () => {},
    });
    assert.equal(askReply, null);
    const snap = await mgr.loadOrGetSession('sess-perm-1', tmpDir, false);
    assert.equal(snap.pendingPermissions.length, 1);
    assert.equal(snap.pendingPermissions[0].toolCall.title, 'git push origin main');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-01: permission-policy closes symlink, delete/move/apply_patch, ctx.title, Go regex, Cwd, and Windows glob gaps', async () => {
  const rules: CliPermissionRules = {
    allow: ['read_file(*)', 'write_file(*)', 'command(*)'],
    deny: ['read_file(*.env*)'],
    ask: ['command(rm *)', 'read_file(../*)', 'write_file(../*)'],
  };
  const winBase = {
    sessionCwd: 'D:\\Projects\\Demo\\repo',
    platform: 'win32' as const,
    homeDir: 'C:\\Users\\alice',
  };

  // 1. delete / move / apply_patch must NEVER auto-allow via write_file(*)
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'delete', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'move', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'edit', toolName: 'apply_patch', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );

  // 2. Missing rawInput command must NOT fall back to display title
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', title: 'Run shell command', rawInput: {} },
      rules
    ).action,
    'ask'
  );

  // 3. Go/RE2 unsupported constructs (\A, \z, (?i:...)) return null and fail closed to ask
  assert.equal(compileGoStyleRegex('\\Agit push'), null);
  assert.equal(compileGoStyleRegex('(?i:rm) -rf'), null);
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'echo safe' } },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\Arm\\b)'] }
    ).action,
    'ask'
  );

  // 4. Windows non-regex command glob is case-insensitive
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'RM -rf build' } },
      rules
    ).action,
    'ask'
  );

  // 5. Command with Cwd outside active workspace fails closed to ask
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'dir', Cwd: 'C:\\Windows\\System32' } },
      rules
    ).action,
    'ask'
  );

  // 6. Symlink safe.txt -> .env is resolved via realpathSync and auto-denied
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r201-'));
  try {
    const envFile = path.join(tmpDir, '.env');
    const linkFile = path.join(tmpDir, 'safe.txt');
    await fs.writeFile(envFile, 'SECRET=1\n', 'utf8');
    let symlinkCreated = false;
    try {
      await fs.symlink(envFile, linkFile);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation
    }
    if (symlinkCreated) {
      const dec = evaluateCliPermission(
        { sessionCwd: tmpDir, kind: 'read', toolName: 'read_file', rawInput: { Path: linkFile } },
        rules
      );
      assert.equal(dec.action, 'deny');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-02: createSession preserves explicit Default mode even when settings.json has approvalMode auto-edit', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r202-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ approvalMode: 'auto-edit' }), 'utf8');

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-mode-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const snap = await mgr.createSession(tmpDir, { mode: 'default' });
    assert.deepEqual(modeChanges, []);
    assert.equal(snap.modes?.currentModeId, 'default');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-03: POST /api/auth/logout revokes session cookies and disconnects active WebSockets', async () => {
  const auth = new AuthService('strong-test-token-9876543210');
  let disconnectedCount = 0;
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '', processPerSession: false } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: { getVersion: async () => '1.0', getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }) } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: { getLearnedDefaults: () => ({ configOptions: null, modes: null }) } as never,
      disconnectAllSockets: () => {
        disconnectedCount += 1;
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    // Unauthenticated /api/status returns 401
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    // Login issues session cookie
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'strong-test-token-9876543210' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0];
    assert.ok(cookiePair.startsWith('agy_webui_session='));

    // Authenticated request succeeds
    const okRes = await fetch(`${base}/api/status`, { headers: { Cookie: cookiePair } });
    assert.equal(okRes.status, 200);

    // Logout revokes epoch AND invokes disconnectAllSockets
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(disconnectedCount, 1);

    // Old cookie is immediately rejected
    const afterLogout = await fetch(`${base}/api/status`, { headers: { Cookie: cookiePair } });
    assert.equal(afterLogout.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R2-04 & R2-05: clampToolOutput truncates large object/diff payloads and reload failure restores prior state', async () => {
  const bigStr = 'x'.repeat(200_000);
  const clampedObj = clampToolOutput({ output: bigStr }) as { output: string };
  assert.ok(clampedObj.output.length < 135_000);
  assert.ok(clampedObj.output.includes('truncated'));

  const state = makeEmptyManagedState();
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'diff_1',
    name: 'edit_file',
    content: [{ type: 'diff', path: 'a.ts', oldText: bigStr, newText: bigStr }],
  });
  const block = state.messages[0].blocks[0];
  assert.equal(block.kind, 'tool');
  if (block.kind === 'tool' && block.tool.content?.[0]) {
    assert.ok((block.tool.content[0].oldText || '').length < 135_000);
    assert.ok((block.tool.content[0].newText || '').length < 135_000);
  }

  // Concurrent loading blocks recycle, and non-recycle reload failure restores previous session state
  const { EventEmitter } = await import('node:events');
  let failSecondLoad = false;
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/load') {
        if (params.sessionId === 'sess-a' && failSecondLoad) {
          throw new Error('transient load timeout');
        }
        return { sessionId: String(params.sessionId), configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo');
  failSecondLoad = true;

  // Simulate another session actively loading so recycle is skipped and fallback close+load fails
  const pendingLoadB = new Promise<never>(() => {});
  (mgr as unknown as { loadingPromises: Map<string, Promise<unknown>> }).loadingPromises.set('sess-b', pendingLoadB);
  await assert.rejects(() => mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', true), /transient load timeout/);
  assert.equal(fakeAcp.recycleCount, 0);

  // Previous state for sess-a must still be intact in memory
  const restored = await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', false);
  assert.equal(restored.sessionId, 'sess-a');
});

test('R2-09: WorkspaceService allows ..notes.md, CliBridge caches/cools down usage, and AcpClient rejects pending on recycle', async () => {
  // 1. WorkspaceService allows filenames starting with `..` inside workspace while blocking `../escape`
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r209-'));
  try {
    const dotDotFile = path.join(tmpDir, '..notes.md');
    await fs.writeFile(dotDotFile, '# hello\n', 'utf8');
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent.json'),
      applyCliPermissions: true,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);
    const preview = await ws.readFilePreview('..notes.md', tmpDir);
    assert.equal(preview.content, '# hello\n');

    // 2. CliBridge.getUsage preserves valid cache during 60s cooldown and handles negative cache on error
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    let shouldFail = false;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      if (shouldFail) {
        return { fetchedAt: new Date().toISOString(), groups: [], error: 'network error' };
      }
      return {
        fetchedAt: new Date().toISOString(),
        groups: [{ name: 'Gemini', buckets: [] }],
      };
    };
    const first = await cli.getUsage(false);
    assert.equal(first.groups.length, 1);
    assert.equal(fetchCount, 1);
    // Forced refresh within 60s cooldown returns cached value without re-fetching
    await cli.getUsage(true);
    assert.equal(fetchCount, 1);

    // Future fetchedAt (clock skew) should NOT block forced refresh
    (cli as unknown as { cachedUsage: { value: { fetchedAt: string; groups: unknown[] }; expiresAt: number } }).cachedUsage.value.fetchedAt =
      new Date(Date.now() + 120_000).toISOString();
    shouldFail = true;
    const afterFail = await cli.getUsage(true);
    assert.equal(fetchCount, 2);
    // Preserves previous valid groups while surfacing error
    assert.equal(afterFail.groups.length, 1);
    assert.equal(afterFail.error, 'network error');

    // 3. AcpClient rejects all pending RPCs cleanly on dispose()
    const client = new AcpClient({ agyBin: 'agy' });
    let rejectedReason = '';
    (client as unknown as { pending: Map<number, { resolve: () => void; reject: (e: Error) => void; method: string }> }).pending.set(1, {
      resolve: () => {},
      reject: (e: Error) => {
        rejectedReason = e.message;
      },
      method: 'session/prompt',
    });
    client.dispose();
    assert.match(rejectedReason, /shutting down/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R3-01 & R3-02: compileGoStyleRegex rejects \\Q/\\E and symlinked workspace root does not false-positive on ../*', async () => {
  // R3-01: Go/RE2 \Q...\E literal quoting fails closed to null -> ask
  assert.equal(compileGoStyleRegex('\\Qrm -rf\\E'), null);
  assert.equal(compileGoStyleRegex('foo\\Qbar'), null);
  assert.equal(compileGoStyleRegex('foo\\Ebar'), null);
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'echo safe' },
      },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\Qgit push\\E)'] }
    ).action,
    'ask'
  );

  // R3-02: Workspace accessed through a symlink/junction should allow interior files under write_file(../*),
  // while a symlink inside the workspace pointing OUTSIDE must still trigger write_file(../*) -> ask.
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r302-'));
  try {
    const realWs = path.join(tmpRoot, 'real-ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    const wsLink = path.join(tmpRoot, 'ws-link');
    await fs.mkdir(realWs, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const innerFile = path.join(realWs, 'app.ts');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(innerFile, 'export const ok = 1;\n', 'utf8');
    await fs.writeFile(outsideFile, 'outside\n', 'utf8');

    const rules: CliPermissionRules = {
      allow: ['write_file(*)', 'read_file(*)'],
      deny: [],
      ask: ['write_file(../*)', 'read_file(../*)'],
    };

    let dirLinkCreated = false;
    try {
      await fs.symlink(realWs, wsLink, process.platform === 'win32' ? 'junction' : 'dir');
      dirLinkCreated = true;
    } catch {
      // Skip symlinked workspace assertion only if host OS forbids directory links
    }
    if (dirLinkCreated) {
      const innerViaLink = path.join(wsLink, 'app.ts');
      const decInside = evaluateCliPermission(
        { sessionCwd: wsLink, kind: 'edit', toolName: 'edit_file', rawInput: { Path: innerViaLink } },
        rules
      );
      assert.equal(decInside.action, 'allow');

      // Escaping symlink inside workspace pointing to outsideDir MUST still ask
      const escapeLink = path.join(realWs, 'escape-dir');
      let escapeLinkCreated = false;
      try {
        await fs.symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
        escapeLinkCreated = true;
      } catch {
        // ignore if disallowed
      }
      if (escapeLinkCreated) {
        const decEscape = evaluateCliPermission(
          {
            sessionCwd: wsLink,
            kind: 'edit',
            toolName: 'edit_file',
            rawInput: { Path: path.join(wsLink, 'escape-dir', 'secret.txt') },
          },
          rules
        );
        assert.equal(decEscape.action, 'ask');
      }
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('R3-05: AcpClient handleStdoutLine correlates responses, dispatches notifications & serverRequests, and rejects unhandled methods', async () => {
  const client = new AcpClient({ agyBin: 'agy' });
  const written: Array<Record<string, unknown>> = [];
  // Inject a mock writable stdin to observe JSON-RPC replies without spawning a real process
  (client as unknown as { proc: { stdin: { writable: boolean; write: (s: string) => void } } }).proc = {
    stdin: {
      writable: true,
      write: (s: string) => {
        written.push(JSON.parse(s.trim()) as Record<string, unknown>);
      },
    },
  };
  const feed = (line: string) =>
    (client as unknown as { handleStdoutLine: (l: string) => void }).handleStdoutLine(line);

  // 1. Malformed / blank lines are ignored safely
  feed('');
  feed('not valid json {');

  // 2. Pending RPC resolves on matching result and rejects on matching error
  const pendingMap = (
    client as unknown as {
      pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>;
    }
  ).pending;

  const p1 = new Promise<unknown>((resolve, reject) => pendingMap.set(7, { resolve, reject, method: 'session/new' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { sessionId: 's-ok' } }));
  assert.deepEqual(await p1, { sessionId: 's-ok' });

  const p2 = new Promise<unknown>((resolve, reject) => pendingMap.set(8, { resolve, reject, method: 'session/load' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 8, error: { code: -32000, message: 'boom' } }));
  await assert.rejects(() => p2, /ACP session\/load error \(-32000\): boom/);

  // 3. Notifications emit `notification` event
  const notifs: Array<{ method: string; params: Record<string, unknown> }> = [];
  client.on('notification', (n) => notifs.push(n));
  feed(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-ok' } }));
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].method, 'session/update');

  // 4. Unhandled serverRequest returns JSON-RPC -32601 automatically
  feed(JSON.stringify({ jsonrpc: '2.0', id: 'req-unhandled', method: 'unknown/method', params: {} }));
  assert.equal(written.length, 1);
  assert.equal(written[0].id, 'req-unhandled');
  assert.equal((written[0].error as { code: number }).code, -32601);

  // 5. Handled serverRequest sends result exactly once even if respond() is called twice
  client.on('serverRequest', (evt: { respond: (r: unknown) => void }) => {
    evt.respond({ ok: true });
    evt.respond({ ok: false });
  });
  feed(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/request_permission', params: { sessionId: 's-ok' } }));
  assert.equal(written.length, 2);
  assert.deepEqual(written[1], { jsonrpc: '2.0', id: 42, result: { ok: true } });
});

test('Model & thought_level preferences persist across settings.json, session switches, reloads, rehydrate, and restarts', async () => {
  const { EventEmitter } = await import('node:events');

  const modelChoices = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ];

  // 1. extractSettingsModelPrefs handles display names, suffixed slugs, fixed-effort models, and standalone effort keys
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon (XHigh)' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'claude-opus-5-5-xhigh' }, modelChoices), {
    model: 'claude-opus-5-5',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'gpt-oss-120b-medium' }, modelChoices), {
    model: 'gpt-oss-120b-medium',
    thoughtLevel: undefined,
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon', effort: 'extra' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });

  // 2. End-to-end SessionManager preservation across switches, reload, disconnect/rehydrate, and server restart
  const makeDefaultOptions = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelVal,
      options: modelChoices,
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: thoughtVal,
      options:
        modelVal === 'gpt-oss-120b-medium'
          ? [{ value: 'medium', name: 'Medium' }]
          : [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
    },
  ];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-prefs-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const perSessionState = new Map<string, { model: string; thought: string }>();
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Simulate real `agy acp` behavior: session/load ALWAYS resets to gemini-4-neon + high!
          perSessionState.set(sid, { model: 'gemini-4-neon', thought: 'high' });
          return { sessionId: sid, configOptions: makeDefaultOptions('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const sid = String(params.sessionId);
          const configId = String(params.configId);
          const value = String(params.value);
          setConfigCalls.push({ sessionId: sid, configId, value });
          const cur = perSessionState.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
          if (configId === 'model') {
            cur.model = value;
            if (value === 'gpt-oss-120b-medium') cur.thought = 'medium';
          } else if (configId === 'thought_level') {
            cur.thought = value;
          }
          perSessionState.set(sid, cur);
          return { configOptions: makeDefaultOptions(cur.model, cur.thought) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    // 2a. First load with no client prefs picks up settings.json `XHigh` instead of ACP's `high`
    const s1 = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2b. User explicitly switches sess-1 -> claude-opus-5-5 + medium; learned defaults for NEW drafts MUST stay settings.json (Neon + XHigh)
    await mgr.setConfigOption('sess-1', 'model', 'claude-opus-5-5');
    await mgr.setConfigOption('sess-1', 'thought_level', 'medium');
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'model')?.currentValue,
      'gemini-4-neon'
    );
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'thought_level')?.currentValue,
      'xhigh'
    );

    // 2c. Opening an unconfigured sess-2 uses settings.json (Neon + XHigh) and is NOT overwritten by sess-1
    const s2 = await mgr.loadOrGetSession('sess-2', tmpDir);
    assert.equal(s2.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
    assert.equal(s2.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2c-2. Sending a prompt on unconfigured sess-2 locks in its active Neon + XHigh,
    //       so even if settings.json later changes, sess-2 retains Neon + XHigh on reload!
    await mgr.sendPrompt('sess-2', 'lock in defaults');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (Low)' }), 'utf8');
    const s2AfterSettingsChange = await mgr.loadOrGetSession('sess-2', tmpDir, true);
    assert.equal(s2AfterSettingsChange.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');
    // Restore settings.json back to XHigh for remaining assertions
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    // 2d. Switching back to sess-1 still keeps sess-1's OWN claude-opus-5-5 + medium
    const s1Again = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1Again.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Again.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2e. Manual sync (`reload=true`) on sess-1 preserves sess-1's model & thought_level even after ACP resets to high
    const s1Reloaded = await mgr.loadOrGetSession('sess-1', tmpDir, true);
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2f. ACP crash + transparent rehydrate on sendPrompt re-applies sess-1's OWN model & thought_level
    fakeAcp.emit('status', { connected: false, version: '1.5.19', error: 'crashed' });
    setConfigCalls.length = 0;
    await mgr.sendPrompt('sess-1', 'continue');
    assert.deepEqual(
      setConfigCalls.map((c) => `${c.configId}=${c.value}`),
      ['model=claude-opus-5-5', 'thought_level=medium']
    );

    // 2g. Simulated server restart (fresh SessionManager) restores per-session browser localStorage prefs
    //     and gracefully skips unsupported thought_level when model only supports `medium`
    const freshMgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });
    const afterRestart = await freshMgr.loadOrGetSession('sess-3', tmpDir, false, {
      model: 'gpt-oss-120b-medium',
      thoughtLevel: 'xhigh',
    });
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'model')?.currentValue, 'gpt-oss-120b-medium');
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Quota refresh on turn completion respects cache TTL (no redundant fetch while fresh)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-quota-turn-'));
  try {
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-q1', configOptions: [] };
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const refreshedResults: Array<unknown> = [];
    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      onTurnFinished: () => {
        void cli.refreshUsageIfStale().then((u) => {
          if (u) refreshedResults.push(u);
        });
      },
    });

    await mgr.createSession(tmpDir);

    // 1. First completed turn sees empty cache -> fetches once
    await mgr.sendPrompt('sess-q1', 'turn 1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 2. Second completed turn within 5 min TTL -> cache is fresh, zero fetches
    await mgr.sendPrompt('sess-q1', 'turn 2');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 3. After cache TTL + backoff window expire -> next completed turn fetches again
    const cliInternals = cli as unknown as { cachedUsage: { expiresAt: number }; lastUsageAttemptAt: number };
    cliInternals.cachedUsage.expiresAt = Date.now() - 1;
    cliInternals.lastUsageAttemptAt = Date.now() - 301_000;
    await mgr.sendPrompt('sess-q1', 'turn 3');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 2);
    assert.equal(refreshedResults.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G-01 & G-03: dangling symlinks, Unicode \\p/\\P regex, workdir Cwd, non-command regex:, and single-star allow', async () => {
  // G-03a: Go/RE2 Unicode property escapes (\p{L}, \P{N}, \pL) fail closed to null -> ask
  assert.equal(compileGoStyleRegex('\\p{L}+'), null);
  assert.equal(compileGoStyleRegex('\\P{N}+'), null);
  assert.equal(compileGoStyleRegex('\\pL+'), null);
  assert.equal(
    evaluateCliPermission(
      { sessionCwd: 'D:\\Projects\\Demo\\repo', platform: 'win32', kind: 'execute', rawInput: { CommandLine: 'echo hi' } },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\p{L}+)'] }
    ).action,
    'ask'
  );

  // G-03b: workingDirectory / workdir escaping workspace -> ask
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'dir', workdir: 'C:\\Windows' },
      },
      { allow: ['command(*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'dir', workingDirectory: 'D:\\OtherDir' },
      },
      { allow: ['command(*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );

  // G-03c: Non-command regex: rule in deny/ask fails closed to ask
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'read',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.txt' },
      },
      { allow: ['read_file(*)'], deny: ['read_file(regex:.*secret.*)'], ask: [] }
    ).action,
    'ask'
  );

  // G-03d: allow rule single `*` does not cross directory separators (`**` still recurses)
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'edit',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\src\\a.ts' },
      },
      { allow: ['write_file(src/*)'], deny: [], ask: [] }
    ).action,
    'allow'
  );
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'edit',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\src\\nested\\a.ts' },
      },
      { allow: ['write_file(src/*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );

  // G-01: Dangling symlink inside workspace pointing to non-existent outside path or non-existent .env
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g01-'));
  try {
    const wsDir = path.join(tmpRoot, 'ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const rules: CliPermissionRules = {
      allow: ['write_file(*)', 'read_file(*)'],
      deny: ['write_file(*.env*)', 'read_file(*.env*)'],
      ask: ['write_file(../*)', 'read_file(../*)'],
    };

    const danglingOutLink = path.join(wsDir, 'safe-out.txt');
    const danglingEnvLink = path.join(wsDir, 'safe-env.txt');
    let symlinksOk = false;
    try {
      await fs.symlink(path.join(outsideDir, 'not-created-yet.sh'), danglingOutLink);
      await fs.symlink(path.join(wsDir, '.env'), danglingEnvLink);
      symlinksOk = true;
    } catch {
      // Skip only when host OS forbids unprivileged file symlink creation
    }
    if (symlinksOk) {
      assert.equal(
        evaluateCliPermission(
          { sessionCwd: wsDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: danglingOutLink } },
          rules
        ).action,
        'ask'
      );
      assert.equal(
        evaluateCliPermission(
          { sessionCwd: wsDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: danglingEnvLink } },
          rules
        ).action,
        'deny'
      );
    }

    // Dangling directory junction/symlink pointing to non-existent external directory
    const danglingDirLink = path.join(wsDir, 'link-dir');
    let dirLinkOk = false;
    try {
      await fs.symlink(
        path.join(outsideDir, 'future-dir'),
        danglingDirLink,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      dirLinkOk = true;
    } catch {
      // ignore if disallowed
    }
    if (dirLinkOk) {
      assert.equal(
        evaluateCliPermission(
          {
            sessionCwd: wsDir,
            kind: 'edit',
            toolName: 'write_file',
            rawInput: { Path: path.join(danglingDirLink, 'evil.ts') },
          },
          rules
        ).action,
        'ask'
      );
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('G-02 & G-05: performLoadOrReload restores state on recycle failure; model switch preserves thought_level & cache-hit broadcasts', async () => {
  const { EventEmitter } = await import('node:events');
  let failRecycle = false;
  let failReloadAfterRecycle = false;
  const perSession = new Map<string, { model: string; thought: string }>();

  const makeOpts = (m = 'gemini-4-neon', t = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: m,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: t,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
  ];

  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {
      if (failRecycle) throw new Error('recycle spawn timeout');
    },
    async request(method: string, params: Record<string, unknown>) {
      const sid = String(params.sessionId || '');
      if (method === 'session/load') {
        if (failReloadAfterRecycle) throw new Error('post-recycle load timeout');
        perSession.set(sid, { model: 'gemini-4-neon', thought: 'high' });
        return { sessionId: sid, configOptions: makeOpts('gemini-4-neon', 'high') };
      }
      if (method === 'session/set_config_option') {
        const cur = perSession.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
        if (params.configId === 'model') {
          // Simulate ACP resetting thought_level back to high when switching models
          cur.model = String(params.value);
          cur.thought = 'high';
        } else if (params.configId === 'thought_level') {
          cur.thought = String(params.value);
        }
        perSession.set(sid, cur);
        return { configOptions: makeOpts(cur.model, cur.thought) };
      }
      return {};
    },
  });

  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo');

  // Attach mock subscriber to verify preservation & broadcasts
  const sentFrames: string[] = [];
  const mockWs = {
    OPEN: 1,
    readyState: 1,
    send: (s: string) => sentFrames.push(s),
    on: () => {},
  };
  await mgr.subscribe(mockWs as never, 'sess-g02', true);

  // G-02a: recycle() throws -> previousState & subscriber must survive
  failRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /recycle spawn timeout/);
  failRecycle = false;
  const afterRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterRecycleFail.sessionId, 'sess-g02');

  // G-02b: recycle() succeeds, then session/load throws -> previousState must STILL be restored
  failReloadAfterRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /post-recycle load timeout/);
  failReloadAfterRecycle = false;
  const afterPostRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterPostRecycleFail.sessionId, 'sess-g02');

  // G-05a: Set thought_level = xhigh on sess-g02, then switch model -> ACP resets to high, SessionManager replays xhigh!
  await mgr.setConfigOption('sess-g02', 'thought_level', 'xhigh');
  await mgr.setConfigOption('sess-g02', 'model', 'gemini-4-carbon');
  const snapAfterSwitch = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-carbon');
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

  // G-05b: Per-session isolation — sess-other is NOT modified by sess-g02's changes;
  //        only explicit per-session preferredConfig for sess-other aligns and broadcasts to its subscribers.
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo');
  const otherFrames: string[] = [];
  const otherWs = { OPEN: 1, readyState: 1, send: (s: string) => otherFrames.push(s), on: () => {} };
  await mgr.subscribe(otherWs as never, 'sess-other', true);
  await mgr.setConfigOption('sess-g02', 'thought_level', 'low');
  const otherUntouched = await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false);
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'high');
  assert.equal(otherFrames.length, 0);

  // Explicit per-session preferredConfig for sess-other updates sess-other & broadcasts metadata_update
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false, { thoughtLevel: 'low' });
  assert.ok(otherFrames.some((f) => f.includes('"metadata_update"') && f.includes('"low"')));
});

test('G-04 & G-09: refreshUsageIfStale backs off full TTL on error without /credits; getGitDiff blocks sensitive files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g04-'));
  try {
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };

    // G-04a: refreshUsageIfStale passes includeCredits=false and honors full 300s backoff even after error
    const cli = new CliBridge(cfg);
    const calls: Array<{ includeCredits: boolean }> = [];
    (cli as unknown as { fetchUsageAndCredits: (inc?: boolean) => Promise<unknown> }).fetchUsageAndCredits = async (
      inc = true
    ) => {
      calls.push({ includeCredits: inc });
      return { fetchedAt: new Date().toISOString(), groups: [], error: 'upstream 429' };
    };

    const first = await cli.refreshUsageIfStale();
    assert.equal(first?.error, 'upstream 429');
    assert.deepEqual(calls, [{ includeCredits: false }]);

    // Even after the 15s negative cache expires, passive refreshUsageIfStale must STILL back off for full 300s!
    (cli as unknown as { cachedUsage: { expiresAt: number } }).cachedUsage.expiresAt = Date.now() - 1;
    const second = await cli.refreshUsageIfStale();
    assert.equal(second, null);
    assert.equal(calls.length, 1);

    // G-04b: runInfoCommand('usage') enforces cache & 60s cooldown
    let execCount = 0;
    (cli as unknown as { executeInfoCommand: (c: string) => Promise<unknown> }).executeInfoCommand = async (c) => {
      execCount += 1;
      return { command: c, status: 'SUCCESS', response: 'ok' };
    };
    await cli.runInfoCommand('usage', false);
    await cli.runInfoCommand('usage', true); // blocked by 60s cooldown
    assert.equal(execCount, 1);

    // G-09: WorkspaceService.getGitDiff blocks sensitive file paths (.env) with 403
    const ws = new WorkspaceService(cfg);
    await fs.writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');
    await assert.rejects(() => ws.getGitDiff(tmpDir, '.env'), /禁止查看敏感文件差异/);

    // G-10: parseClientWsMessage parses optional preferredConfig on subscribe
    const subParsed = parseClientWsMessage(
      JSON.stringify({
        type: 'subscribe',
        sessionId: 'sess-1',
        preferredConfig: { model: 'gemini-4-neon', thoughtLevel: 'xhigh' },
      })
    );
    assert.equal(subParsed.ok, true);
    if (subParsed.ok && subParsed.msg.type === 'subscribe') {
      assert.deepEqual(subParsed.msg.preferredConfig, { model: 'gemini-4-neon', thoughtLevel: 'xhigh' });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G2-01, G2-02, G2-03, G2-04: WS upgrade auth/origin & server rollback, baseline catalog isolation, deep missing path fail-closed, clock-rollback backoff', async () => {
  const { EventEmitter } = await import('node:events');

  // 1. G2-02: Switching a session to fixed-effort gpt-oss-120b-medium MUST NOT shrink getLearnedDefaults() thought_level options
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g2-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const fullChoices = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];
    const makeOpts = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelVal, options: fullChoices },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: thoughtVal,
        options:
          modelVal === 'gpt-oss-120b-medium'
            ? [{ value: 'medium', name: 'Medium' }]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ],
      },
    ];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: makeOpts('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const val = String(params.value);
          if (params.configId === 'model' && val === 'gpt-oss-120b-medium') {
            return { configOptions: makeOpts('gpt-oss-120b-medium', 'medium') };
          }
          return { configOptions: makeOpts('gemini-4-neon', val) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    await mgr.loadOrGetSession('sess-fixed', tmpDir);
    await mgr.setConfigOption('sess-fixed', 'model', 'gpt-oss-120b-medium');

    // Learned defaults for NEW drafts must still expose Gemini 4 Neon + all 4 thought levels (with XHigh selected)
    const defaults = mgr.getLearnedDefaults();
    const defModel = defaults.configOptions?.find((o) => o.id === 'model');
    const defThought = defaults.configOptions?.find((o) => o.id === 'thought_level');
    assert.equal(defModel?.currentValue, 'gemini-4-neon');
    assert.equal(defThought?.currentValue, 'xhigh');
    assert.equal(defThought?.options.length, 4);

    // 2. G2-03: 35-level deep non-existent path exceeds climb depth and fails closed to ask
    const deepSegments = Array.from({ length: 35 }, (_, i) => `d${i}`);
    const deepPath = path.join(tmpDir, ...deepSegments, 'file.ts');
    assert.equal(
      evaluateCliPermission(
        { sessionCwd: tmpDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: deepPath } },
        { allow: ['write_file(*)'], deny: [], ask: [] }
      ).action,
      'ask'
    );

    // 3. G2-04: Clock rollback (lastUsageAttemptAt in future) must not wedge refreshUsageIfStale
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let clockFetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      clockFetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };
    (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = Date.now() + 120_000;
    const afterClockRollback = await cli.refreshUsageIfStale();
    assert.ok(afterClockRollback);
    assert.equal(clockFetchCount, 1);

    // 4. G2-01 & G2-06: Real HTTP + WebSocket Upgrade integration test (Origin 403, Auth 401, Auth OK + set_config rollback)
    const auth = new AuthService('strong-ws-test-token-99999');
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      if (!validateWsOrigin(req.headers.origin, req.headers.host, [])) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!auth.isAuthenticatedRequest(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const parsed = parseClientWsMessage(raw.toString('utf8'));
          if (!parsed.ok) return;
          if (parsed.msg.type === 'set_config') {
            ws.send(JSON.stringify({ type: 'error', sessionId: parsed.msg.sessionId, message: 'rejected' }));
            const snap = mgr.getCachedSnapshot(parsed.msg.sessionId);
            if (snap) ws.send(JSON.stringify({ type: 'session_snapshot', snapshot: snap }));
          }
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

      // Cross-origin rejected with 403
      const badOriginCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(badOriginCode, 403);

      // Unauthenticated rejected with 401
      const unauthCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl);
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(unauthCode, 401);

      // Authenticated same-origin succeeds; failed set_config receives error + authoritative session_snapshot rollback
      const cookieVal = auth.createSessionCookieValue();
      const received: Array<{ type: string; sessionId?: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: {
            Origin: `http://127.0.0.1:${addr.port}`,
            Cookie: `agy_webui_session=${cookieVal}`,
          },
        });
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'set_config', sessionId: 'sess-fixed', configId: 'model', value: 'bad' }));
        });
        ws.on('message', (data) => {
          received.push(JSON.parse(data.toString('utf8')) as { type: string; sessionId?: string });
          if (received.length === 2) {
            ws.close();
            resolve();
          }
        });
      });
      assert.deepEqual(
        received.map((m) => m.type),
        ['error', 'session_snapshot']
      );
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R7-02: TRUST_PROXY modes, rightmost XFF, isHttpsRequest loopback guard, IPv6 /64 bucketing, and rate-limit isolation', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.31.10'), false);
  assert.equal(isLoopbackAddress('203.0.113.5'), false);

  assert.deepEqual(parseTrustProxyMode(undefined), { mode: 'loopback' });
  assert.deepEqual(parseTrustProxyMode('off'), { mode: 'off' });
  assert.deepEqual(parseTrustProxyMode('cloudflare'), { mode: 'cloudflare' });
  assert.equal(parseTrustProxyMode('typo-mode').mode, 'loopback');
  assert.equal(parseTrustProxyMode('typo-mode').invalidRaw, 'typo-mode');

  const makeReq = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

  // Default `loopback` mode ignores spoofable CF-Connecting-IP/CF-IPCountry and picks RIGHTMOST X-Forwarded-For
  assert.equal(
    getClientIp(
      makeReq('::ffff:127.0.0.1', {
        'cf-connecting-ip': '198.51.100.99',
        'x-forwarded-for': '198.51.100.7, 203.0.113.42',
      })
    ),
    '203.0.113.42'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', {
        'cf-connecting-ip': '198.51.100.99',
        'cf-ipcountry': 'US',
        'x-forwarded-for': '203.0.113.42',
      })
    ),
    'ip=203.0.113.42'
  );

  // `off` mode ignores all proxy headers even on loopback
  assert.equal(
    getClientIp(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '203.0.113.42' }),
      'off'
    ),
    '127.0.0.1'
  );

  // `cloudflare` mode on loopback trusts single-value CF-Connecting-IP & CF-IPCountry
  assert.equal(
    getClientIp(
      makeReq('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '198.51.100.1' }),
      'cloudflare'
    ),
    '203.0.113.42'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1', 'cf-ipcountry': 'cn' }),
      'cloudflare'
    ),
    'ip=2001:db8::1 country=CN'
  );

  // `cloudflare` fallback to rightmost X-Forwarded-For when CF-Connecting-IP is absent or invalid
  assert.equal(
    getClientIp(
      makeReq('::1', { 'cf-connecting-ip': 'not-an-ip\r\nforged', 'x-forwarded-for': '198.51.100.7, 203.0.113.8' }),
      'cloudflare'
    ),
    '203.0.113.8'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'cf-ipcountry': 'CN\nINJECT' }),
      'cloudflare'
    ),
    'ip=203.0.113.42'
  );

  // Direct LAN/non-loopback peer CANNOT spoof CF-Connecting-IP, XFF, CF-IPCountry, or X-Forwarded-Proto
  assert.equal(
    getClientIp(makeReq('::ffff:192.168.31.88', { 'cf-connecting-ip': '1.1.1.1', 'cf-ipcountry': 'US' }), 'cloudflare'),
    '192.168.31.88'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('::ffff:192.168.31.88', { 'cf-connecting-ip': '1.1.1.1', 'cf-ipcountry': 'US' }),
      'cloudflare'
    ),
    'ip=192.168.31.88'
  );
  assert.equal(isHttpsRequest(makeReq('192.168.31.88', { 'x-forwarded-proto': 'https' }), 'cloudflare'), false);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'https' }), 'off'), false);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'http, https' }), 'loopback'), true);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'https, http' }), 'loopback'), false);

  // IPv6 /64 prefix bucketing prevents interface-ID rotation bypass
  assert.equal(toRateLimitKey('2001:db8:abcd:1234::1'), '2001:0db8:abcd:1234::/64');
  assert.equal(toRateLimitKey('2001:0db8:abcd:1234:ffff:eeee:dddd:cccc'), '2001:0db8:abcd:1234::/64');
  assert.notEqual(toRateLimitKey('2001:db8:abcd:1234::1'), toRateLimitKey('2001:db8:abcd:5678::1'));
  assert.equal(toRateLimitKey('::ffff:203.0.113.10'), '203.0.113.10');

  // Integration: attacker IP hitting 429 via Cloudflare loopback proxy does NOT lock out another IP,
  // and rotating IPv6 within the same /64 shares the exact same lockout bucket.
  const auth = new AuthService('strong-cf-test-token-987654', 'cloudflare');
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, trustProxy: 'cloudflare' } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: false, version: 'unknown', serverName: 'test' }) } as unknown as AcpClient,
      cli: {} as unknown as CliBridge,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: {} as unknown as SessionManager,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `2001:db8:abcd:1234::${i + 1}` },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(res.status, 401);
    }

    // 16th request from a brand-new host address in the SAME /64 is rate-limited
    const blockedV6 = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '2001:db8:abcd:1234::9999' },
      body: JSON.stringify({ token: 'strong-cf-test-token-987654' }),
    });
    assert.equal(blockedV6.status, 429);

    // Legitimate owner from another IPv4 still succeeds cleanly
    const ownerRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10', 'CF-IPCountry': 'CN' },
      body: JSON.stringify({ token: 'strong-cf-test-token-987654' }),
    });
    assert.equal(ownerRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R7-01 & R7-02: Bearer auth shares rate-limit/logging across /api/auth/me, /api/*, /ws, and enforces global failure cap', async () => {
  const auth = new AuthService('strong-bearer-token-abc12345', 'loopback');
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, trustProxy: 'loopback' } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: false, version: 'unknown', serverName: 'test' }) } as unknown as AcpClient,
      cli: {
        getVersion: async () => '1.5.20',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as unknown as CliBridge,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
    })
  );

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const res = auth.authenticateRequest(req);
    if (res.rateLimited) {
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${res.retryAfterSec ?? 60}\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (!res.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.close());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  const origWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    // 10 failed Bearer probes on /api/auth/me + 5 on /api/status = 15 attempts for attacker IP 198.51.100.55
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${base}/api/auth/me`, {
        headers: { Authorization: `Bearer guess-${i}`, 'X-Forwarded-For': '198.51.100.55' },
      });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { authenticated: false });
    }
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/status`, {
        headers: { Authorization: `Bearer guess-status-${i}`, 'X-Forwarded-For': '198.51.100.55' },
      });
      assert.equal(r.status, 401);
    }

    // 16th attempt from same IP is 429 across /api/auth/me, /api/status, /api/auth/login, AND /ws Upgrade
    const meBlocked = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(meBlocked.status, 429);
    assert.ok(Number(meBlocked.headers.get('retry-after')) >= 1);

    const statusBlocked = await fetch(`${base}/api/status`, {
      headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(statusBlocked.status, 429);

    const loginBlocked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.55' },
      body: JSON.stringify({ token: 'strong-bearer-token-abc12345' }),
    });
    assert.equal(loginBlocked.status, 429);

    const wsBlockedCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
    });
    assert.equal(wsBlockedCode, 429);

    // Audit logs recorded failed bearer attempts and rate-limits
    assert.ok(warnings.some((w) => w.includes('bearer failed') && w.includes('198.51.100.55')));
    assert.ok(warnings.some((w) => w.includes('bearer rate-limited') && w.includes('198.51.100.55')));

    // Valid cookie session from the SAME IP is never disrupted by Bearer rate limits
    const validCookie = auth.createSessionCookieValue();
    const cookieOk = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: `agy_webui_session=${validCookie}`, 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(cookieOk.status, 200);
    assert.deepEqual(await cookieOk.json(), { authenticated: true });

    // Global failure cap: configurable threshold & window (e.g. 20 failures per 30s) blocks next brand-new IP
    const globalAuth = new AuthService('strong-global-cap-token-12345', 'loopback', {
      globalMaxFailures: 20,
      globalWindowMs: 30_000,
    });
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 20; i++) {
      assert.equal(globalAuth.checkLoginRateLimit(`198.51.100.${i + 1}`, t0).allowed, true);
      globalAuth.recordGlobalAuthFailure(t0);
    }
    const globalBlocked = globalAuth.checkLoginRateLimit('203.0.113.200', t0 + 1000);
    assert.equal(globalBlocked.allowed, false);
    assert.ok((globalBlocked.retryAfterSec ?? 0) > 0 && (globalBlocked.retryAfterSec ?? 0) <= 30);
    // Recovers after the configured 30s global window expires
    assert.equal(globalAuth.checkLoginRateLimit('203.0.113.200', t0 + 31_000).allowed, true);
  } finally {
    console.warn = origWarn;
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('EXTRA_LOG_DIRS allows read-only .log/.txt preview without exposing the directory as a workspace', async () => {
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ws-main-'));
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-extra-logs-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-outside-'));
  try {
    const outLog = path.join(logDir, 'server.out.log');
    const txtFile = path.join(logDir, 'notes.txt');
    const ps1File = path.join(logDir, 'setup.ps1');
    const outsideLog = path.join(outsideDir, 'other.log');
    await fs.writeFile(outLog, '[ws] connected ip=203.0.113.10 country=CN\n', 'utf8');
    await fs.writeFile(txtFile, 'diagnostic text\n', 'utf8');
    await fs.writeFile(ps1File, 'Write-Host secret\n', 'utf8');
    await fs.writeFile(outsideLog, 'outside\n', 'utf8');

    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-1234567890',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(wsDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(wsDir, 'nonexistent-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [wsDir],
      extraLogDirs: [logDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: wsDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);

    // Not listed or accepted as a trusted workspace
    assert.equal(ws.listTrusted().length, 1);
    assert.equal(ws.isTrusted(logDir), false);
    assert.throws(() => ws.assertTrusted(logDir), /trustedWorkspaces/);

    // .log and .txt inside extraLogDirs are readable
    const logPreview = await ws.readFilePreview(outLog);
    assert.equal(logPreview.content, '[ws] connected ip=203.0.113.10 country=CN\n');
    assert.equal(logPreview.displayPath, 'server.out.log');
    assert.equal(logPreview.workspaceName, `Log (${path.basename(logDir)})`);

    const txtPreview = await ws.readFilePreview(txtFile);
    assert.equal(txtPreview.content, 'diagnostic text\n');

    // Non-log files in the same directory (.ps1) and logs outside the directory are rejected
    await assert.rejects(() => ws.readFilePreview(ps1File), /拒绝远程读取/);
    await assert.rejects(() => ws.readFilePreview(outsideLog), /拒绝远程读取/);
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true });
    await fs.rm(logDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test('createJsonGzipMiddleware compresses large JSON responses when gzip is accepted and skips small/identity responses', async () => {
  assert.equal(acceptsGzip('gzip, deflate, br'), true);
  assert.equal(acceptsGzip('br, x-gzip;q=0.5'), true);
  assert.equal(acceptsGzip('gzip;q=0, br'), false);
  assert.equal(acceptsGzip('identity'), false);
  assert.equal(acceptsGzip(undefined), false);

  const app = express();
  app.use('/api', createJsonGzipMiddleware(1024));
  app.get('/api/small', (_req, res) => {
    res.json({ ok: true });
  });
  const bigPayload = {
    sessionId: 'sess-big',
    messages: Array.from({ length: 60 }, (_, idx) => ({
      id: `m_${idx}`,
      text: `Repeated tool output and markdown line ${idx} `.repeat(10),
    })),
  };
  app.get('/api/big', (_req, res) => {
    res.json(bigPayload);
  });
  app.get('/api/double-json', (_req, res) => {
    res.json(bigPayload);
    // Second synchronous res.json call while gzip is in-flight must be ignored safely (R7-03)
    res.json({ overwritten: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };

  const rawHttpGet = (reqPath: string, acceptEncoding: string, method = 'GET') =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: reqPath,
          method,
          headers: { 'Accept-Encoding': acceptEncoding },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            })
          );
        }
      );
      req.on('error', reject);
      req.end();
    });

  try {
    // Small JSON stays uncompressed and still advertises Vary: Accept-Encoding
    const smallRes = await rawHttpGet('/api/small', 'gzip');
    assert.equal(smallRes.status, 200);
    assert.equal(smallRes.headers['content-encoding'], undefined);
    assert.match(String(smallRes.headers.vary || ''), /Accept-Encoding/i);
    assert.deepEqual(JSON.parse(smallRes.body.toString('utf8')), { ok: true });

    // Large JSON with gzip accepted is compressed and significantly smaller
    const bigGzip = await rawHttpGet('/api/big', 'gzip, br');
    assert.equal(bigGzip.status, 200);
    assert.equal(bigGzip.headers['content-encoding'], 'gzip');
    assert.match(String(bigGzip.headers.vary || ''), /Accept-Encoding/i);
    const inflated = zlib.gunzipSync(bigGzip.body).toString('utf8');
    assert.ok(bigGzip.body.length < Buffer.byteLength(inflated, 'utf8') * 0.25);
    assert.deepEqual(JSON.parse(inflated), bigPayload);

    // Large JSON with identity only stays uncompressed AND includes Vary: Accept-Encoding (R7-03)
    const bigPlain = await rawHttpGet('/api/big', 'identity');
    assert.equal(bigPlain.status, 200);
    assert.equal(bigPlain.headers['content-encoding'], undefined);
    assert.match(String(bigPlain.headers.vary || ''), /Accept-Encoding/i);
    assert.deepEqual(JSON.parse(bigPlain.body.toString('utf8')), bigPayload);

    // HEAD request also advertises Vary: Accept-Encoding
    const headRes = await rawHttpGet('/api/big', 'gzip', 'HEAD');
    assert.equal(headRes.status, 200);
    assert.match(String(headRes.headers.vary || ''), /Accept-Encoding/i);

    // Re-entrant res.json(big) does not crash with ERR_HTTP_HEADERS_SENT
    const doubleRes = await rawHttpGet('/api/double-json', 'gzip');
    assert.equal(doubleRes.status, 200);
    assert.equal(doubleRes.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(doubleRes.body).toString('utf8')), bigPayload);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R7-04: CliBridge.getConversationSizes applies failure negative-cache, stale-while-revalidate, and bounded wait budget', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // 1. Failure negative-cache prevents repeated subprocess retries for 60s
  let calls = 0;
  let mode: 'fail' | 'slow' | 'fast' = 'fail';
  let slowResolve: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = async () => {
    calls += 1;
    if (mode === 'fail') throw new Error('simulated cli failure');
    if (mode === 'slow') {
      return new Promise<string>((resolve) => {
        slowResolve = resolve;
      });
    }
    return '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-29 18:10  Demo\n';
  };

  const rFail1 = await cli.getConversationSizes(false);
  assert.equal(rFail1.size, 0);
  assert.equal(calls, 1);

  // Second call hits 60s negative cache -> zero additional subprocess spawns
  const rFail2 = await cli.getConversationSizes(false);
  assert.equal(rFail2.size, 0);
  assert.equal(calls, 1);

  // 2. Bounded maxWaitMs (including 0ms non-blocking mode) returns fallback fast while letting background warm finish
  mode = 'slow';
  const tZeroStart = Date.now();
  const rZero = await cli.getConversationSizes(true, 0);
  assert.equal(rZero.size, 0);
  assert.ok(Date.now() - tZeroStart < 50);
  assert.equal(calls, 2);

  const tStart = Date.now();
  const rSlow = await cli.getConversationSizes(true, 40);
  assert.equal(rSlow.size, 0);
  assert.ok(Date.now() - tStart < 300);
  assert.equal(calls, 2); // Reuses in-flight refresh started by the 0ms call

  // Complete slow background fetch -> cache is now warm
  assert.ok(slowResolve);
  (slowResolve as (v: string) => void)('0650ea73-80b0-4a8b-9d93-dad40baa8ded  12.5 MB  2026-11-29 18:10  Demo\n');
  await new Promise((r) => setTimeout(r, 20));
  const rWarm = await cli.getConversationSizes(false);
  assert.equal(rWarm.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  assert.equal(calls, 2);

  // 3. Stale-while-revalidate serves stale snapshot immediately and updates cache in background
  mode = 'fast';
  (cli as unknown as { cachedConversationSizes: { value: Map<string, string>; expiresAt: number } }).cachedConversationSizes.expiresAt =
    Date.now() - 1;
  const rStale = await cli.getConversationSizes(false);
  assert.equal(rStale.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  await new Promise((r) => setTimeout(r, 20));
  const rRefreshed = await cli.getConversationSizes(false);
  assert.equal(rRefreshed.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(calls, 3);
});

test('Session adaptive pagination, cursor slicing, and lazy ToolCall detail endpoint', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-page-'));
  try {
    // 1. Adaptive window selects 2 messages when the latest turn already fills >= 1.5 screens,
    //    and expands up to 10 messages when recent turns are short
    const longHistory = Array.from({ length: 12 }, (_, idx) => ({
      id: `lm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [
        {
          id: `lb_${idx + 1}`,
          kind: 'text' as const,
          text: idx === 11 ? '详细分析行\n'.repeat(45) : `短消息 ${idx + 1}`,
        },
      ],
    }));
    const adaptiveLong = selectAdaptiveTailMessages(longHistory, 'mobile');
    assert.equal(adaptiveLong.length, 2);
    assert.equal(adaptiveLong[0].id, 'lm_11');
    assert.equal(adaptiveLong[1].id, 'lm_12');

    // Desktop profile loads wider minimum (>= 4 msgs) & expands further for short turns (up to 16)
    const adaptiveLongDesktop = selectAdaptiveTailMessages(longHistory, 'desktop');
    assert.ok(adaptiveLongDesktop.length >= 4);

    const shortHistory = Array.from({ length: 20 }, (_, idx) => ({
      id: `sm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [{ id: `sb_${idx + 1}`, kind: 'text' as const, text: '好' }],
    }));
    const adaptiveShort = selectAdaptiveTailMessages(shortHistory, 'mobile');
    assert.equal(adaptiveShort.length, 10);
    assert.equal(adaptiveShort[0].id, 'sm_11');
    const adaptiveShortDesktop = selectAdaptiveTailMessages(shortHistory, 'desktop');
    assert.equal(adaptiveShortDesktop.length, 16);
    assert.equal(adaptiveShortDesktop[0].id, 'sm_5');

    // 2. End-to-end HTTP test: adaptive default, explicit limit, cursor paging, and lazy ToolCall detail fetch
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          for (let i = 1; i <= 55; i++) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: i % 2 === 1 ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: `msg-${i}` },
                },
              },
            });
            if (i === 54) {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tool-heavy-54',
                    name: 'read_file',
                    title: 'Read large file',
                    status: 'completed',
                    rawInput: { Path: 'src/index.ts' },
                    rawOutput: { content: 'huge output '.repeat(500) },
                  },
                },
              });
            }
          }
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const auth = new AuthService('strong-page-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: 'Bearer strong-page-token-12345678' };

    try {
      // Default GET /api/sessions/:id uses adaptive window (10 short messages: 46..55) and strips tool details
      const resAuto = await fetch(`${base}/api/sessions/sess-page-1?cwd=${encodeURIComponent(tmpDir)}`, { headers });
      assert.equal(resAuto.status, 200);
      const snapAuto = (await resAuto.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string; tool?: Record<string, unknown> }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snapAuto.messages.length, 10);
      assert.equal(snapAuto.totalMessages, 55);
      assert.equal(snapAuto.hasMoreMessages, true);
      const toolMsg = snapAuto.messages.find((m) => m.blocks.some((b) => b.kind === 'tool'));
      assert.ok(toolMsg);
      const strippedTool = toolMsg.blocks.find((b) => b.kind === 'tool')?.tool;
      assert.equal(strippedTool?.toolCallId, 'tool-heavy-54');
      assert.equal(strippedTool?.detailOmitted, true);
      assert.equal(strippedTool?.rawOutput, undefined);
      assert.equal(strippedTool?.rawInput, undefined);

      // Lazy tool detail endpoint returns full rawInput/rawOutput on demand
      const resTool = await fetch(`${base}/api/sessions/sess-page-1/tools/tool-heavy-54`, { headers });
      assert.equal(resTool.status, 200);
      const toolDetail = (await resTool.json()) as { tool: { rawInput: unknown; rawOutput: { content: string } } };
      assert.deepEqual(toolDetail.tool.rawInput, { Path: 'src/index.ts' });
      assert.match(toolDetail.tool.rawOutput.content, /^huge output /);

      // Explicit limit=20 returns tail 20 messages (36..55)
      const res1 = await fetch(`${base}/api/sessions/sess-page-1?limit=20`, { headers });
      assert.equal(res1.status, 200);
      const snap1 = (await res1.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snap1.messages.length, 20);
      assert.equal(snap1.totalMessages, 55);
      assert.equal(snap1.hasMoreMessages, true);
      assert.equal(snap1.messages[0].blocks[0].text, 'msg-36');
      assert.equal(snap1.messages[19].blocks[0].text, 'msg-55');

      // Append a live tail message before fetching older page -> cursor stays exact with zero shift
      await mgr.sendPrompt('sess-page-1', 'live-msg-56');

      // Page 2: before msg-36 -> gets msg-16..msg-35
      const res2 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(snap1.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res2.status, 200);
      const page2 = (await res2.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(page2.messages.length, 20);
      assert.equal(page2.totalMessages, 56);
      assert.equal(page2.hasMoreMessages, true);
      assert.equal(page2.messages[0].blocks[0].text, 'msg-16');
      assert.equal(page2.messages[19].blocks[0].text, 'msg-35');

      // Page 3: before msg-16 -> gets remaining msg-1..msg-15 with hasMoreMessages=false
      const res3 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(page2.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res3.status, 200);
      const page3 = (await res3.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        hasMoreMessages: boolean;
      };
      assert.equal(page3.messages.length, 15);
      assert.equal(page3.hasMoreMessages, false);
      assert.equal(page3.messages[0].blocks[0].text, 'msg-1');
      assert.equal(page3.messages[14].blocks[0].text, 'msg-15');

      // limit=0 returns full history for backward compatibility
      const resAll = await fetch(`${base}/api/sessions/sess-page-1?limit=0`, { headers });
      const snapAll = (await resAll.json()) as { messages: unknown[]; hasMoreMessages: boolean };
      assert.equal(snapAll.messages.length, 56);
      assert.equal(snapAll.hasMoreMessages, false);

      // WS subscribe accepts messageLimit: 'auto'
      const subAuto = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 'auto' }));
      assert.equal(subAuto.ok, true);
      if (subAuto.ok && subAuto.msg.type === 'subscribe') {
        assert.equal(subAuto.msg.messageLimit, 'auto');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Attachments: upload, XSS-safe download headers, lazy-loaded history blocks, ACP image/resource/file routing, and WS guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-att-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);

  try {
    // WS guard accepts sync_quota, subscribe.messageLimit, valid 24-hex attachmentIds, and rejects bad IDs
    assert.deepEqual(parseClientWsMessage(JSON.stringify({ type: 'sync_quota' })), {
      ok: true,
      msg: { type: 'sync_quota' },
    });
    const subOk = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 20 }));
    assert.equal(subOk.ok, true);
    if (subOk.ok && subOk.msg.type === 'subscribe') {
      assert.equal(subOk.msg.messageLimit, 20);
    }
    assert.equal(
      parseClientWsMessage(
        JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', attachmentIds: ['../etc/passwd'] })
      ).ok,
      false
    );

    const sentPrompts: Array<Array<Record<string, unknown>>> = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') return { sessionId: 'sess-att-1', configOptions: [] };
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt as Array<Record<string, unknown>>);
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('strong-att-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeader = { Authorization: 'Bearer strong-att-token-12345678' };

    try {
      // 1. Upload PNG raster image -> inline served safely
      const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
      const upPng = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'shot.png', 'X-File-Mime': 'image/png' },
        body: pngBytes,
      });
      assert.equal(upPng.status, 201);
      const pngMeta = (await upPng.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pngMeta.kind, 'image');
      assert.equal(pngMeta.isText, false);

      const getPng = await fetch(`${base}/api/attachments/${pngMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getPng.status, 200);
      assert.match(String(getPng.headers.get('content-disposition')), /^inline;/i);
      assert.equal(getPng.headers.get('x-content-type-options'), 'nosniff');

      // 2. Upload SVG (potential XSS vector) -> classified as text file, download forces attachment + sandbox!
      const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const upSvg = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'icon.svg', 'X-File-Mime': 'image/svg+xml' },
        body: Buffer.from(svgText, 'utf8'),
      });
      assert.equal(upSvg.status, 201);
      const svgMeta = (await upSvg.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(svgMeta.kind, 'file');
      assert.equal(svgMeta.isText, true);

      const getSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getSvg.status, 200);
      assert.match(String(getSvg.headers.get('content-disposition')), /^attachment;/i);
      assert.equal(getSvg.headers.get('content-security-policy'), 'sandbox');

      const previewSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewSvg.status, 200);
      const previewJson = (await previewSvg.json()) as { content: string; displayPath: string };
      assert.equal(previewJson.content, svgText);
      assert.equal(previewJson.displayPath, 'icon.svg');

      // 3. Upload binary PDF -> isText=false, preview returns 415, download forces attachment + sandbox
      const pdfBytes = Buffer.from('%PDF-1.4\n\0\0binary', 'latin1');
      const upPdf = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'spec.pdf', 'X-File-Mime': 'application/pdf' },
        body: pdfBytes,
      });
      assert.equal(upPdf.status, 201);
      const pdfMeta = (await upPdf.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pdfMeta.kind, 'file');
      assert.equal(pdfMeta.isText, false);

      const previewPdf = await fetch(`${base}/api/attachments/${pdfMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewPdf.status, 415);

      // 4. Send prompt with PNG + SVG text + PDF -> ACP gets image + embedded resource + temp disk path note,
      //    while snapshot UI blocks stay lazy (attachmentId only, zero inline base64 data)
      await mgr.createSession(tmpDir);
      await mgr.sendPrompt('sess-att-1', '请分析这三个附件', [], [
        pngMeta.attachmentId,
        svgMeta.attachmentId,
        pdfMeta.attachmentId,
      ]);
      assert.equal(sentPrompts.length, 1);
      const acpBlocks = sentPrompts[0];
      assert.equal(acpBlocks[0].type, 'text');
      assert.equal(acpBlocks[1].type, 'image');
      assert.equal(acpBlocks[2].type, 'resource');
      assert.equal((acpBlocks[2].resource as { text: string }).text, svgText);
      assert.equal(acpBlocks[3].type, 'text');
      assert.match(String(acpBlocks[3].text), /spec\.pdf/);

      const snap = mgr.getCachedSnapshot('sess-att-1');
      assert.ok(snap);
      const userBlocks = snap.messages[0].blocks;
      const imgBlock = userBlocks.find((b) => b.kind === 'image');
      assert.ok(imgBlock && imgBlock.kind === 'image');
      assert.equal(imgBlock.attachmentId, pngMeta.attachmentId);
      assert.equal(imgBlock.data, undefined); // Lazy-loaded: no inline base64 in snapshot!
      const fileBlocks = userBlocks.filter((b) => b.kind === 'file');
      assert.equal(fileBlocks.length, 2);

      // 5. Replayed ACP image chunk also converts to lazy attachmentId when AttachmentStore is provided
      const replayState = makeEmptyManagedState({ isReplaying: true, messages: [] });
      applyAcpSessionUpdate(
        replayState,
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
        },
        attachments
      );
      const replayedImg = replayState.messages[0].blocks[0];
      assert.equal(replayedImg.kind, 'image');
      if (replayedImg.kind === 'image') {
        assert.ok(replayedImg.attachmentId);
        assert.equal(replayedImg.data, undefined);
      }

      // 6. Historical images omitted by ACP session/load are lazily hydrated from brain/<uuid>/.user_uploaded
      //    while strictly rejecting paths outside .user_uploaded and NEVER deleting original files on dispose()
      const brainRoot = path.join(tmpDir, 'brain');
      const histSid = '0650ea73-80b0-4a8b-9d93-dad40baa8ded';
      const histUploadDir = path.join(brainRoot, histSid, '.user_uploaded');
      const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
      await fs.mkdir(histUploadDir, { recursive: true });
      await fs.mkdir(histLogsDir, { recursive: true });
      const histImg1 = path.join(histUploadDir, 'uploaded_media_0_100.png');
      const histImg2 = path.join(histUploadDir, 'uploaded_media_1_100.jpg');
      const outsideImg = path.join(tmpDir, 'outside.png');
      await fs.writeFile(histImg1, pngBytes);
      await fs.writeFile(histImg2, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      await fs.writeFile(outsideImg, pngBytes);

      const transcriptLine = JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        content:
          `<USER_REQUEST>\n看下这两张历史截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n` +
          `The user has uploaded 3 image(s):\n` +
          `- ${histImg1.replace(/\\/g, '/')}\n` +
          `- ${histImg2.replace(/\\/g, '/')}\n` +
          `- ${outsideImg.replace(/\\/g, '/')}\n` +
          `You can embed this image in an artifact.\n</ADDITIONAL_METADATA>`,
      });
      await fs.writeFile(path.join(histLogsDir, 'transcript_full.jsonl'), `${transcriptLine}\n`, 'utf8');

      const histAcp = Object.assign(new EventEmitter(), {
        async recycle() {},
        async request(method: string, params: Record<string, unknown>) {
          if (method === 'session/load') {
            // Simulate real agy acp v1.5.20: replays text ONLY, omitting user image blocks
            histAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: String(params.sessionId),
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这两张历史截图' } },
              },
            });
            return { sessionId: String(params.sessionId), configOptions: [] };
          }
          return {};
        },
      });
      const histStore = new AttachmentStore(path.join(tmpDir, 'hist-uploads'));
      const histMgr = new SessionManager(histAcp as never, fakeWorkspaces as never, {
        initialMetaWaitMs: 0,
        attachments: histStore,
        brainRoots: [brainRoot],
      });
      const histSnap = await histMgr.loadOrGetSession(histSid, tmpDir);
      const histImgBlocks = histSnap.messages[0].blocks.filter((b) => b.kind === 'image');
      assert.equal(histImgBlocks.length, 2); // Outside image strictly rejected
      for (const blk of histImgBlocks) {
        if (blk.kind === 'image') {
          assert.ok(blk.attachmentId);
          assert.equal(blk.data, undefined); // Lazy loaded
          const loadedBuf = await histStore.readBuffer(blk.attachmentId);
          assert.ok(loadedBuf && loadedBuf.length > 0);
        }
      }
      // Disposing AttachmentStore MUST NOT delete read-only historical .user_uploaded files
      histStore.dispose();
      assert.ok((await fs.stat(histImg1)).isFile());
      assert.ok((await fs.stat(histImg2)).isFile());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/sessions/:id/prompt returns 202 ACK immediately, auto-loads unloaded sessions, and validates inputs', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-http-prompt-'));
  const attachments = new AttachmentStore(path.join(tmpDir, 'uploads'));
  try {
    let releasePrompt: (() => void) | null = null;
    let acpLoadCount = 0;
    const acpPrompts: Array<{ sessionId: string; prompt: Array<Record<string, unknown>> }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          acpLoadCount += 1;
          if (params.sessionId === 'missing-session-id') {
            throw new Error('Session not found: missing-session-id');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-unloaded-1', cwd: tmpDir, title: 'Unloaded Session' }],
          };
        }
        if (method === 'session/prompt') {
          acpPrompts.push({
            sessionId: String(params.sessionId),
            prompt: params.prompt as Array<Record<string, unknown>>,
          });
          // Stay pending until released so we prove HTTP 202 returns BEFORE the ACP turn finishes
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('prompt-ack-test-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer prompt-ack-test-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 1. Validation failures return 400 without loading ACP session
      const emptyRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(emptyRes.status, 400);
      assert.equal(acpLoadCount, 0);

      const badAttRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', attachmentIds: ['../bad'] }),
      });
      assert.equal(badAttRes.status, 400);
      assert.equal(acpLoadCount, 0);

      // 2. Non-existent session returns 404
      const missingRes = await fetch(`${base}/api/sessions/missing-session-id/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', cwd: tmpDir }),
      });
      assert.equal(missingRes.status, 404);

      // 3. Unloaded valid session auto-loads and returns 202 IMMEDIATELY while ACP prompt is still running
      assert.equal(mgr.getCachedSnapshot('sess-unloaded-1'), null);
      const okRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '网络抖动也不能丢消息', cwd: tmpDir }),
      });
      assert.equal(okRes.status, 202);
      const ack = (await okRes.json()) as {
        ok: boolean;
        message: { id: string; role: string; blocks: Array<{ kind: string; text?: string }> };
      };
      assert.equal(ack.ok, true);
      assert.equal(ack.message.role, 'user');
      assert.equal(ack.message.blocks[0]?.text, '网络抖动也不能丢消息');

      // Turn is still active in background right after 202 ACK
      const duringSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(duringSnap);
      assert.equal(duringSnap.isRunning, true);
      assert.equal(duringSnap.messages.length, 1);
      assert.equal(duringSnap.messages[0].id, ack.message.id);
      assert.equal(acpPrompts.length, 1);
      assert.ok(releasePrompt);

      // Release background ACP turn and confirm clean completion
      (releasePrompt as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      const afterSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(afterSnap);
      assert.equal(afterSnap.isRunning, false);
      assert.equal(afterSnap.lastError, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R8-01/02/03/04/06: AttachmentStore ENOENT recovery & ext fallback, HTTP control endpoints, preferredConfig, cursorExpired, desktop reload broadcast, and multi-brainRoot hydration', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r8-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);
  try {
    // 1. R8-02: Missing/octet-stream MIME falls back for safe raster image extensions (never SVG),
    //    and survives external deletion of the temp upload directory without sticky ENOENT.
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const savedNoMimePng = await attachments.saveBuffer(pngBytes, 'photo.JPG', 'application/octet-stream');
    assert.equal(savedNoMimePng.kind, 'image');
    assert.equal(savedNoMimePng.mimeType, 'image/jpeg');

    const savedSvg = await attachments.saveBuffer(Buffer.from('<svg></svg>', 'utf8'), 'x.svg', 'application/octet-stream');
    assert.equal(savedSvg.kind, 'file'); // Never promoted to inline image!

    // Simulate OS tmpdir cleanup removing uploadDir completely (both async & sync paths recover)
    await fs.rm(uploadDir, { recursive: true, force: true });
    const recovered = await attachments.saveBuffer(pngBytes, 'after-clean.png', '');
    assert.equal(recovered.kind, 'image');
    assert.equal(recovered.mimeType, 'image/png');
    assert.ok((await attachments.readBuffer(recovered.attachmentId))?.equals(pngBytes));

    await fs.rm(uploadDir, { recursive: true, force: true });
    const recoveredSync = attachments.saveBufferSync(pngBytes, 'after-clean-sync.webp', '');
    assert.equal(recoveredSync.kind, 'image');
    assert.equal(recoveredSync.mimeType, 'image/webp');
    assert.ok((await attachments.readBuffer(recoveredSync.attachmentId))?.equals(pngBytes));

    // 2. R8-01/03/04: preferredConfig on auto-load, reloaded flag, deterministic replay IDs,
    //    cursorExpired on unknown cursor, desktop subscriber limit preservation, & HTTP cancel/permission/elicitation
    const appliedConfigs: Array<{ configId: string; value: string }> = [];
    const cancelledSessions: string[] = [];
    let promptCount = 0;

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') {
          cancelledSessions.push(String(params.sessionId));
        }
      },
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-r8-1', cwd: tmpDir, title: 'R8 Session' }],
          };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Emit 6 short alternating messages so mobile ('auto', 2-10 msgs) vs desktop ('auto-desktop', 4-16 msgs) behave cleanly
          for (let i = 0; i < 6; i++) {
            const roleUpdate = i % 2 === 0 ? 'user_message_chunk' : 'agent_message_chunk';
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: roleUpdate, content: { type: 'text', text: `msg-${i} ` + 'x'.repeat(500) } },
              },
            });
          }
          return {
            sessionId: sid,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                currentValue: 'default-model',
                options: [
                  { value: 'default-model', name: 'Default' },
                  { value: 'custom-pro', name: 'Custom Pro' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thought',
                currentValue: 'medium',
                options: [
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          };
        }
        if (method === 'session/set_config_option') {
          appliedConfigs.push({ configId: String(params.configId), value: String(params.value) });
          return {};
        }
        if (method === 'session/prompt') {
          promptCount += 1;
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('r8-regression-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer r8-regression-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 2a. Auto-load via POST /prompt restores preferredConfig and returns reloaded: true
      const firstPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: 'hello after restart',
          cwd: tmpDir,
          preferredConfig: { model: 'custom-pro', thoughtLevel: 'high' },
        }),
      });
      assert.equal(firstPromptRes.status, 202);
      const firstAck = (await firstPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(firstAck.ok, true);
      assert.equal(firstAck.reloaded, true);
      assert.deepEqual(appliedConfigs, [
        { configId: 'model', value: 'custom-pro' },
        { configId: 'thought_level', value: 'high' },
      ]);

      // Subsequent prompt on already-loaded session returns reloaded: false
      const secondPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'follow up' }),
      });
      assert.equal(secondPromptRes.status, 202);
      const secondAck = (await secondPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(secondAck.reloaded, false);
      assert.equal(promptCount, 2);

      // 2b. Deterministic replay IDs & cursorExpired on unknown cursor
      const snapAll = mgr.getCachedSnapshot('sess-r8-1', 0);
      assert.ok(snapAll);
      assert.equal(snapAll.messages[0].id, 'msg_r_sess-r8-_0');
      const stalePage = await mgr.getMessagesBefore('sess-r8-1', 'msg_nonexistent_old_cursor', 10, tmpDir);
      assert.equal(stalePage.cursorExpired, true);
      assert.equal(stalePage.hasMoreMessages, true);
      const topPage = await mgr.getMessagesBefore('sess-r8-1', 'msg_r_sess-r8-_0', 10, tmpDir);
      assert.equal(topPage.cursorExpired, undefined);
      assert.equal(topPage.hasMoreMessages, false);

      // 2c. Reload broadcast respects subscriber's stored 'auto-desktop' limit instead of truncating to mobile 'auto'
      const receivedSnapshots: number[] = [];
      const fakeDesktopWs = {
        readyState: 1,
        OPEN: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as { type: string; snapshot?: { messages: unknown[] } };
          if (parsed.type === 'session_snapshot' && parsed.snapshot) {
            receivedSnapshots.push(parsed.snapshot.messages.length);
          }
        },
      };
      await mgr.subscribe(fakeDesktopWs as never, 'sess-r8-1', true, undefined, 'auto-desktop');
      await mgr.loadOrGetSession('sess-r8-1', tmpDir, true, undefined, 'auto-desktop');
      assert.equal(receivedSnapshots.length, 1);
      assert.ok(receivedSnapshots[0] >= 4, `Expected desktop broadcast >= 4 messages, got ${receivedSnapshots[0]}`);

      // 2d. HTTP control endpoints: cancel, permission response, elicitation response
      const cancelRes = await fetch(`${base}/api/sessions/sess-r8-1/cancel`, { method: 'POST', headers });
      assert.equal(cancelRes.status, 200);
      assert.deepEqual(cancelledSessions, ['sess-r8-1']);

      let permOutcome: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-r8-1',
          toolCall: { toolCallId: 'tc-r8', kind: 'execute', title: 'git push' },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
        respond: (r: unknown) => {
          permOutcome = r;
        },
        reject: () => {},
      });
      const pendingPermId = mgr.getAllPendingInteractions().permissions[0]?.requestId;
      assert.ok(pendingPermId);
      const permRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/${encodeURIComponent(pendingPermId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected', optionId: 'allow_once' }),
      });
      assert.equal(permRes.status, 200);
      assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

      let elicitReply: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: '88',
        method: 'elicitation/create',
        params: {
          sessionId: 'sess-r8-1',
          mode: 'form',
          message: 'Choose option',
          requestedSchema: { type: 'object', properties: { q1: { type: 'string' } } },
        },
        respond: (r: unknown) => {
          elicitReply = r;
        },
        reject: () => {},
      });
      const pendingElicitId = mgr.getAllPendingInteractions().elicitations[0]?.requestId;
      assert.ok(pendingElicitId);
      const elicitRes = await fetch(`${base}/api/sessions/sess-r8-1/elicitations/${encodeURIComponent(pendingElicitId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'accept', content: { q1: 'yes' } }),
      });
      assert.equal(elicitRes.status, 200);
      assert.deepEqual(elicitReply, { action: 'accept', content: { q1: 'yes' } });

      // 2e. Unmatched /api/* route returns clean JSON 404 (never raw Express HTML), and selected permission requires optionId
      const badPermRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/perm-missing-opt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected' }),
      });
      assert.equal(badPermRes.status, 400);
      assert.equal(
        parseClientWsMessage(
          JSON.stringify({ type: 'permission_response', sessionId: 's1', requestId: 'r1', outcome: 'selected' })
        ).ok,
        false
      );

      const unknownApiRes = await fetch(`${base}/api/does-not-exist`, { method: 'POST', headers });
      assert.equal(unknownApiRes.status, 404);
      assert.match(unknownApiRes.headers.get('content-type') || '', /application\/json/i);
      const unknownJson = (await unknownApiRes.json()) as { error: string };
      assert.match(unknownJson.error, /API endpoint not found/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 3. R8-06: Multi-brainRoot fallback (continue instead of early return) & duplicate short prompt disambiguation
    const brainRoot1 = path.join(tmpDir, 'brain-empty');
    const brainRoot2 = path.join(tmpDir, 'brain-real');
    const dupSid = '11111111-2222-3333-4444-555555555555';
    await fs.mkdir(path.join(brainRoot1, dupSid, '.user_uploaded'), { recursive: true }); // Exists but has no transcript!
    const realUploadDir = path.join(brainRoot2, dupSid, '.user_uploaded');
    const realLogsDir = path.join(brainRoot2, dupSid, '.system_generated', 'logs');
    await fs.mkdir(realUploadDir, { recursive: true });
    await fs.mkdir(realLogsDir, { recursive: true });
    const img2 = path.join(realUploadDir, 'second_turn.png');
    await fs.writeFile(img2, pngBytes);

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n看下这个\n</USER_REQUEST>' }),
      JSON.stringify({
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n看下这个\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${img2.replace(/\\/g, '/')}\n</ADDITIONAL_METADATA>`,
      }),
    ].join('\n');
    await fs.writeFile(path.join(realLogsDir, 'transcript_full.jsonl'), `${lines}\n`, 'utf8');

    const dupAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的1' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const dupStore = new AttachmentStore(path.join(tmpDir, 'dup-uploads'));
    const dupMgr = new SessionManager(dupAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments: dupStore,
      brainRoots: [brainRoot1, brainRoot2],
    });
    const dupSnap = await dupMgr.loadOrGetSession(dupSid, tmpDir, false, undefined, 0);
    const userMsgs = dupSnap.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 2);
    assert.equal(userMsgs[0].blocks.filter((b) => b.kind === 'image').length, 0);
    assert.equal(userMsgs[1].blocks.filter((b) => b.kind === 'image').length, 1);
    dupStore.dispose();
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('toDisplayRelativePath and formatToolCardTitle shorten workspace file paths and strip redundant File prefix safely', () => {
  const winCwd = 'D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui';

  // Windows ACP leading-slash path inside workspace -> relative path without "File "
  assert.equal(
    formatToolCardTitle(
      'File /D:/Projects/VibeCodingProjects/Demo/agy-webui/server/routes.ts',
      winCwd,
      'read_file',
      'read'
    ),
    'server/routes.ts'
  );
  // Case-insensitive match + trailing suffix preserved
  assert.equal(
    formatToolCardTitle(
      'File d:\\projects\\vibecodingprojects\\demo\\agy-webui\\client\\App.tsx (lines 1-50)',
      winCwd,
      'edit_file',
      'edit'
    ),
    'client/App.tsx (lines 1-50)'
  );
  // Sibling directory with shared prefix MUST NOT be stripped
  assert.equal(
    formatToolCardTitle(
      'File /D:/Projects/VibeCodingProjects/Demo/agy-webui-2/server/routes.ts',
      winCwd,
      'read_file',
      'read'
    ),
    'D:/Projects/VibeCodingProjects/Demo/agy-webui-2/server/routes.ts'
  );
  // Outside workspace path keeps full path (with /C:/ cleaned to C:/)
  assert.equal(
    toDisplayRelativePath('/C:/Users/alice/AppData/Local/agy-webui/daemon.ps1', winCwd),
    'C:/Users/alice/AppData/Local/agy-webui/daemon.ps1'
  );
  // POSIX workspace path
  assert.equal(
    formatToolCardTitle('File /Users/alice/dev/repo/src/index.ts', '/Users/alice/dev/repo', 'write_file', 'write'),
    'src/index.ts'
  );
  // Shell command tool title is untouched (including UNIX `file <path>`)
  const cmdTitle = 'npm run lint && echo /D:/Projects/VibeCodingProjects/Demo/agy-webui/server/routes.ts';
  assert.equal(formatToolCardTitle(cmdTitle, winCwd, 'run_command', 'execute'), cmdTitle);
  const unixFileCmd = 'file /Users/alice/dev/repo/dist/app.bin';
  assert.equal(formatToolCardTitle(unixFileCmd, '/Users/alice/dev/repo', 'run_command', 'execute'), unixFileCmd);
  assert.equal(formatToolCardTitle('file /etc/passwd', '/', 'bash', 'execute'), 'file /etc/passwd');

  // Regex escapes inside grep_search titles MUST NOT have their backslashes mangled
  assert.equal(
    formatToolCardTitle(
      'Search "\\d+\\.ts" in D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui\\server\\routes.ts',
      winCwd,
      'grep_search',
      'search'
    ),
    'Search "\\d+\\.ts" in server/routes.ts'
  );

  // Root cwd (`D:\` and `/`) avoids double-slash prefix bug, and exact workspace root collapses to `.`
  assert.equal(toDisplayRelativePath('/D:/Projects/app.ts', 'D:\\'), 'Projects/app.ts');
  assert.equal(toDisplayRelativePath('/etc/hosts', '/'), 'etc/hosts');
  assert.equal(formatToolCardTitle('File /D:/Projects/app.ts', 'D:\\', 'read_file', 'read'), 'Projects/app.ts');
  assert.equal(formatToolCardTitle('File /etc/hosts', '/', 'read_file', 'read'), 'etc/hosts');
  assert.equal(
    formatToolCardTitle('D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui', winCwd, 'list_dir', 'read'),
    '.'
  );
});

test('UpdateService: async 202 update jobs, bootId/frozen version, maintenance 503 locks, build rollback, ACP pause, & log redaction (R10-01..R10-06)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-update-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    const distClientDir = path.join(tmpDir, 'dist', 'client');
    const liveNodeModulesDir = path.join(tmpDir, 'node_modules');
    await fs.mkdir(distClientDir, { recursive: true });
    await fs.writeFile(path.join(distClientDir, 'index.html'), '<html>old-bundle</html>', 'utf8');
    await fs.mkdir(liveNodeModulesDir, { recursive: true });
    await fs.writeFile(path.join(liveNodeModulesDir, 'marker.txt'), 'old-deps', 'utf8');

    // Pure helpers (R10-05 & R10-06)
    assert.deepEqual(
      parseGitStatusDirtyFiles(' M server/routes.ts\nR  old.ts -> new.ts\n M "quoted name.ts"\n'),
      ['server/routes.ts', 'new.ts', 'quoted name.ts']
    );
    const manyDirtyLines = Array.from({ length: 23 }, (_, i) => ` M file-${i}.ts`).join('\n');
    const dirtySummary = parseGitStatusDirtySummary(manyDirtyLines);
    assert.equal(dirtySummary.files.length, 20);
    assert.equal(dirtySummary.truncatedCount, 3);

    assert.equal(stripAnsi('\u001b[32mUpdated\u001b[0m to v1.5.22'), 'Updated to v1.5.22');
    assert.equal(
      redactSensitiveUrls('fatal: unable to access https://ghp_secretToken123@github.com/org/repo.git/ via http://alice:pw123@127.0.0.1:7890'),
      'fatal: unable to access https://***@github.com/org/repo.git/ via http://***@127.0.0.1:7890'
    );
    assert.equal(
      clampLogOutput('\u001b[31merror https://user:secret@proxy.local:8080/x\u001b[0m'),
      'error https://***@proxy.local:8080/x'
    );

    const winEnv = buildNpmEnv({ Path: 'C:\\Windows\\System32' }, 'D:\\Develop\\nvm\\nodejs\\node.exe', 'win32');
    assert.equal(winEnv.Path, 'D:\\Develop\\nvm\\nodejs;C:\\Windows\\System32');
    const posixEnv = buildNpmEnv({ PATH: '/usr/bin:/bin' }, '/opt/node/bin/node', 'linux');
    assert.equal(posixEnv.PATH, '/opt/node/bin:/usr/bin:/bin');

    // R10-03: Real AcpClient.stopForMaintenance emits neutral status (error=undefined) and blocks recycle()
    const realAcp = new AcpClient({ agyBin: 'agy' });
    const acpStatusEvents: Array<{ connected: boolean; error?: string }> = [];
    realAcp.on('status', (st: { connected: boolean; error?: string }) => acpStatusEvents.push(st));
    await realAcp.stopForMaintenance();
    assert.equal(acpStatusEvents.length, 1);
    assert.equal(acpStatusEvents[0].connected, false);
    assert.equal(acpStatusEvents[0].error, undefined);
    await assert.rejects(() => realAcp.recycle(), /paused during CLI update/);
    realAcp.dispose();

    // Freeze running process version BEFORE any disk mutation (R10-01)
    assert.equal(readWebuiVersion(tmpDir), '0.1.0');

    let busy = false;
    let acpVersion = '1.5.21';
    let cliVersion = '1.5.21';
    let stopCount = 0;
    let resumeCount = 0;
    let failResume = false;
    let clearCacheCount = 0;
    let cliUpdateDelayMs = 0;
    let gitDirtyOutput = '';
    let gitAhead = 0;
    let gitBehind = 2;
    let failGitFetch = false;
    let gitFetchCalls = 0;
    let mutateLockfileOnPull = false;
    let dirtyDuringBuild = false;
    let failCliUpdate = false;
    let failWebuiBuild = false;
    let cliSizeCalls = 0;
    const executedCmds: string[] = [];
    const restartModes: string[] = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      getStatus: () => ({ connected: true, serverName: 'Antigravity ACP', version: acpVersion, stderrTail: [] }),
      async stopForMaintenance() {
        stopCount += 1;
      },
      async resumeAfterMaintenance() {
        resumeCount += 1;
        if (failResume) throw new Error('spawn ENOENT');
      },
    });
    const fakeCli = {
      clearVersionCache() {
        clearCacheCount += 1;
      },
      async getVersion() {
        return cliVersion;
      },
      getDefaultSessionOptions: () => ({
        configOptions: [],
        modes: { currentModeId: 'default', availableModes: [] },
      }),
      getCachedUsage: () => null,
      async getUsage() {
        return { fetchedAt: new Date().toISOString(), groups: [] };
      },
      async runInfoCommand(cmd: string) {
        return { command: cmd, status: 'SUCCESS', response: 'ok' };
      },
      async getConversationSizes() {
        cliSizeCalls += 1;
        return new Map<string, string>();
      },
    };
    const fakeSessions = {
      hasAnyActiveWork: () => busy,
      getLearnedDefaults: () => ({}),
      listSessions: async () => [],
      loadOrGetSession: async () => {
        throw new Error('ACP client is paused during CLI update');
      },
    };

    const fakeRunner: CommandRunner = async (command, args, options) => {
      executedCmds.push(`${path.basename(command)} ${args.join(' ')}`);
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'aaa1111222233334444555566667777888899990\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: 'bbb2222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return { stdout: 'aaa1111\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short' && args[2] === 'origin/main') return { stdout: 'bbb2222\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'status') return { stdout: gitDirtyOutput, stderr: '' };
        if (sub === 'fetch') {
          gitFetchCalls += 1;
          assert.deepEqual(args, ['fetch', '--quiet', '--', 'origin']);
          if (failGitFetch) {
            throw Object.assign(new Error('fetch failed'), {
              stderr: 'fatal: unable to access https://ghp_leak@github.com/kjqg-cn/agy-webui.git/',
            });
          }
          return { stdout: '', stderr: '' };
        }
        if (sub === 'rev-list') return { stdout: `${gitAhead}\t${gitBehind}\n`, stderr: '' };
        if (sub === 'show' && args[1] === 'origin/main:package.json') {
          return { stdout: JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), stderr: '' };
        }
        if (sub === 'log') return { stdout: 'bbb2222\tfeat: release 0.2.0\nccc3333\tfix: minor bug\n', stderr: '' };
        if (sub === 'worktree' && args[1] === 'add') {
          const stageDir = args[3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(
            path.join(stageDir, 'package-lock.json'),
            mutateLockfileOnPull ? '{"lockfileVersion":3,"rev":2}' : '{"lockfileVersion":3,"rev":1}',
            'utf8'
          );
          return { stdout: `Preparing worktree (detached HEAD)\n`, stderr: '' };
        }
        if (sub === 'worktree' && args[1] === 'remove') {
          const stageDir = args[3];
          await fs.rm(stageDir, { recursive: true, force: true });
          return { stdout: '', stderr: '' };
        }
        if (sub === 'merge' && args[1] === '--ff-only') {
          await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          if (mutateLockfileOnPull) {
            await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}', 'utf8');
          }
          gitBehind = 0;
          return { stdout: 'Updating aaa1111..bbb2222\nFast-forward\n', stderr: '' };
        }
        if (sub === 'reset' && args[1] === '--hard') {
          await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
          gitBehind = 2;
          return { stdout: `HEAD is now at ${args[2]}\n`, stderr: '' };
        }
      }
      if (command === 'agy.exe' && args[0] === 'update') {
        if (cliUpdateDelayMs > 0) {
          await new Promise((r) => setTimeout(r, cliUpdateDelayMs));
        }
        if (failCliUpdate) {
          throw Object.assign(new Error('network error'), { stderr: 'connect timeout http://u:p@127.0.0.1:7890' });
        }
        acpVersion = '1.5.22';
        cliVersion = '1.5.22';
        return { stdout: '\u001b[32mUpdated agy from 1.5.21 to 1.5.22\u001b[0m\n', stderr: '' };
      }
      if (args.includes('ci')) {
        const cwdDir = options.cwd || tmpDir;
        await fs.mkdir(path.join(cwdDir, 'node_modules'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'node_modules', 'marker.txt'), 'new-deps', 'utf8');
        return { stdout: 'ci ok\n', stderr: '' };
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || tmpDir;
        const targetClientDir = path.join(cwdDir, 'dist', 'client');
        const targetServerDir = path.join(cwdDir, 'dist', 'server', 'server');
        await fs.rm(targetClientDir, { recursive: true, force: true });
        if (failWebuiBuild) {
          throw Object.assign(new Error('tsc failed'), { stderr: 'TS2322 build error' });
        }
        if (dirtyDuringBuild) {
          gitDirtyOutput = ' M server/local-edit.ts\n';
        }
        await fs.mkdir(targetClientDir, { recursive: true });
        await fs.mkdir(targetServerDir, { recursive: true });
        await fs.writeFile(path.join(targetClientDir, 'index.html'), '<html>new-bundle</html>', 'utf8');
        await fs.writeFile(path.join(targetServerDir, 'index.js'), 'export const ok = true;\n', 'utf8');
        return { stdout: 'build ok\n', stderr: '' };
      }
      if (args[0] === '--check') {
        return { stdout: '', stderr: '' };
      }
      if (args.includes('--self-check')) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const config = {
      host: '127.0.0.1',
      port: 3080,
      agyBin: 'agy.exe',
      agySettingsPath: '/nonexistent',
      projectRoot: tmpDir,
      childEnv: process.env,
      enableSelfUpdate: false,
      selfUpdateRestartMode: 'exit' as const,
      processPerSession: false,
    } as unknown as ServerConfig;

    const testBootId = 'boot-test-001';
    let remoteCliTag = '1.5.22';
    let rateLimitGithubApi = false;
    let cliWebFallbackCalls = 0;
    let webuiReleaseApiCalls = 0;

    // Pure semver helpers (including R13-04 hyphenated prerelease labels)
    assert.equal(normalizeSemverTag('v1.5.22'), '1.5.22');
    assert.equal(normalizeSemverTag('1.5.22-rc.1+build4'), '1.5.22-rc.1');
    assert.equal(normalizeSemverTag('not-a-ver'), null);
    assert.equal(compareSemver('1.5.22', '1.5.21'), 1);
    assert.equal(compareSemver('1.5.22', '1.5.22'), 0);
    assert.equal(compareSemver('1.5.22-rc.1', '1.5.22'), -1);
    assert.equal(compareSemver('1.10.0', '1.5.99'), 1);
    assert.equal(compareSemver('1.5.22-rc-2', '1.5.22-rc-1'), 1);
    assert.equal(compareSemver('1.5.22-rc-1', '1.5.22-rc-2'), -1);
    assert.equal(compareSemver('1.5.22-rc-1', '1.5.22-rc-1'), 0);
    assert.equal(compareSemver('1.5.22-rc-1.10', '1.5.22-rc-1.2'), 1);

    const fakeFetchRemote: RemoteHttpFetcher = async (url) => {
      if (url.includes('api.github.com/repos/google-antigravity/antigravity-cli/releases/latest')) {
        if (rateLimitGithubApi) {
          return { status: 403, body: '{"message":"API rate limit exceeded"}' };
        }
        return {
          status: 200,
          body: JSON.stringify({
            tag_name: remoteCliTag,
            html_url: `https://github.com/google-antigravity/antigravity-cli/releases/tag/${remoteCliTag}`,
            published_at: '2026-12-02T07:05:10Z',
            body: `- Release ${remoteCliTag}\n- Added agy usage`,
          }),
        };
      }
      if (url.includes('github.com/google-antigravity/antigravity-cli/releases/latest')) {
        cliWebFallbackCalls += 1;
        return { status: 200, body: JSON.stringify({ tag_name: remoteCliTag }) };
      }
      if (url.includes('api.github.com/repos/kjqg-cn/agy-webui/releases/latest')) {
        webuiReleaseApiCalls += 1;
        return {
          status: 200,
          body: JSON.stringify({
            tag_name: 'v0.2.0',
            html_url: 'https://github.com/kjqg-cn/agy-webui/releases/tag/v0.2.0',
            published_at: '2026-12-02T08:00:00Z',
            body: '- Added updates center and file history navigation',
          }),
        };
      }
      return { status: 404, body: '{}' };
    };

    const updates = new UpdateService(
      config,
      fakeAcp as unknown as AcpClient,
      fakeCli as unknown as CliBridge,
      fakeSessions as unknown as SessionManager,
      {
        runCommand: fakeRunner,
        fetchRemote: fakeFetchRemote,
        onRestart: (mode) => restartModes.push(mode),
        restartDelayMs: 25,
        cacheTtlMs: 60_000,
        errorCacheTtlMs: 20,
        bootId: testBootId,
        runningWebuiVersion: '0.1.0',
      }
    );

    const auth = new AuthService('update-service-test-token-1234');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: fakeCli as unknown as CliBridge,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: fakeSessions as unknown as SessionManager,
        updates,
        bootId: testBootId,
        webuiVersion: '0.1.0',
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: 'Bearer update-service-test-token-1234' };

    const waitForJobDone = async () => {
      for (let i = 0; i < 60; i++) {
        const res = await fetch(`${base}/api/updates/status`, { headers });
        assert.equal(res.status, 200);
        const job = (await res.json()) as {
          state: string;
          kind: string | null;
          bootId?: string;
          fromVersion?: string;
          toVersion?: string;
          updated?: boolean;
          restarting?: boolean;
          output?: string;
          error?: string;
          warning?: string;
          rolledBack?: boolean;
        };
        if (job.state !== 'running') return job;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error('Timed out waiting for async update job');
    };

    try {
      // 1. R10-04 + R10-05: Transient git fetch error redacts credentials and expires after short errorCacheTtlMs (20ms)
      failGitFetch = true;
      const errCheck = await fetch(`${base}/api/updates/check`, { headers });
      assert.equal(errCheck.status, 200);
      const errCheckData = (await errCheck.json()) as { webui: { error?: string } };
      assert.ok(errCheckData.webui.error?.includes('https://***@github.com/'));
      assert.ok(!errCheckData.webui.error?.includes('ghp_leak'));
      assert.equal(gitFetchCalls, 1);

      failGitFetch = false;
      await new Promise((r) => setTimeout(r, 35));
      const checkRes = await fetch(`${base}/api/updates/check`, { headers });
      assert.equal(checkRes.status, 200);
      assert.equal(gitFetchCalls, 2);
      const checkData = (await checkRes.json()) as {
        webui: {
          currentVersion: string;
          latestVersion: string;
          behindCount: number;
          hasUpdate: boolean;
          canFastForward: boolean;
          commits: Array<{ hash: string }>;
          releaseVersion?: string | null;
          releaseNotes?: string | null;
        };
        cli: { currentVersion: string; latestVersion: string | null; hasUpdate: boolean; releaseNotes?: string | null; releaseUrl: string };
      };
      assert.equal(checkData.webui.currentVersion, '0.1.0');
      assert.equal(checkData.webui.latestVersion, '0.2.0');
      assert.equal(checkData.webui.behindCount, 2);
      assert.equal(checkData.webui.hasUpdate, true);
      assert.equal(checkData.webui.canFastForward, true);
      assert.equal(checkData.webui.commits.length, 2);
      assert.equal(checkData.webui.releaseVersion, '0.2.0');
      assert.ok(checkData.webui.releaseNotes?.includes('file history navigation'));
      assert.equal(checkData.cli.currentVersion, '1.5.21');
      assert.equal(checkData.cli.latestVersion, '1.5.22');
      assert.equal(checkData.cli.hasUpdate, true);
      assert.ok(checkData.cli.releaseNotes?.includes('Added agy usage'));
      assert.ok(checkData.cli.releaseUrl.includes('google-antigravity/antigravity-cli/releases/tag/1.5.22'));

      // GitHub REST API 403 rate-limit falls back cleanly to github.com/releases/latest JSON
      rateLimitGithubApi = true;
      const beforeFbCalls = cliWebFallbackCalls;
      const fbRes = await fetch(`${base}/api/updates/check?refresh=1`, { headers });
      assert.equal(fbRes.status, 200);
      const fbData = (await fbRes.json()) as { cli: { latestVersion: string | null; hasUpdate: boolean } };
      assert.equal(fbData.cli.latestVersion, '1.5.22');
      assert.equal(fbData.cli.hasUpdate, true);
      assert.equal(cliWebFallbackCalls - beforeFbCalls, 1);
      rateLimitGithubApi = false;

      // R13-03: Unknown or non-SemVer local CLI version surfaces explicit error (never false "up-to-date" / 200)
      acpVersion = 'unknown';
      cliVersion = 'unknown';
      const unkCheckRes = await fetch(`${base}/api/updates/check?refresh=1`, { headers });
      assert.equal(unkCheckRes.status, 200);
      const unkCheckData = (await unkCheckRes.json()) as {
        cli: { hasUpdate: boolean; latestVersion: string | null; releaseNotes?: string | null; error?: string };
      };
      assert.equal(unkCheckData.cli.hasUpdate, false);
      assert.equal(unkCheckData.cli.latestVersion, '1.5.22');
      assert.ok(unkCheckData.cli.releaseNotes?.includes('Added agy usage'));
      assert.ok(unkCheckData.cli.error?.includes('未能识别本机 Antigravity CLI 版本号'));
      const unkCliUpdateRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(unkCliUpdateRes.status, 502);
      assert.equal(updates.isUpdating(), false);
      acpVersion = '1.5.21';
      cliVersion = '1.5.21';

      // 2. R10-02: CLI update rejects 409 while busy; skips blindly running `agy update` when up-to-date;
      //    returns 202 when newer release exists and enforces 503 maintenance locks while running
      busy = true;
      const busyCliRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(busyCliRes.status, 409);
      busy = false;

      // Already up-to-date -> returns 200 immediately WITHOUT pausing ACP or executing agy update!
      remoteCliTag = '1.5.21';
      const upToDateCliRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(upToDateCliRes.status, 200);
      const upToDateCli = (await upToDateCliRes.json()) as { ok: boolean; job: { state: string; updated?: boolean } };
      assert.equal(upToDateCli.ok, true);
      assert.equal(upToDateCli.job.state, 'succeeded');
      assert.equal(upToDateCli.job.updated, false);
      assert.equal(stopCount, 0);
      remoteCliTag = '1.5.22';

      // Failure still resumes ACP cleanly & redacts proxy URL creds
      failCliUpdate = true;
      cliUpdateDelayMs = 60;
      const failStartRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(failStartRes.status, 202);

      // While CLI update is in flight: new session, prompt, /usage, /cli/*, /sessions, & uncached /sessions/:id all return 503!
      const [blockedSess, blockedPrompt, blockedUsage, blockedCliInfo, listWhileCli, loadWhileCli] = await Promise.all([
        fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: tmpDir }),
        }),
        fetch(`${base}/api/sessions/sess-1/prompt`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hello' }),
        }),
        fetch(`${base}/api/usage`, { headers }),
        fetch(`${base}/api/cli/help`, { headers }),
        fetch(`${base}/api/sessions`, { headers }),
        fetch(`${base}/api/sessions/uncached-1`, { headers }),
      ]);
      assert.equal(blockedSess.status, 503);
      assert.equal(blockedPrompt.status, 503);
      assert.equal(blockedUsage.status, 503);
      assert.equal(blockedCliInfo.status, 503);
      assert.equal(listWhileCli.status, 503);
      assert.equal(loadWhileCli.status, 503);
      assert.equal(cliSizeCalls, 0);

      const failCliJob = await waitForJobDone();
      assert.equal(failCliJob.state, 'failed');
      assert.ok(failCliJob.output?.includes('http://***@127.0.0.1:7890'));
      assert.ok(!failCliJob.output?.includes('u:p'));
      assert.equal(stopCount, 1);
      assert.equal(resumeCount, 1);
      failCliUpdate = false;
      cliUpdateDelayMs = 0;

      // R10-06: CLI update succeeds but resumeAfterMaintenance fails -> surfaces warning field!
      failResume = true;
      const warnStartRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(warnStartRes.status, 202);
      const warnJob = await waitForJobDone();
      assert.equal(warnJob.state, 'succeeded');
      assert.equal(warnJob.fromVersion, '1.5.21');
      assert.equal(warnJob.toVersion, '1.5.22');
      assert.equal(warnJob.updated, true);
      assert.equal(warnJob.output, 'Updated agy from 1.5.21 to 1.5.22');
      assert.ok(warnJob.warning?.includes('spawn ENOENT'));
      assert.equal(stopCount, 2);
      assert.equal(resumeCount, 2);
      assert.equal(clearCacheCount, 2);
      failResume = false;

      // 3. WebUI self-update gates: 403 disabled, 409 dirty, 409 ahead
      const disabledRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(disabledRes.status, 403);

      config.enableSelfUpdate = true;
      gitDirtyOutput = ' M server/routes.ts\n';
      const dirtyRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(dirtyRes.status, 409);
      gitDirtyOutput = '';

      gitAhead = 1;
      const aheadRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(aheadRes.status, 409);
      gitAhead = 0;

      // 4. R10-02 + R13-02 + R01-05: Build failure inside isolated staging worktree NEVER touches live dist/,
      //    live node_modules/, or HEAD, and startWebuiUpdate() MUST NOT call GitHub Releases API!
      const webuiReleaseCallsBeforeUpdate = webuiReleaseApiCalls;
      mutateLockfileOnPull = true;
      failWebuiBuild = true;
      executedCmds.length = 0;
      const rbStartRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(rbStartRes.status, 202);
      const rbJob = await waitForJobDone();
      assert.equal(rbJob.state, 'failed');
      assert.equal(rbJob.rolledBack, true);
      assert.ok(rbJob.error?.includes('均未受影响'));
      assert.equal(await fs.readFile(path.join(distClientDir, 'index.html'), 'utf8'), '<html>old-bundle</html>');
      assert.equal(await fs.readFile(path.join(liveNodeModulesDir, 'marker.txt'), 'utf8'), 'old-deps');
      assert.equal(readPackageVersionFromDisk(tmpDir), '0.1.0');
      assert.ok(!executedCmds.some((c) => c.includes('git merge') || c.includes('git reset')));
      assert.equal(restartModes.length, 0);
      assert.equal(webuiReleaseApiCalls, webuiReleaseCallsBeforeUpdate);
      failWebuiBuild = false;

      // R01-05: Concurrent local tracked edit mid-build aborts cleanly without running git reset --hard!
      dirtyDuringBuild = true;
      executedCmds.length = 0;
      const midDirtyStart = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(midDirtyStart.status, 202);
      const midDirtyJob = await waitForJobDone();
      assert.equal(midDirtyJob.state, 'failed');
      assert.equal(midDirtyJob.rolledBack, true);
      assert.ok(midDirtyJob.error?.includes('保留您的本地修改'));
      assert.ok(!executedCmds.some((c) => c.includes('git merge') || c.includes('git reset')));
      dirtyDuringBuild = false;
      gitDirtyOutput = '';

      // 5. R10-01 + R10-02 + R01-05: Clean retry succeeds -> swaps staged dist + node_modules + pins git merge --ff-only!
      mutateLockfileOnPull = true;
      executedCmds.length = 0;
      const okStartRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(okStartRes.status, 202);
      const okJob = await waitForJobDone();
      assert.equal(webuiReleaseApiCalls, webuiReleaseCallsBeforeUpdate);
      assert.equal(okJob.state, 'restarting');
      assert.equal(okJob.bootId, testBootId);
      assert.equal(okJob.updated, true);
      assert.equal(okJob.restarting, true);
      assert.equal(okJob.fromVersion, '0.1.0');
      assert.equal(okJob.toVersion, '0.2.0');
      assert.ok(executedCmds.some((c) => c.includes('git worktree add --detach')));
      assert.ok(executedCmds.some((c) => c.includes('git merge --ff-only')));
      assert.ok(executedCmds.some((c) => c.includes(' ci')));
      assert.ok(executedCmds.some((c) => c.includes(' run build')));
      assert.equal(await fs.readFile(path.join(distClientDir, 'index.html'), 'utf8'), '<html>new-bundle</html>');
      assert.equal(await fs.readFile(path.join(liveNodeModulesDir, 'marker.txt'), 'utf8'), 'new-deps');

      // Critical R10-01 invariant: old process's /api/status MUST still report frozen 0.1.0 + old bootId (not 0.2.0!)
      const statusBeforeExitRes = await fetch(`${base}/api/status`, { headers });
      assert.equal(statusBeforeExitRes.status, 200);
      const statusBeforeExit = (await statusBeforeExitRes.json()) as { bootId?: string; webuiVersion?: string };
      assert.equal(statusBeforeExit.bootId, testBootId);
      assert.equal(statusBeforeExit.webuiVersion, '0.1.0');
      assert.equal(readWebuiVersion(tmpDir), '0.1.0');
      assert.equal(readPackageVersionFromDisk(tmpDir), '0.2.0');

      await new Promise((r) => setTimeout(r, 45));
      assert.deepEqual(restartModes, ['exit']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R13-01: fetchGitHubHttpsText enforces host/port allowlist and hard timeout on hanging proxy TLS handshake without wedging UpdateService', async () => {
  // 1. Strict HTTPS + GitHub host + port 443 allowlist
  await assert.rejects(
    () => fetchGitHubHttpsText('http://api.github.com/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://example.com/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://api.github.com:8443/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://github.com:80/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );

  // 2. Real local loopback HTTP CONNECT proxy simulating stalled TLS handshake & premature TLS socket close
  let closeAfterConnect = false;
  let connectCount = 0;
  const openSockets = new Set<import('node:stream').Duplex>();
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (_req, socket) => {
    connectCount += 1;
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (closeAfterConnect) {
      socket.end();
    }
    // Otherwise keep socket open silently to simulate an upstream TLS handshake stall
  });

  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const { port: proxyPort } = proxyServer.address() as { port: number };
  const proxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` };

  try {
    // 2a. Stalled TLS handshake after `200 Connection Established` must reject within timeoutMs
    const stallStart = Date.now();
    await assert.rejects(
      () =>
        fetchGitHubHttpsText(
          'https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest',
          {},
          proxyEnv,
          200
        ),
      /timeout/i
    );
    const stallElapsed = Date.now() - stallStart;
    assert.ok(stallElapsed < 1500, `Expected proxy TLS timeout < 1500ms, got ${stallElapsed}ms`);

    // 2b. Proxy closing TCP socket immediately after 200 CONNECT fails fast (without hanging)
    closeAfterConnect = true;
    const closeStart = Date.now();
    await assert.rejects(
      () =>
        fetchGitHubHttpsText(
          'https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest',
          {},
          proxyEnv,
          3000
        ),
      /closed|disconnected|ECONNRESET|socket|TLS/i
    );
    const closeElapsed = Date.now() - closeStart;
    assert.ok(closeElapsed < 1500, `Expected immediate close rejection < 1500ms, got ${closeElapsed}ms`);
    closeAfterConnect = false;

    // 2c. End-to-end UpdateService: hanging proxy must NOT wedge updateInFlight or inFlightCheck
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1301-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
      const hangingConfig = {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        childEnv: proxyEnv,
        enableSelfUpdate: false,
        selfUpdateRestartMode: 'exit' as const,
        processPerSession: false,
      } as unknown as ServerConfig;
      const fakeAcp = {
        getStatus: () => ({ connected: true, serverName: 'Antigravity ACP', version: '1.5.21', stderrTail: [] }),
      };
      const fakeCli = {
        async getVersion() {
          return '1.5.21';
        },
      };
      const fakeSessions = {
        hasAnyActiveWork: () => false,
      };
      const fakeGitRunner: CommandRunner = async () => ({ stdout: 'false\n', stderr: '' });

      const hangingUpdates = new UpdateService(
        hangingConfig,
        fakeAcp as unknown as AcpClient,
        fakeCli as unknown as CliBridge,
        fakeSessions as unknown as SessionManager,
        {
          runCommand: fakeGitRunner,
          fetchRemote: (url, headers, timeoutMs) =>
            fetchGitHubHttpsText(url, headers, proxyEnv, Math.min(timeoutMs, 200)),
          errorCacheTtlMs: 1,
        }
      );

      // startCliUpdate fails cleanly and MUST release updateInFlight lock
      await assert.rejects(() => hangingUpdates.startCliUpdate(), /检查 CLI 远端最新版本失败/);
      assert.equal(hangingUpdates.isUpdating(), false);

      // checkUpdates fails cleanly and MUST release inFlightCheck so subsequent refresh attempts run fresh
      const connectsBeforeCheck = connectCount;
      const check1 = await hangingUpdates.checkUpdates(true);
      assert.ok(check1.cli.error?.includes('timeout'));
      assert.equal(hangingUpdates.isUpdating(), false);
      assert.ok(connectCount > connectsBeforeCheck);

      const connectsBeforeRetry = connectCount;
      const check2 = await hangingUpdates.checkUpdates(true);
      assert.ok(check2.cli.error?.includes('timeout'));
      assert.ok(connectCount > connectsBeforeRetry, 'inFlightCheck should have cleared so retry hits proxy again');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    for (const sock of openSockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test('R01-01: WorkspaceService Git status & diff enforce subdir boundaries, sensitive/rename filtering, and literal pathspecs', async () => {
  const execFileAsync = promisify(execFile);
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0101-'));
  const git = (args: string[], cwd = tmpRepo) =>
    execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });

  try {
    await git(['init']);
    await git(['config', 'user.name', 'Test User']);
    await git(['config', 'user.email', 'test@example.com']);

    const subDir = path.join(tmpRepo, 'packages', 'app');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'root-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'safe.txt'), 'sub-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'a.txt'), 'alpha-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Mutate outside.txt (outside subdir), safe.txt, a.txt, and tracked .env (both unstaged & staged)
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'root-v2-leak\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'safe.txt'), 'sub-v2-visible\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'a.txt'), 'alpha-v2\n', 'utf8');
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v2\n', 'utf8');
    await git(['add', 'packages/app/.env', 'outside.txt']);
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v3\n', 'utf8');

    const wsService = new WorkspaceService({
      agySettingsPath: path.join(tmpRepo, 'no-settings.json'),
      extraWorkspaces: [subDir],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    // 1. Status is scoped strictly to subDir and filters out .env and outside.txt
    const st = await wsService.getGitStatus(subDir);
    assert.equal(st.isRepo, true);
    const statusPaths = st.files.map((f) => f.path);
    assert.ok(statusPaths.includes('safe.txt'));
    assert.ok(statusPaths.includes('a.txt'));
    assert.ok(!statusPaths.some((p) => p.includes('outside.txt')));
    assert.ok(!statusPaths.some((p) => p.includes('.env')));

    // 2. Aggregate diff includes safe.txt/a.txt and NEVER leaks .env (staged or unstaged) or outside.txt
    const agg = await wsService.getGitDiff(subDir);
    assert.ok(agg.diff.includes('sub-v2-visible'));
    assert.ok(!agg.diff.includes('super_secret'));
    assert.ok(!agg.diff.includes('root-v2-leak'));
    assert.ok(!agg.stagedDiff.includes('super_secret'));
    assert.ok(!agg.stagedDiff.includes('root-v2-leak'));

    // 3. Literal pathspec: glob-like filename "[a-z].txt" must NOT match a.txt
    const globDiff = await wsService.getGitDiff(subDir, '[a-z].txt');
    assert.equal(globDiff.diff, '');
    assert.equal(globDiff.stagedDiff, '');

    // 4. Staged rename `.env -> renamed.txt` must NOT leak .env content in aggregate OR single-file diff
    await git(['checkout', 'HEAD', '--', 'packages/app/.env']);
    await git(['mv', 'packages/app/.env', 'packages/app/renamed.txt']);
    const afterRenameAgg = await wsService.getGitDiff(subDir);
    assert.ok(!afterRenameAgg.stagedDiff.includes('super_secret'));
    await assert.rejects(() => wsService.getGitDiff(subDir, 'renamed.txt'), /禁止查看敏感文件差异/);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('R01-02: SessionManager enforces current workspace trust on cached reads/subscriptions/mutations and rejects spoofed cold cwd', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0102-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });

  try {
    let trustedDirs = [wsA, wsB];
    const norm = (p: string) => normalizeWorkspacePath(p);
    const fakeWorkspaces = {
      listTrusted: () =>
        trustedDirs.map((p, i) => ({
          id: `w-${i}`,
          name: path.basename(p),
          path: p,
          normalizedPath: norm(p),
          exists: true,
          source: 'env' as const,
        })),
      assertTrusted: (raw: string) => {
        const found = fakeWorkspaces.listTrusted().find((w) => w.normalizedPath === norm(raw));
        if (!found) {
          throw new Error(`Workspace is not in trustedWorkspaces allowlist: ${raw}`);
        }
        return found;
      },
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 'sess-a', cwd: wsA, title: 'A' },
              { sessionId: 'sess-untrusted', cwd: wsB, title: 'B' },
            ],
          };
        }
        if (method === 'session/new') {
          return { sessionId: 'sess-a', configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        return {};
      },
    });

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    await mgr.createSession(wsA);

    const sentFrames: string[] = [];
    const fakeSocket = {
      readyState: 1,
      OPEN: 1,
      send: (data: string) => sentFrames.push(data),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-a');
    assert.equal(sentFrames.length, 1);

    // Revoke wsA & wsB (keep only wsA for cold spoof check first, then revoke wsA!)
    trustedDirs = [wsA];
    // Cold load of sess-untrusted (belongs to wsB in ACP session/list) with spoofed trusted cwd=wsA MUST fail!
    await assert.rejects(() => mgr.loadOrGetSession('sess-untrusted', wsA), /workspace mismatch/i);

    // Now revoke wsA too: cached sess-a reads, subscriptions, and prompts MUST all fail & detach subscriber!
    trustedDirs = [];
    await assert.rejects(() => mgr.loadOrGetSession('sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.subscribe(fakeSocket, 'sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.acceptAndStartPrompt('sess-a', 'hello'), /not in trustedWorkspaces/);
    assert.equal(mgr.getCachedSnapshot('sess-a'), null);
    assert.ok(sentFrames.some((f) => f.includes('no longer in trustedWorkspaces')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-03 & R01-04: AuthService persists sessionEpoch across restarts and evaluateCliPermission scans all deny rules despite parse errors', async () => {
  // R01-03: Persisted epochFile keeps revoked cookies invalid across restarts
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0103-'));
  try {
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    const token = 'strong-persistent-token-123456';
    const auth1 = new AuthService(token, 'loopback', { epochFile });
    const cookie1 = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(cookie1), true);

    auth1.revokeAllSessions();
    assert.equal(auth1.verifySessionCookieValue(cookie1), false);

    // Simulate server restart with same AUTH_TOKEN & epochFile
    const auth2 = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2.verifySessionCookieValue(cookie1), false);
    const cookie2 = auth2.createSessionCookieValue();
    assert.equal(auth2.verifySessionCookieValue(cookie2), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // R01-04: Unparseable deny rule BEFORE a valid matching deny rule MUST NOT downgrade deny -> ask
  const denyDecision = evaluateCliPermission(
    {
      sessionCwd: 'D:\\Projects\\Demo\\repo',
      platform: 'win32',
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /tmp/x' },
    },
    {
      allow: ['command(*)'],
      deny: ['command(regex:\\p{L}+)', 'command(rm *)'],
      ask: [],
    }
  );
  assert.equal(denyDecision.action, 'deny');
  assert.equal(denyDecision.matchedRule, 'command(rm *)');

  // When NO valid deny rule matches, the unparseable deny rule still disables auto-allow (ask)
  const askFallback = evaluateCliPermission(
    {
      sessionCwd: 'D:\\Projects\\Demo\\repo',
      platform: 'win32',
      kind: 'execute',
      rawInput: { CommandLine: 'echo safe' },
    },
    {
      allow: ['command(*)'],
      deny: ['command(regex:\\p{L}+)', 'command(rm *)'],
      ask: [],
    }
  );
  assert.equal(askFallback.action, 'ask');
  assert.match(askFallback.reason, /Unparseable deny rule/);
});

test('R01-06, R01-08 & R01-10: Prompt idempotency deduplicates retries, stateVersion increments monotonically, and missing attachments fail atomically', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0106-'));
  const attachments = new AttachmentStore();
  try {
    let promptCalls = 0;
    let releasePrompt: (() => void) | null = null;
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-idem', configOptions: [] };
        if (method === 'session/prompt') {
          promptCalls += 1;
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    await mgr.createSession(tmpDir);

    // R01-10: One valid attachment + one missing attachment MUST fail atomically (zero ACP prompt calls)
    const validAtt = await attachments.saveBuffer(Buffer.from('hello world'), 'note.txt', 'text/plain');
    await assert.rejects(
      () => mgr.acceptAndStartPrompt('sess-idem', 'with files', [], [validAtt.attachmentId, 'att_missing_12345']),
      /以下附件已失效或无法读取/
    );
    assert.equal(promptCalls, 0);

    // R01-06 & R01-08: Same clientMessageId returns identical message.id & stateVersion without invoking ACP twice
    const ack1 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    const ack2 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    assert.equal(promptCalls, 1);
    assert.equal(ack2.message.id, ack1.message.id);
    assert.equal(ack2.stateVersion, ack1.stateVersion);
    assert.equal(ack1.stateVersion, 1);

    // Finish first turn -> stateVersion advances to 2; new clientMessageId launches second prompt at stateVersion 3
    (releasePrompt as unknown as () => void)();
    await ack1.completion;
    assert.equal(mgr.getCachedSnapshot('sess-idem')?.stateVersion, 2);

    const ack3 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [], tmpDir, undefined, 'cm_retry_key_002');
    assert.equal(promptCalls, 2);
    assert.notEqual(ack3.message.id, ack1.message.id);
    assert.equal(ack3.stateVersion, 3);
    (releasePrompt as unknown as () => void)();
    await ack3.completion;
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-07, R01-09 & R01-11: Manual sync clears ACP registration on close, async subscribe respects unsubscribe, and idle eviction closes ACP sessions', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0107-'));
  try {
    let failNextLoad = false;
    let loadCalls = 0;
    const closedIds: string[] = [];
    let delayLoadResolve: (() => void) | null = null;
    let delayLoadSessionId = '';

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-active', cwd: tmpDir, title: 'Active' },
              { sessionId: 's-sync', cwd: tmpDir, title: 'Sync' },
              { sessionId: 's-sub-race', cwd: tmpDir, title: 'Race' },
              { sessionId: 's-evict-1', cwd: tmpDir, title: 'E1' },
              { sessionId: 's-evict-2', cwd: tmpDir, title: 'E2' },
              { sessionId: 's-evict-3', cwd: tmpDir, title: 'E3' },
            ],
          };
        }
        if (method === 'session/close') {
          closedIds.push(String(params.sessionId));
          return {};
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (delayLoadSessionId && params.sessionId === delayLoadSessionId) {
            await new Promise<void>((resolve) => {
              delayLoadResolve = resolve;
            });
          }
          if (failNextLoad) {
            failNextLoad = false;
            throw new Error('simulated reload failure');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/prompt') {
          if (params.sessionId === 's-active') {
            return new Promise(() => {}); // Keep s-active running so reload takes session/close path instead of recycle
          }
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      maxIdleSessions: 2,
    });

    // R01-07: Load s-active (keep running) and s-sync, then forceReload s-sync where close succeeds & load fails
    await mgr.loadOrGetSession('s-active', tmpDir);
    await mgr.acceptAndStartPrompt('s-active', 'stay busy');
    await mgr.loadOrGetSession('s-sync', tmpDir);
    const loadsBeforeSync = loadCalls;
    failNextLoad = true;
    await assert.rejects(() => mgr.loadOrGetSession('s-sync', tmpDir, true), /simulated reload failure/);
    assert.ok(closedIds.includes('s-sync'));
    assert.equal(loadCalls, loadsBeforeSync + 1);

    // Next prompt on s-sync MUST re-mount via session/load because loadedInCurrentAcp was cleared on close!
    await mgr.sendPrompt('s-sync', 'after failed reload');
    assert.equal(loadCalls, loadsBeforeSync + 2);

    // R01-09: Unsubscribing while async subscribe is awaiting session/load MUST suppress snapshot & subscription
    const raceFrames: string[] = [];
    const raceSocket = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => raceFrames.push(d),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(raceSocket);
    delayLoadSessionId = 's-sub-race';
    const subPromise = mgr.subscribe(raceSocket, 's-sub-race');
    await new Promise((r) => setTimeout(r, 15));
    mgr.unsubscribe(raceSocket, 's-sub-race');
    delayLoadSessionId = '';
    assert.ok(delayLoadResolve);
    (delayLoadResolve as unknown as () => void)();
    await subPromise;
    assert.equal(raceFrames.length, 0);

    // R01-11: Exceeding maxIdleSessions=2 evicts idle session AND invokes ACP session/close
    closedIds.length = 0;
    await mgr.loadOrGetSession('s-evict-1', tmpDir);
    await mgr.loadOrGetSession('s-evict-2', tmpDir);
    await mgr.loadOrGetSession('s-evict-3', tmpDir);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(closedIds.length >= 1, `Expected evicted idle sessions to call ACP session/close, got ${closedIds.join(',')}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-12 & R01-13: CliBridge drains/blocks subprocesses during CLI maintenance and separates Credits cache from passive usage refreshes', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // R01-13: Passive refresh (includeCredits=false) populates quota only; immediate explicit getUsage(true, true)
  // reuses quota (no second /usage call) AND fetches /credits!
  const cmdCalls: string[] = [];
  (cli as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = async (cmd: string) => {
    cmdCalls.push(cmd);
    if (cmd === 'usage') {
      return {
        command: 'usage',
        status: 'SUCCESS',
        response: 'ok',
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [{ id: 'gemini-5h', name: '5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }],
            },
          ],
        },
      };
    }
    if (cmd === 'credits') {
      return {
        command: 'credits',
        status: 'SUCCESS',
        response: 'ok',
        data: { remaining_credits: 1250 },
      };
    }
    return { command: cmd, status: 'SUCCESS', response: 'ok' };
  };

  const passive = await cli.refreshUsageIfStale();
  assert.ok(passive);
  assert.equal(passive.credits, undefined);
  assert.deepEqual(cmdCalls, ['usage']);

  const explicit = await cli.getUsage(true, true);
  assert.deepEqual(cmdCalls, ['usage', 'credits']);
  assert.equal(explicit.credits?.remaining, 1250);
  assert.equal(explicit.gemini5h?.remainingPercent, 90);

  // R01-12: Maintenance block rejects new execAgy calls and waitForIdle waits for in-flight CLI query
  let resolveSlowSize: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = () =>
    new Promise<string>((resolve) => {
      resolveSlowSize = resolve;
    });
  const slowQuery = cli.getConversationSizes(true);
  cli.setMaintenanceBlocked(true);
  assert.equal(await cli.waitForIdle(30), false);
  (resolveSlowSize as unknown as (v: string) => void)('');
  await slowQuery;
  assert.equal(await cli.waitForIdle(200), true);
  cli.setMaintenanceBlocked(false);
});

test('R14-01, R14-04 & R14-05: monotonic stateVersion across eviction, evicted idempotency trust guard, no-credits cooldown, and missing server dist guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r14-'));
  try {
    // 1. R14-01 & R14-05a: Session stateVersion never regresses after idle eviction,
    //    and evicted idempotency hits STILL enforce current workspace trust!
    let trusted = true;
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () =>
        trusted
          ? [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }]
          : [],
      assertTrusted: (raw: string) => {
        if (!trusted || normalizeWorkspacePath(raw) !== norm) {
          throw new Error(`Workspace is not in trustedWorkspaces allowlist: ${raw}`);
        }
        return { id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const };
      },
    };
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-v1', cwd: tmpDir, title: 'S1' },
              { sessionId: 's-v2', cwd: tmpDir, title: 'S2' },
            ],
          };
        }
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        return {};
      },
    });
    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      maxIdleSessions: 1,
    });

    await mgr.loadOrGetSession('s-v1', tmpDir);
    const ack = await mgr.acceptAndStartPrompt('s-v1', 'hello', [], [], tmpDir, undefined, 'cm_r14_evict_01');
    await ack.completion;
    const verBeforeEvict = mgr.getCachedSnapshot('s-v1')?.stateVersion ?? 0;
    assert.ok(verBeforeEvict >= 2);

    // Loading s-v2 evicts idle s-v1 (maxIdleSessions = 1)
    await mgr.loadOrGetSession('s-v2', tmpDir);
    assert.equal(mgr.getCachedSnapshot('s-v1'), null);

    // Reloading s-v1 MUST continue monotonically above verBeforeEvict (never regress to 0!)
    const reloadedSnap = await mgr.loadOrGetSession('s-v1', tmpDir);
    assert.ok(
      (reloadedSnap.stateVersion ?? 0) > verBeforeEvict,
      `Expected reloaded stateVersion > ${verBeforeEvict}, got ${reloadedSnap.stateVersion}`
    );

    // Evict s-v1 again, revoke workspace trust, and retry with cached clientMessageId -> MUST reject!
    await mgr.loadOrGetSession('s-v2', tmpDir);
    assert.equal(mgr.getCachedSnapshot('s-v1'), null);
    trusted = false;
    await assert.rejects(
      () => mgr.acceptAndStartPrompt('s-v1', 'hello', [], [], tmpDir, undefined, 'cm_r14_evict_01'),
      /not in trustedWorkspaces/
    );

    // 2. R14-04: CliBridge.ensureCredits caches `undefined` (no-Credits account) & short error backoff
    const cfg = {
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
      proxySummary: 'none',
    } as unknown as ServerConfig;
    const cliNoCredits = new CliBridge(cfg);
    let creditsCalls = 0;
    let failCredits = false;
    (cliNoCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = async (
      cmd: string
    ) => {
      if (cmd === 'usage') {
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: { groups: [{ name: 'Gemini', buckets: [] }] },
        };
      }
      if (cmd === 'credits') {
        creditsCalls += 1;
        if (failCredits) {
          return { command: 'credits', status: 'ERROR', response: '', error: 'upstream 503' };
        }
        return { command: 'credits', status: 'SUCCESS', response: 'none', data: {} };
      }
      return { command: cmd, status: 'SUCCESS', response: 'ok' };
    };

    // Passive refresh populates usage only; first explicit refresh calls credits once and caches undefined
    await cliNoCredits.refreshUsageIfStale();
    assert.equal(creditsCalls, 0);
    const u1 = await cliNoCredits.getUsage(true, true);
    assert.equal(u1.credits, undefined);
    assert.equal(creditsCalls, 1);
    // Second explicit refresh within 60s cooldown MUST NOT re-spawn /credits!
    await cliNoCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);

    // Error backoff on /credits prevents rapid hammering
    const cliErrCredits = new CliBridge(cfg);
    creditsCalls = 0;
    failCredits = true;
    (cliErrCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = (
      cliNoCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }
    ).executeInfoCommand;
    await cliErrCredits.refreshUsageIfStale();
    await cliErrCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);
    await cliErrCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);

    // 3. R14-05b: UpdateService aborts staging swap when dist/server/server/index.js existed before but is missing in staging
    const updRoot = path.join(tmpDir, 'upd');
    await fs.mkdir(path.join(updRoot, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(updRoot, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(updRoot, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(updRoot, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'server', 'server', 'index.js'), 'export const oldSrv = true;\n', 'utf8');

    const incompleteBuildRunner: CommandRunner = async (command, args, options) => {
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'aaa1111222233334444555566667777888899990\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: 'bbb2222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short') return { stdout: 'aaa1111\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        if (sub === 'worktree' && args[1] === 'add') {
          await fs.mkdir(args[3], { recursive: true });
          await fs.writeFile(path.join(args[3], 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(path.join(args[3], 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (sub === 'worktree' && args[1] === 'remove') {
          await fs.rm(args[3], { recursive: true, force: true });
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        // Deliberately write client index.html ONLY (omit dist/server/server/index.js!)
        const cwdDir = options.cwd || updRoot;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new</html>', 'utf8');
        return { stdout: 'partial build\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const upd = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: updRoot,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: incompleteBuildRunner }
    );

    await upd.startWebuiUpdate();
    for (let i = 0; i < 60 && upd.getUpdateStatus().state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const finalStatus = upd.getUpdateStatus();
    assert.equal(finalStatus.state, 'failed');
    assert.equal(finalStatus.rolledBack, true);
    assert.match(finalStatus.error || '', /dist\/server\/server\/index\.js/);
    assert.equal(
      await fs.readFile(path.join(updRoot, 'dist', 'server', 'server', 'index.js'), 'utf8'),
      'export const oldSrv = true;\n'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-01: WorkspaceService.getGitDiff scopes directory pathspecs safely and blocks cross-subdir renames', async () => {
  const execFileAsync = promisify(execFile);
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0801-'));
  const subDir = path.join(tmpRepo, 'packages', 'app');
  const nestedDir = path.join(subDir, 'nested');
  const git = (args: string[]) => execFileAsync('git', ['-C', tmpRepo, ...args], { windowsHide: true });

  try {
    await fs.mkdir(nestedDir, { recursive: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);

    await fs.writeFile(path.join(tmpRepo, 'outside.env'), 'OUTSIDE_SECRET=topsecret_outside\n', 'utf8');
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'outside-plain-v1\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, '.env'), 'NESTED_SECRET=topsecret_nested\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, 'safe.txt'), 'nested-safe-v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Modify both nested/safe.txt and nested/.env (unstaged + staged)
    await fs.writeFile(path.join(nestedDir, 'safe.txt'), 'nested-safe-v2\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, '.env'), 'NESTED_SECRET=leaked_via_dir_diff\n', 'utf8');

    const settingsPath = path.join(tmpRepo, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [subDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    // 1. Directory target (`nested` and `.`) MUST reuse per-file filtering and NEVER leak nested/.env
    const dirDiff = await wsService.getGitDiff(subDir, 'nested');
    assert.ok(dirDiff.diff.includes('nested-safe-v2'));
    assert.ok(!dirDiff.diff.includes('leaked_via_dir_diff'));
    const dotDiff = await wsService.getGitDiff(subDir, '.');
    assert.ok(dotDiff.diff.includes('nested-safe-v2'));
    assert.ok(!dotDiff.diff.includes('leaked_via_dir_diff'));

    // 2. Cross-subdirectory renames from outside trusted subdir into subdir MUST be blocked on both aggregate & single-file
    await git(['mv', 'outside.env', 'packages/app/from-outside-env.txt']);
    await git(['mv', 'outside.txt', 'packages/app/from-outside-plain.txt']);
    const agg = await wsService.getGitDiff(subDir);
    assert.ok(!agg.stagedDiff.includes('topsecret_outside'));
    assert.ok(!agg.stagedDiff.includes('outside-plain-v1'));
    await assert.rejects(() => wsService.getGitDiff(subDir, 'from-outside-env.txt'), /禁止查看敏感文件差异/);
    await assert.rejects(() => wsService.getGitDiff(subDir, 'from-outside-plain.txt'), /禁止查看越界来源文件差异/);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('R08-02 & R08-03: Trust revocation isolates background streams/ACP requests while allowing cancelTurn; AuthService handles corrupted/unwritable epoch safely', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0802-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const settingsPath = path.join(tmpDir, 'settings.json');

  try {
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        trustedWorkspaces: [wsA, wsB],
        permissions: { allow: ['write_file(*)'] },
      }),
      'utf8'
    );

    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsB,
    } as unknown as ServerConfig);

    const acpEmitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const cancelCalls: string[] = [];
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-r0802', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return {};
        }
        return {};
      },
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') cancelCalls.push(String(params.sessionId || ''));
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, wsService, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    await mgr.createSession(wsA);

    const wsMsgs: Array<Record<string, unknown>> = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        wsMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-r0802', true);

    const started = await mgr.acceptAndStartPrompt('sess-r0802', 'run something');
    wsMsgs.length = 0;

    // Revoke workspace trust WHILE the turn is actively running!
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [wsB], permissions: { allow: ['write_file(*)'] } }),
      'utf8'
    );

    // 1. Streaming session/update MUST NOT leak delta to old subscriber; subscriber must be detached with error
    acpEmitter.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: 'sess-r0802',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'secret-delta' } },
      },
    });
    assert.ok(!wsMsgs.some((m) => m.type === 'session_delta'));
    assert.ok(wsMsgs.some((m) => m.type === 'error'));
    wsMsgs.length = 0;

    // 2. ACP permission request MUST be cancelled immediately (NEVER auto-allowed via CLI rules or broadcast!)
    let permResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 91,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-r0802',
        toolCall: { toolCallId: 'tc-1', name: 'write_file', title: 'Write secret' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      respond: (v: unknown) => {
        permResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(permResp, { outcome: { outcome: 'cancelled' } });
    assert.ok(!wsMsgs.some((m) => m.type === 'permission_requested'));

    // 3. ACP elicitation/create MUST also be cancelled immediately without broadcasting
    let elicitResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 92,
      method: 'elicitation/create',
      params: { sessionId: 'sess-r0802', message: 'Confirm?' },
      respond: (v: unknown) => {
        elicitResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(elicitResp, { action: 'cancel' });
    assert.ok(!wsMsgs.some((m) => m.type === 'elicitation_requested'));

    // 4. cancelTurn MUST still succeed after revocation so users can safely stop the in-flight turn
    await mgr.cancelTurn('sess-r0802');
    assert.deepEqual(cancelCalls, ['sess-r0802']);
    (resolvePrompt as (() => void) | null)?.();
    await started.completion;

    // R08-03a + R09-01: Corrupted epoch file rotates signing key AND advances sessionEpoch high-water mark
    // so a subsequent logout + second restart can NEVER wrap back to epoch=2 and revive previously revoked cookies!
    const token = 'r0803-super-secret-token-1234';
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    const auth1 = new AuthService(token, 'loopback', { epochFile });
    const oldEpoch1Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch1Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 2
    const oldEpoch2Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 3 (revokes epoch=2 cookie)
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), false);

    // Corrupt epoch file and restart #1
    await fs.writeFile(epochFile, 'not-a-valid-epoch!!!\n', 'utf8');
    const auth2 = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2.verifySessionCookieValue(oldEpoch2Cookie), false);
    const freshCookie = auth2.createSessionCookieValue();
    assert.equal(auth2.verifySessionCookieValue(freshCookie), true);

    // Perform a normal logout on restart #1 (writes recovered high-water epoch to disk), then restart #2
    assert.equal(auth2.revokeAllSessions().persisted, true);
    const auth2AfterSecondRestart = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch2Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(freshCookie), false);
    const postRecoveryCookie = auth2AfterSecondRestart.createSessionCookieValue();
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(postRecoveryCookie), true);

    // R08-03b: Unwritable epochFile (directory path) returns persisted: false, rotates in-process key, and /api/auth/logout returns 500
    const badEpochDir = path.join(tmpDir, 'epoch-is-a-dir');
    await fs.mkdir(badEpochDir, { recursive: true });
    const auth3 = new AuthService(token, 'loopback', { epochFile: badEpochDir });
    const cookie3 = auth3.createSessionCookieValue();
    assert.equal(auth3.verifySessionCookieValue(cookie3), true);

    let wsDisconnected = 0;
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { projectRoot: tmpDir, trustProxy: 'loopback' } as unknown as ServerConfig,
        auth: auth3,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: wsService,
        sessions: mgr,
        disconnectAllSockets: () => {
          wsDisconnected += 1;
        },
      })
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = srv.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: `agy_webui_session=${cookie3}` },
      });
      assert.equal(res.status, 500);
      const body = (await res.json()) as { ok?: boolean; persisted?: boolean; error?: string };
      assert.equal(body.persisted, false);
      assert.match(body.error || '', /持久化/);
      assert.equal(wsDisconnected, 1);
      // In-process signing key rotated immediately even when disk persistence failed
      assert.equal(auth3.verifySessionCookieValue(cookie3), false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-04 & R08-11: UpdateService probes candidate via real Node --self-check, preserves backup until listen cleanup, and aborts CLI update when ACP fails to exit', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0804-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');

    let injectBrokenImport = true;
    let mergeCalls = 0;
    const realNodeProbeRunner: CommandRunner = async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        // Execute REAL Node for both `--check` and `--self-check`!
        const { stdout, stderr } = await execFileAsync(command, args, {
          cwd: options.cwd,
          env: options.env,
          timeout: options.timeoutMs,
          windowsHide: true,
        });
        return { stdout, stderr };
      }
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: '1111111222233334444555566667777888899990\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: '2222222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short') return { stdout: '2222222\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        if (sub === 'merge') {
          mergeCalls += 1;
          await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          return { stdout: 'Fast-forward\n', stderr: '' };
        }
        if (sub === 'worktree' && args[1] === 'add') {
          await fs.mkdir(args[3], { recursive: true });
          await fs.writeFile(path.join(args[3], 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0', type: 'module' }), 'utf8');
          await fs.writeFile(path.join(args[3], 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (sub === 'worktree' && args[1] === 'remove') {
          await fs.rm(args[3], { recursive: true, force: true });
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || tmpDir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new</html>', 'utf8');
        // Syntactically valid JS that passes `node --check`, but fails runtime ESM import during `--self-check`!
        const entryCode = injectBrokenImport
          ? "import './missing-runtime-dep.js';\nconsole.log('AGY_SELF_CHECK_OK 0.2.0');\n"
          : "if (process.argv.includes('--self-check')) { console.log('AGY_SELF_CHECK_OK 0.2.0'); process.exit(0); }\n";
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), entryCode, 'utf8');
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    let restartCalled = 0;
    let agyUpdateCalled = 0;
    let cliMaintBlocked = false;
    const cliMaintTransitions: boolean[] = [];
    let waitForIdleCalls = 0;
    const upd = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      {
        getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.21', stderrTail: [] }),
        async stopForMaintenance() {
          throw new Error('Failed to confirm old agy acp process (pid=99999) exited');
        },
        async resumeAfterMaintenance() {},
      } as unknown as AcpClient,
      {
        async getVersion() {
          return '1.5.21';
        },
        setMaintenanceBlocked(blocked: boolean) {
          cliMaintBlocked = blocked;
          cliMaintTransitions.push(blocked);
        },
        async waitForIdle() {
          waitForIdleCalls += 1;
          return true;
        },
        clearVersionCache() {},
      } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: async (cmd, args, opts) => {
          if (args[0] === 'update') {
            agyUpdateCalled += 1;
          }
          return realNodeProbeRunner(cmd, args, opts);
        },
        fetchRemote: async () => ({
          status: 200,
          body: JSON.stringify({
            tag_name: '1.5.22',
            html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.22',
            body: 'new cli',
          }),
        }),
        onRestart: () => {
          restartCalled += 1;
        },
        restartDelayMs: 10,
      }
    );

    // 1. Fault-injected missing runtime dependency: real `node --check` passes, real `--self-check` fails BEFORE swap!
    await upd.startWebuiUpdate();
    for (let i = 0; i < 80 && (upd.isUpdating() || upd.getUpdateStatus().state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const failedJob = upd.getUpdateStatus();
    assert.equal(failedJob.state, 'failed');
    assert.equal(failedJob.rolledBack, true);
    assert.match(failedJob.error || '', /ERR_MODULE_NOT_FOUND|missing-runtime-dep/);
    assert.equal(mergeCalls, 0);
    assert.equal(restartCalled, 0);
    assert.equal(await fs.readFile(path.join(tmpDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>old</html>');
    assert.equal(
      await fs
        .access(path.join(tmpDir, PENDING_UPDATE_MARKER_FILE))
        .then(() => true)
        .catch(() => false),
      false
    );

    // 2. R08-11: CLI update aborts cleanly BEFORE running `agy update` if ACP fails to confirm exit!
    await upd.startCliUpdate();
    for (let i = 0; i < 60 && (upd.isUpdating() || upd.getUpdateStatus().state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const cliFailed = upd.getUpdateStatus();
    assert.equal(cliFailed.state, 'failed');
    assert.equal(agyUpdateCalled, 0);
    assert.equal(waitForIdleCalls, 1);
    assert.ok(cliMaintTransitions.length >= 2);
    assert.equal(cliMaintTransitions[0], true);
    assert.equal(cliMaintTransitions[cliMaintTransitions.length - 1], false);
    assert.equal(cliMaintBlocked, false);
    assert.equal(upd.isUpdating(), false);
    assert.match(cliFailed.error || '', /pid=99999/);

    // 3. Valid candidate passes real `--self-check` -> swaps AND retains backup + pending marker until listen cleanup!
    injectBrokenImport = false;
    await upd.startWebuiUpdate();
    for (let i = 0; i < 80 && upd.getUpdateStatus().state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const okJob = upd.getUpdateStatus();
    assert.equal(okJob.state, 'restarting', `Unexpected failure: ${okJob.error || okJob.output}`);
    assert.equal(mergeCalls, 1);

    const markerPath = path.join(tmpDir, PENDING_UPDATE_MARKER_FILE);
    const marker = JSON.parse(await fs.readFile(markerPath, 'utf8')) as {
      backupDirName: string;
      prevHead: string;
    };
    assert.equal(marker.prevHead, '1111111222233334444555566667777888899990');
    const bakDir = path.join(tmpDir, marker.backupDirName);
    assert.equal(await fs.readFile(path.join(bakDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>old</html>');

    // Simulate new server binding HTTP listener -> cleans up backup and pending marker
    const cleanRes = cleanupCompletedSelfUpdateBackups(tmpDir);
    assert.equal(cleanRes.cleaned, true);
    assert.equal(cleanRes.backupDirName, marker.backupDirName);
    assert.equal(
      await fs
        .access(bakDir)
        .then(() => true)
        .catch(() => false),
      false
    );
    assert.equal(
      await fs
        .access(markerPath)
        .then(() => true)
        .catch(() => false),
      false
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-05, R08-06, R08-07 & R08-08: Long-running prompt idempotency, draft createSession idempotency, bootId stateVersion tracking, and cold-load barrier', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0805-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    const acpEmitter = new EventEmitter();
    let newCalls = 0;
    let loadCalls = 0;
    let promptCalls = 0;
    let resolveColdLoad: (() => void) | null = null;
    let resolveLongPrompt: (() => void) | null = null;
    const callOrder: string[] = [];

    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string, params: Record<string, unknown>) {
        callOrder.push(method);
        if (method === 'session/list') {
          return { sessions: [{ sessionId: 'sess-cold', cwd: tmpDir, title: 'Cold History' }] };
        }
        if (method === 'session/new') {
          newCalls += 1;
          return { sessionId: `sess-new-${newCalls}`, configOptions: [], modes: null };
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (params.sessionId === 'sess-cold') {
            await new Promise<void>((r) => {
              resolveColdLoad = r;
            });
          }
          return { sessionId: params.sessionId, configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          promptCalls += 1;
          if (params.sessionId === 'sess-new-1' && promptCalls === 1) {
            await new Promise<void>((r) => {
              resolveLongPrompt = r;
            });
          }
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
    });

    // R08-06: Draft createSession idempotency (concurrent + post-completion retry only calls session/new ONCE)
    const [c1, c2] = await Promise.all([
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
    ]);
    const c3 = await mgr.createSession(tmpDir, undefined, 'draft_req_0001');
    assert.equal(newCalls, 1);
    assert.equal(c1.sessionId, 'sess-new-1');
    assert.equal(c2.sessionId, 'sess-new-1');
    assert.equal(c3.sessionId, 'sess-new-1');

    // R08-05: Long-running active prompt stays protected past 15-min window until turn completes
    const p1 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    clockOffsetMs += 20 * 60 * 1000; // +20 min while turn is STILL running
    const p2 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p2.message.id, p1.message.id);

    (resolveLongPrompt as (() => void) | null)?.();
    await p1.completion;

    // Still deduplicated within 15 min AFTER completion, then expires cleanly after 16 min
    clockOffsetMs += 10 * 60 * 1000;
    const p3 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p3.message.id, p1.message.id);

    clockOffsetMs += 16 * 60 * 1000;
    const p4 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    await p4.completion;
    assert.equal(promptCalls, 2);
    assert.notEqual(p4.message.id, p1.message.id);

    // R08-08: Cold session load barrier prevents duplicate session/load when prompt & subscribe arrive mid-replay
    callOrder.length = 0;
    const coldLoadPromise = mgr.loadOrGetSession('sess-cold', tmpDir);
    // Wait until session/load is actually in-flight
    for (let i = 0; i < 40 && !resolveColdLoad; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(resolveColdLoad, 'cold session/load should be pending');

    const subMsgs: Array<Record<string, unknown>> = [];
    const subWs = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        subMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(subWs);

    const subPromise = mgr.subscribe(subWs, 'sess-cold', false);
    const promptDuringLoadPromise = mgr.acceptAndStartPrompt('sess-cold', 'after replay', [], [], tmpDir);

    // Release the single in-flight session/load
    (resolveColdLoad as (() => void))();
    await coldLoadPromise;
    await subPromise;
    const promptAck = await promptDuringLoadPromise;
    await promptAck.completion;

    assert.equal(loadCalls, 1);
    assert.deepEqual(
      callOrder.filter((m) => m === 'session/load' || m === 'session/prompt'),
      ['session/load', 'session/prompt']
    );
    assert.ok(subMsgs.some((m) => m.type === 'session_snapshot'));

    // R08-07: bootId-scoped stateVersion tracker ignores stale same-boot reloaded ACKs but resets on server restart
    const tracker = new SessionStateVersionTracker();
    tracker.syncBootId('boot-1');
    assert.equal(tracker.shouldApplyDelta('sess-1', 2), true);
    // Late/retried reloaded ACK with older version in SAME bootId must NOT regress running state
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-1'), false);
    assert.equal(tracker.getVersion('sess-1'), 2);
    // Server restarted with NEW bootId -> generation resets cleanly so version 1 applies
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-2'), true);
    assert.equal(tracker.getVersion('sess-1'), 1);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-09 & R08-10: AttachmentStore pins active turn disk-path files with 507 budget guard; CliBridge cold/warm Credits share 15s error backoff', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0809-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    // R08-09: Pin disk-path attachments during active turn & enforce 507 when pinned budget is full
    const store = new AttachmentStore(path.join(tmpDir, 'uploads'), { maxItems: 3, maxBytes: 1000 });
    const pinnedAtt = await store.saveBuffer(Buffer.alloc(300, 0x00), 'archive.bin', 'application/octet-stream');

    const acpEmitter = new EventEmitter();
    let resolveTurn: (() => void) | null = null;
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-pin', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolveTurn = r;
          });
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
      attachments: store,
    });
    await mgr.createSession(tmpDir);

    const turn = await mgr.acceptAndStartPrompt('sess-pin', 'analyze binary', [], [pinnedAtt.attachmentId], tmpDir);
    assert.equal(store.isPinned(pinnedAtt.attachmentId), true);

    // Flood store with 5 additional unpinned 300B files (exceeds both maxItems=3 and maxBytes=1000)
    for (let i = 0; i < 5; i++) {
      await store.saveBuffer(Buffer.alloc(300, i + 1), `flood-${i}.bin`, 'application/octet-stream');
    }
    // Pinned attachment MUST survive LRU eviction and remain readable on disk!
    assert.ok(store.get(pinnedAtt.attachmentId));
    assert.equal((await store.readBuffer(pinnedAtt.attachmentId))?.length, 300);

    // Uploading 800B while 300B is pinned (300 + 800 > 1000) MUST fail with HTTP 507 before writing!
    await assert.rejects(
      () => store.saveBuffer(Buffer.alloc(800, 0xaa), 'too-large-for-remaining.bin', 'application/octet-stream'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 507
    );

    // Finish turn -> attachment unpinned -> 800B upload now succeeds!
    (resolveTurn as (() => void) | null)?.();
    await turn.completion;
    assert.equal(store.isPinned(pinnedAtt.attachmentId), false);
    const afterRelease = await store.saveBuffer(Buffer.alloc(800, 0xbb), 'now-fits.bin', 'application/octet-stream');
    assert.equal(afterRelease.size, 800);
    store.dispose();

    // R08-10: Cold cache /usage success + /credits failure uses 15s error backoff (NOT 5-min normal TTL)
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);

    let usageCalls = 0;
    let creditsCalls = 0;
    (
      cli as unknown as {
        runInfoCommand: (cmd: string, force?: boolean) => Promise<{ command: string; status: string; response: string; data?: unknown; error?: string }>;
      }
    ).runInfoCommand = async (cmd: string) => {
      if (cmd === 'usage') {
        usageCalls += 1;
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: {
            groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'Gemini 5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }] }],
          },
        };
      }
      if (cmd === 'credits') {
        creditsCalls += 1;
        if (creditsCalls === 1) {
          return { command: 'credits', status: 'ERROR', response: '', error: 'temporary credits 503' };
        }
        return { command: 'credits', status: 'SUCCESS', response: 'ok', data: { remaining_credits: 420 } };
      }
      return { command: cmd, status: 'ERROR', response: '', error: 'unexpected' };
    };

    // Cold fetch: /usage succeeds, /credits fails transiently -> surfaces creditsError and backs off 15s
    const u1 = await cli.getUsage(false, true);
    assert.equal(usageCalls, 1);
    assert.equal(creditsCalls, 1);
    assert.equal(u1.credits, undefined);
    assert.match(u1.creditsError || '', /temporary credits 503/);

    // Within 15s error backoff -> does NOT hammer /credits
    clockOffsetMs += 5_000;
    const u2 = await cli.getUsage(true, true);
    assert.equal(creditsCalls, 1);
    assert.equal(u2.credits, undefined);
    assert.match(u2.creditsError || '', /temporary credits 503/);

    // After 16s -> error backoff expired -> retries /credits and recovers balance + clears creditsError!
    clockOffsetMs += 11_000;
    const u3 = await cli.getUsage(true, true);
    assert.equal(usageCalls, 1); // /usage still within 60s cooldown
    assert.equal(creditsCalls, 2);
    assert.equal(u3.credits?.remaining, 420);
    assert.equal(u3.creditsError, undefined);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R09-02: AcpClient.stopForMaintenance awaits escalated tree kill and throws when child exit cannot be confirmed', async () => {
  const { EventEmitter } = await import('node:events');

  const makeStubChild = (pid: number, onKill: (callIdx: number, signal?: string) => void) => {
    const emitter = new EventEmitter();
    let killCount = 0;
    const child = Object.assign(emitter, {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill(signal?: string) {
        killCount += 1;
        onKill(killCount, signal);
        return true;
      },
    });
    return child;
  };

  // Case 1: Stubborn child never exits and PID stays alive -> awaits forceKillTree, escalates kill, and throws!
  const client1 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events1: string[] = [];
  const stubbornChild = makeStubChild(424242, (idx) => {
    events1.push(`kill:${idx}`);
  });
  (client1 as unknown as { proc: unknown; connected: boolean }).proc = stubbornChild;
  (client1 as unknown as { connected: boolean }).connected = true;

  let pidChecked: number | null = null;
  await assert.rejects(
    () =>
      client1.stopForMaintenance({
        graceTimeoutMs: 25,
        forceKillTimeoutMs: 40,
        forceKillTree: async (pid) => {
          events1.push(`taskkill-start:${pid}`);
          await new Promise((r) => setTimeout(r, 20));
          events1.push(`taskkill-done:${pid}`);
        },
        isPidAlive: (pid) => {
          pidChecked = pid;
          return true;
        },
      }),
    /无法确认旧 agy acp 进程已完全退出/
  );
  assert.equal(pidChecked, 424242);
  if (process.platform === 'win32') {
    assert.deepEqual(events1, ['kill:1', 'taskkill-start:424242', 'taskkill-done:424242', 'kill:2']);
  } else {
    assert.deepEqual(events1, ['kill:1', 'kill:2']);
  }

  // Case 2: Child ignores graceful kill but exits during escalated kill -> resolves cleanly!
  const client2 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events2: string[] = [];
  const slowChild = makeStubChild(424243, (idx) => {
    events2.push(`kill:${idx}`);
    if (idx === 2) {
      slowChild.exitCode = 1;
      slowChild.emit('exit', 1, null);
    }
  });
  (client2 as unknown as { proc: unknown; connected: boolean }).proc = slowChild;
  (client2 as unknown as { connected: boolean }).connected = true;

  await client2.stopForMaintenance({
    graceTimeoutMs: 25,
    forceKillTimeoutMs: 80,
    forceKillTree: async (pid) => {
      events2.push(`taskkill:${pid}`);
    },
    isPidAlive: () => false,
  });
  if (process.platform === 'win32') {
    assert.deepEqual(events2, ['kill:1', 'taskkill:424243', 'kill:2']);
  } else {
    assert.deepEqual(events2, ['kill:1', 'kill:2']);
  }
});
