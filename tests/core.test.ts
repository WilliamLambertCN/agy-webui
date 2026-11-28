import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { buildElicitationContent } from '../client/lib/elicitation.js';
import { parseFileLinkHref } from '../client/lib/fileLinks.js';
import { AcpClient } from '../server/acp-client.js';
import { AuthService, parseCookies } from '../server/auth.js';
import { CliBridge, extractSettingsModelPrefs, parseAgyModelsOutput } from '../server/cli-bridge.js';
import {
  isWeakAuthToken,
  normalizeWorkspacePath,
  parseWindowsProxyServer,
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
  SessionManager,
  type ManagedSessionState,
} from '../server/session-manager.js';
import {
  isSensitiveFileName,
  isSensitiveFilePath,
  parseGitStatusPorcelain,
  WorkspaceService,
} from '../server/workspace-service.js';
import { parseClientWsMessage, validateWsOrigin } from '../server/ws-guard.js';

function makeEmptyManagedState(overrides: Partial<ManagedSessionState> = {}): ManagedSessionState {
  return {
    sessionId: 'sess-1',
    cwd: 'D:\\demo',
    title: 'New',
    isRunning: true,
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

  const ok = mgr.respondElicitation('sess-elicit-1', reqId, 'accept', { q1: '1' });
  assert.equal(ok, true);
  assert.deepEqual(repliedPayload, { action: 'accept', content: { q1: '1' } });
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
