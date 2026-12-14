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
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer, loadConfigFromFile } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { api, ApiError } from '../client/lib/api.js';
import { resolveNextChatPinnedState, resolvePrependScrollAction } from '../client/lib/chatScroll.js';
import { computeCtrlLeftAcrossNewline } from '../client/lib/composerKeys.js';
import { buildElicitationContent } from '../client/lib/elicitation.js';
import { formatToolCardTitle, parseFileLinkHref, parseImageLinkHref, toDisplayRelativePath } from '../client/lib/fileLinks.js';
import {
  computeNextQuotaTimerDelayMs,
  formatDuration,
  formatFullLocalTime,
  formatLiveDuration,
  formatMessageTime,
  formatResetCountdown,
  resolveDisplayUsage,
} from '../client/lib/format.js';
import { applyDeltaToSnapshot } from '../client/lib/session-delta.js';
import type { AcpClient } from '../server/acp-client.js';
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
import type { CliBridge } from '../server/cli-bridge.js';
import { acceptsGzip, createJsonGzipMiddleware } from '../server/compression.js';
import {
  applyContextLimitToUsage,
  isWeakAuthToken,
  normalizeModelContextKey,
  normalizeWorkspacePath,
  parseWindowsProxyServer,
  readWebuiSettingsFile,
  resolveEffectiveContextLimit,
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
import { SessionManager } from '../server/session-manager.js';
import {
  hashPromptText,
  TURN_METRICS_FILE_NAME,
  TurnMetricsStore,
} from '../server/turn-metrics-store.js';
import {
  isSensitiveFileName,
  isSensitiveFilePath,
  parseGitStatusPorcelain,
  WorkspaceError,
  WorkspaceService,
} from '../server/workspace-service.js';
import { makeMetricsChatFixture } from './helpers.js';
import type { SessionSnapshot } from '../shared/protocol.js';
import {
  createWsSessionGuard,
  parseClientWsMessage,
  validateCookieWriteOrigin,
  validateWsOrigin,
} from '../server/ws-guard.js';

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
  const otherDeviceCookie = auth.createSessionCookieValue(now);
  assert.notEqual(cookie, otherDeviceCookie, 'Each login must mint a unique per-device session cookie');
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), true);
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), true);
  assert.equal(auth.verifySessionCookieValue(`${cookie}tampered`, now + 60_000), false);
  // Expired after 31 days
  assert.equal(auth.verifySessionCookieValue(cookie, now + 31 * 86_400_000), false);

  // Per-device session revocation invalidates ONLY the target sid while keeping other devices active
  const deviceSid = cookie.split('.')[3];
  assert.equal(auth.revokeSession(deviceSid), true);
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), false);
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), true);

  // Server-side epoch revocation invalidates ALL remaining cookies immediately (R13)
  auth.revokeAllSessions();
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), false);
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

test('R05 & R15: isWeakAuthToken detects short/common tokens and resolveProjectRoot finds agy-webui root', async () => {
  assert.equal(isWeakAuthToken('admin123'), true);
  assert.equal(isWeakAuthToken('12345678901'), true);
  assert.equal(isWeakAuthToken('password123'), true);
  assert.equal(isWeakAuthToken('xK9_pQ2mN8vL4rT7zW1cB5yF'), false);

  const root = resolveProjectRoot();
  const expectedRoot = path.resolve(import.meta.dirname, '..');
  assert.equal(path.resolve(root), expectedRoot);
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { name?: string };
  assert.equal(pkg.name, 'agy-webui');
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

test('parseImageLinkHref resolves local image links without treating web URLs as filesystem paths', () => {
  assert.equal(parseImageLinkHref('file:///D:/Work/%E6%88%AA%E5%9B%BE%20%231.JPG')?.path, 'D:/Work/截图 #1.JPG');
  assert.deepEqual(parseImageLinkHref('assets/poster%20one.jpg', undefined, 'D:/Work'), {
    path: 'assets/poster one.jpg', cwd: 'D:/Work',
  });
  assert.equal(parseImageLinkHref('../assets/photo.png', '/repo/docs/readme.md', '/repo')?.path, '/repo/assets/photo.png');
  assert.equal(parseImageLinkHref('D:/Work/photo.PNG', undefined, 'D:/Work')?.path, 'D:/Work/photo.PNG');
  for (const url of ['https://example.org/a.png', '//example.org/a.png', 'javascript:a.png', 'file:///tmp/movie.mp4', '#a.png', './a.svg']) {
    assert.equal(parseImageLinkHref(url, undefined, '/repo'), null, url);
  }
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

test('R2-03: POST /api/auth/logout supports isolated per-device revocation (default/current) and global revocation (all)', async () => {
  const auth = new AuthService('strong-test-token-9876543210');
  const disconnectedSessionIds: string[] = [];
  let disconnectedAllCount = 0;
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
      disconnectSessionSockets: (sid: string) => {
        disconnectedSessionIds.push(sid);
      },
      disconnectAllSockets: () => {
        disconnectedAllCount += 1;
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

    const loginDevice = async () => {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'strong-test-token-9876543210' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const cookiePair = setCookie.split(';')[0];
      assert.ok(cookiePair.startsWith('agy_webui_session='));
      const rawVal = cookiePair.slice('agy_webui_session='.length);
      return { cookiePair, sid: rawVal.split('.')[3] };
    };

    const devA = await loginDevice();
    const devB = await loginDevice();
    assert.notEqual(devA.sid, devB.sid);

    // Both devices authenticate cleanly
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 200);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 200);

    // Invalid scope fails closed with 400 without revoking either device
    const badScopeRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devA.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'everywhere' }),
    });
    assert.equal(badScopeRes.status, 400);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 200);

    // Default / scope:'current' logout on Device A revokes ONLY Device A's cookie & WS, leaving Device B alive!
    const logoutARes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devA.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'current' }),
    });
    assert.equal(logoutARes.status, 200);
    assert.deepEqual(disconnectedSessionIds, [devA.sid]);
    assert.equal(disconnectedAllCount, 0);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 200);

    // Global logout (scope:'all') from Device C revokes BOTH Device B and Device C and disconnects all WS
    const devC = await loginDevice();
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devC.cookiePair } })).status, 200);
    const logoutAllRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devC.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(logoutAllRes.status, 200);
    assert.equal(disconnectedAllCount, 1);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devC.cookiePair } })).status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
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

test('R11-01 & R11-04: Per-startup random signing key prevents post-restart cookie revival; Git diff overrides local diff.relative/diff.renames config', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1101-'));
  try {
    // R11-01: Even if disk still holds the old valid epoch file after a failed logout write,
    // restarting AuthService with the same AUTH_TOKEN + old epoch file MUST reject all pre-restart cookies!
    const token = 'r1101-strong-token-123456';
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    await fs.writeFile(epochFile, '1\n', 'utf8');
    const authBeforeRestart = new AuthService(token, 'loopback', { epochFile });
    const oldCookie = authBeforeRestart.createSessionCookieValue();
    assert.equal(authBeforeRestart.verifySessionCookieValue(oldCookie), true);

    // Simulate logout write failing while disk remains unchanged at `1\n`, then process restarts
    const authAfterRestart = new AuthService(token, 'loopback', { epochFile });
    assert.equal(authAfterRestart.verifySessionCookieValue(oldCookie), false);

    // R11-04: Repo-local `diff.relative=true` & `diff.renames=false` MUST NOT break diff visibility or rename blocking
    const repoDir = path.join(tmpDir, 'repo');
    const subDir = path.join(repoDir, 'packages', 'app');
    const git = (args: string[]) => execFileAsync('git', ['-C', repoDir, ...args], { windowsHide: true });
    await fs.mkdir(subDir, { recursive: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, 'outside.env'), 'SECRET_FROM_OUTSIDE=leaked_value\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'visible.txt'), 'line-v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Deliberately poison repo-local diff settings!
    await git(['config', 'diff.relative', 'true']);
    await git(['config', 'diff.renames', 'false']);

    await fs.writeFile(path.join(subDir, 'visible.txt'), 'line-v2-visible\n', 'utf8');
    await git(['mv', 'outside.env', 'packages/app/sneaky-rename.txt']);

    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [subDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    const diffRes = await wsService.getGitDiff(subDir);
    assert.ok(diffRes.diff.includes('line-v2-visible'), 'diff.relative=true must not hide valid subdir changes');
    assert.ok(!diffRes.stagedDiff.includes('leaked_value'), 'diff.renames=false must not bypass rename source check');
    await assert.rejects(() => wsService.getGitDiff(subDir, 'sneaky-rename.txt'), /禁止查看敏感文件差异/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R22-02: WorkspaceService.readFilePreview slices by actual bytesRead on concurrent truncation and still rejects real NUL binaries', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2202-'));
  const origOpen = fs.open;
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const logFile = path.join(wsDir, 'live.log');
    const binFile = path.join(wsDir, 'raw.bin');
    await fs.writeFile(logFile, 'abc', 'utf8');
    await fs.writeFile(binFile, Buffer.from([0x61, 0x00, 0x62]));

    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    // Simulate file shrinking between handle.stat() (reported 600 KB) and handle.read() (actual 3 ASCII bytes)
    const mutableFs = fs as unknown as { open: typeof fs.open };
    mutableFs.open = (async (filePath: Parameters<typeof fs.open>[0], flags?: Parameters<typeof fs.open>[1], mode?: Parameters<typeof fs.open>[2]) => {
      const handle = await origOpen(filePath, flags, mode);
      if (String(filePath).endsWith('live.log')) {
        const origHandleStat = handle.stat.bind(handle);
        handle.stat = (async () => {
          const st = await origHandleStat();
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 600 * 1024 });
        }) as typeof handle.stat;
      }
      return handle;
    }) as typeof fs.open;

    const preview = await wsService.readFilePreview(logFile, wsDir);
    assert.equal(preview.content, 'abc');
    assert.equal(preview.truncated, false);
    assert.equal(preview.totalLines, 1);

    await assert.rejects(
      () => wsService.readFilePreview(binFile, wsDir),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 415
    );
  } finally {
    (fs as unknown as { open: typeof fs.open }).open = origOpen;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('tool cards shorten known names and preserve unknown names, status, target, and duration', async () => {
  const { ChatArea } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
  const cases = [
    ['read_file', 'read'],
    ['run_command', 'run'],
    ['write_file', 'write'],
    ['edit_file', 'edit'],
    ['view_file', 'view'],
    ['delete_file', 'delete'],
    ['replace_file_content', 'replace'],
    ['multi_replace_file_content', 'multi_replace'],
    ['view_file_outline', 'outline'],
    ['view_code_item', 'view_code'],
    ['list_dir', 'list'],
    ['find_by_name', 'find'],
    ['grep_search', 'grep'],
    ['custom_tool', 'custom_tool'],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
  ];
  const session: SessionSnapshot = {
    sessionId: 'fixture-session', cwd: '/fixture', title: 'fixture', isRunning: false,
    usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
    messages: [{
      id: 'assistant', role: 'assistant', blocks: cases.map(([name], index) => ({
        id: `block-${index}`, kind: 'tool', tool: {
          toolCallId: `tool-${index}`, name,
          title: name === 'run_command' ? 'npm test' : 'File /fixture/src/app.ts',
          kind: name === 'run_command' ? 'execute' : 'read',
          status: index === 1 ? 'failed' : index === 3 ? 'in_progress' : 'completed',
          durationMs: 3000, rawInput: { path: '/fixture/src/app.ts' }, rawOutput: 'fixture output',
        },
      })),
    }],
  };
  const noop = () => {};
  const html = renderToStaticMarkup(createElement(ChatArea, {
    session, sessionLoading: false, loadingOlderMessages: false, clockOffsetMs: 0,
    selectedWorkspaceName: 'fixture', recentSessions: [], onFocusComposer: noop, onOpenSession: noop,
    onLoadOlderMessages: noop, onOpenFile: noop, onPreviewImage: noop,
  }));
  const headers = [...html.matchAll(/<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?<\/button>/g)].map(([button]) => button);
  assert.equal(headers.length, cases.length);
  for (const [index, [name, label]] of cases.entries()) {
    assert.match(headers[index], new RegExp(`title="${name}"`));
    assert.match(headers[index], new RegExp(`>${label}</span>`));
    assert.doesNotMatch(headers[index], /lucide-terminal/);
    assert.match(headers[index], /lucide-chevron-right/);
  }
  assert.match(headers[0], /lucide-circle-check/);
  assert.match(headers[0], /src\/app\.ts/);
  assert.match(headers[0], />3s</);
  assert.match(headers[1], /lucide-circle-x/);
  assert.match(headers[1], /npm test/);
  assert.match(headers[3], /lucide-loader/);
  assert.doesNotMatch(html, /fixture output/);
});

test('ACP request statistics render once per response, not once per text block', async () => {
  const { ChatArea } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
  const noop = () => {};
  const session = makeMetricsChatFixture();
  const render = () => renderToStaticMarkup(createElement(ChatArea, {
    session, sessionLoading: false, loadingOlderMessages: false, clockOffsetMs: 0,
    selectedWorkspaceName: 'fixture', recentSessions: [], onFocusComposer: noop, onOpenSession: noop,
    onLoadOlderMessages: noop, onOpenFile: noop, onPreviewImage: noop,
  }));
  const html = render();
  const progress = html.indexOf('进度消息。');
  const final = html.indexOf('检查完成。');
  assert.ok(progress >= 0 && final > progress);
  assert.match(html.slice(progress, final), /本段模型统计不可用/);
  assert.doesNotMatch(html.slice(progress, final), /120,000|data-request-metrics/);
  assert.match(html.slice(final), /ACP 请求 · 首段文本延迟 1\.23 s · 缓存读取 120,000 tokens · 输出 460 tokens/);
  assert.match(html, /ACP 请求 1 · 统计不可用/);
  assert.match(html, /ACP 请求 2 · 缓存读取 0 tokens/);
  assert.equal([...html.matchAll(/data-request-metrics/g)].length, 2);
  assert.equal([...html.matchAll(/data-block-stats/g)].length, 4);
  assert.match(html, /title="仅显示可准确关联的 AGY 数据；流式 TPS 用总输出（含思考）/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /tok\/s|流式 TPS/);
  assert.doesNotMatch(html, /NaN/);

  session.isRunning = true;
  session.messages.push({ id: 'live', role: 'assistant', blocks: [{ id: 'live-text', kind: 'text', text: '正在输出' }] });
  assert.doesNotMatch(render().split('data-message-id="live"')[1], /data-block-stats|data-request-metrics/);
});

test('Planner step usage patches update only their text block and clear on resumed streaming', () => {
  const initial = makeMetricsChatFixture();
  const answer = initial.messages[1];
  const usage = { outputTokensIncludingThoughts: 16, cliReportedCacheReadTokens: 0 };
  const patch = { kind: 'message_meta_update' as const, messageId: answer.id, blockMeta: { blockId: 'progress', stepUsage: usage } };
  const updated = applyDeltaToSnapshot(initial, patch);
  const [progress, tool, final] = updated.messages[1].blocks;
  const progressId = progress.id;
  const progressText = progress.kind === 'text' ? progress.text : assert.fail('Expected a text block');
  assert.deepEqual(progress, { ...answer.blocks[0], stepUsage: usage });
  assert.equal(tool, answer.blocks[1]);
  assert.equal(final, answer.blocks[2]);
  assert.equal(updated.messages[1].requestMetrics, answer.requestMetrics);
  assert.equal(updated.messages[2], initial.messages[2]);
  assert.equal('stepUsage' in answer.blocks[0], false);

  const finalTiming = applyDeltaToSnapshot(updated, { ...patch, blockMeta: { blockId: progress.id, isTurnFinal: false } });
  assert.deepEqual(finalTiming.messages[1].blocks[0], { ...progress, isTurnFinal: false });
  const wrongBlock = applyDeltaToSnapshot(updated, { ...patch, blockMeta: { blockId: tool.id, stepUsage: usage } });
  assert.deepEqual(wrongBlock, updated);

  const resumed = applyDeltaToSnapshot(finalTiming, {
    kind: 'block_text_delta', messageId: answer.id, blockId: progress.id, blockKind: 'text', delta: '继续输出。',
  });
  assert.deepEqual(resumed.messages[1].blocks[0], { id: progressId, kind: 'text', text: progressText + '继续输出。' });
});

test('ACP request statistics cache retains old raw counts only when attributable', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-metrics-legacy-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const filePath = path.join(folder, TURN_METRICS_FILE_NAME);
  const sentAt = '2026-12-01T00:00:00Z';
  const record = {
    userTurnIndex: 0, textHash: 'hash', sentAt, completedAt: sentAt, durationMs: 0, waitMs: 0,
    status: 'completed', textBlocks: [],
    metrics: { cacheHitRate: 1, tps: 123, llmDurationMs: 200, ttftMs: 45, cacheReadTokens: 0, inputTokens: 10 },
  };
  await fs.writeFile(filePath, JSON.stringify({ schemaVersion: 1, entries: [
    { ...record, sessionId: 'single' },
    { ...record, sessionId: 'steered', steeringPrompts: [{ userTurnIndex: 1, textHash: 'hash2', sentAt }] },
  ] }));
  const store = new TurnMetricsStore({ filePath });
  assert.deepEqual(store.getSessionMetrics('single')[0].requestMetrics, [{ cacheReadTokens: 0, inputTokens: 10 }]);
  assert.equal(store.getSessionMetrics('steered')[0].requestMetrics, undefined);
});

test('Message timing formatters and TurnMetricsStore (zero-plaintext, LRU eviction, corrupt/unwritable degradation)', async () => {
  // 1. Duration formatting
  assert.equal(formatDuration(0), '<1s');
  assert.equal(formatDuration(999), '<1s');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(45_400), '45s');
  assert.equal(formatDuration(125_000), '2m 05s');
  assert.equal(formatDuration(3_912_000), '1h 05m 12s');
  assert.equal(formatDuration(undefined), '');
  assert.equal(formatLiveDuration(0), '0s');
  assert.equal(formatLiveDuration(999), '0s');
  assert.equal(formatLiveDuration(12_300), '12s');

  // 2. Message timestamp formatting (same day, cross-day same year, cross-year)
  const refNow = new Date(2026, 11, 3, 19, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 3, 12, 8, 9).toISOString();
  const prevDay = new Date(2026, 11, 2, 23, 55, 12).toISOString();
  const prevYear = new Date(2025, 11, 2, 8, 5, 4).toISOString();
  assert.equal(formatMessageTime(sameDay, refNow), '12:08:09');
  assert.equal(formatMessageTime(prevDay, refNow), '12-02 23:55:12');
  assert.equal(formatMessageTime(prevYear, refNow), '2025-12-02 08:05:04');
  assert.equal(formatFullLocalTime(prevYear), '2025-12-02 08:05:04');

  // 3. TurnMetricsStore persistence, zero plaintext, LRU eviction, & graceful degradation
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-metrics-'));
  try {
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const secretPrompt = 'super-secret-user-prompt-never-written-to-disk';
    const store = new TurnMetricsStore({ filePath: metricsFile, maxEntries: 2 });
    store.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 0,
      textHash: hashPromptText(secretPrompt),
      sentAt: '2026-12-03T10:00:00.000Z',
      completedAt: '2026-12-03T10:00:10.000Z',
      durationMs: 10_000,
      waitMs: 15_000, // Deliberately > durationMs -> must be clamped to durationMs
      status: 'completed',
      textBlocks: [{ timestamp: '2026-12-03T10:00:10.000Z', elapsedMs: 10_000, waitMs: 12_000, isTurnFinal: true }],
      tools: [{ toolCallId: 'tool-1', startedAt: '2026-12-03T10:00:01.000Z', completedAt: '2026-12-03T10:00:04.000Z', durationMs: 3000 }],
      updatedAt: 1000,
    });
    store.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 1,
      textHash: hashPromptText('second prompt'),
      sentAt: '2026-12-03T10:01:00.000Z',
      completedAt: '2026-12-03T10:01:05.000Z',
      durationMs: 5000,
      waitMs: 1000,
      status: 'completed',
      textBlocks: [],
      updatedAt: 2000,
    });
    // 3rd entry evicts oldest (updatedAt=1000) under maxEntries=2
    store.recordTurn({
      sessionId: 'sess-b',
      userTurnIndex: 0,
      textHash: hashPromptText('third prompt'),
      sentAt: '2026-12-03T10:02:00.000Z',
      completedAt: '2026-12-03T10:02:08.000Z',
      durationMs: 8000,
      waitMs: 2000,
      status: 'cancelled',
      textBlocks: [],
      updatedAt: 3000,
    });

    const rawOnDisk = await fs.readFile(metricsFile, 'utf8');
    assert.ok(!rawOnDisk.includes(secretPrompt), 'Turn metrics cache must NEVER store plaintext prompts');

    const reloaded = new TurnMetricsStore({ filePath: metricsFile, maxEntries: 2 });
    assert.equal(reloaded.size(), 2);
    assert.equal(reloaded.getSessionMetrics('sess-a').length, 1);
    assert.equal(reloaded.getSessionMetrics('sess-a')[0].userTurnIndex, 1);
    assert.equal(reloaded.getSessionMetrics('sess-b')[0].status, 'cancelled');

    // Corrupt file degrades gracefully to empty store without throwing
    const corruptFile = path.join(tmpDir, 'corrupt-metrics.json');
    await fs.writeFile(corruptFile, '{not valid json', 'utf8');
    const fromCorrupt = new TurnMetricsStore({ filePath: corruptFile });
    assert.equal(fromCorrupt.size(), 0);

    // Unwritable file path (directory) degrades to in-memory without throwing
    const dirAsFile = path.join(tmpDir, 'metrics-is-dir');
    await fs.mkdir(dirAsFile, { recursive: true });
    const inMemOnly = new TurnMetricsStore({ filePath: dirAsFile });
    inMemOnly.recordTurn({
      sessionId: 'sess-mem',
      userTurnIndex: 0,
      textHash: hashPromptText('mem-only'),
      sentAt: '2026-12-03T10:03:00.000Z',
      completedAt: '2026-12-03T10:03:02.000Z',
      durationMs: 2000,
      waitMs: 500,
      status: 'completed',
      textBlocks: [],
    });
    assert.equal(inMemOnly.getSessionMetrics('sess-mem').length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ChatArea scroll pinning never unpins on programmatic scroll + rapid streaming growth, and unpins immediately on user upward scroll', () => {
  // 1. Primary race bug: pinned user receives queued async scroll event after a +200px chunk commits
  //    (scrollTop did NOT decrease, dist=200 >= 90) -> must stay pinned!
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1320,
      scrollTop: 1320,
      scrollHeight: 2320,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // Fractional DPI subpixel wobble (<= 1px) while streaming -> still stays pinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1320.6,
      scrollTop: 1320,
      scrollHeight: 2400,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // 2. Content shrink / turn end / iOS rubber-band bounce-back decreases scrollTop but dist <= 0 -> stays pinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1176,
      scrollHeight: 1976,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1240,
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // 3. Genuine user upward scroll during streaming (even first ~18px smooth wheel frame) -> unpins immediately,
  //    and continuing to scroll upward while still inside the 32px bottom band MUST stay unpinned (R25-01)
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1182,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1182,
      scrollTop: 1174,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  // Stationary duplicate scroll event inside the bottom band must also stay unpinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1174,
      scrollTop: 1174,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );

  // 4. Idle reading: tiny 20px upward nudge stays pinned (no twitchy button), deliberate 60px scroll unpins
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1180,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1140,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: false,
    }),
    false
  );

  // 5. Scrolling back down toward the bottom re-pins within 32px, and clamping to the exact bottom edge re-pins
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1100,
      scrollTop: 1150,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1150,
      scrollTop: 1175,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1174,
      scrollTop: 1100,
      scrollHeight: 1900,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
});

test('R26-01: evicted and expired cookie sessions immediately close existing WebSockets and block inbound/outbound traffic', async () => {
  const { EventEmitter } = await import('node:events');
  const token = 'r2601-strong-secret-token-12345';
  let fakeNowMs = 1_700_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNowMs;

  const auth = new AuthService(token, 'loopback', { maxActiveSessions: 2 });
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const wsGuard = createWsSessionGuard(auth, wss);
  const acpEmitter = Object.assign(new EventEmitter(), {
    getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.24', stderrTail: [] }),
  });
  const sessions = new SessionManager(
    acpEmitter as unknown as AcpClient,
    { listTrusted: () => [], isTrusted: () => true } as unknown as WorkspaceService,
    {
      isSocketAuthorized: (ws) => wsGuard.isSocketAuthorized(ws),
    }
  );

  let handledInboundPings = 0;
  server.on('upgrade', (req, socket, head) => {
    const res = auth.authenticateRequest(req);
    if (!res.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsGuard.attachSocket(ws, res.sessionId);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    if (!wsGuard.ensureSocketAuthorized(ws)) return;
    sessions.registerSocket(ws);
    ws.on('message', (raw) => {
      if (!wsGuard.ensureSocketAuthorized(ws)) return;
      const parsed = parseClientWsMessage(raw.toString('utf8'));
      if (parsed.ok && parsed.msg.type === 'ping') {
        handledInboundPings += 1;
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const openWs = (cookieVal: string) =>
    new Promise<{ ws: WebSocket; closed: Promise<{ code: number; reason: string }>; messages: string[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Cookie: `agy_webui_session=${cookieVal}` },
      });
      const messages: string[] = [];
      ws.on('message', (d) => messages.push(d.toString('utf8')));
      const closed = new Promise<{ code: number; reason: string }>((resClose) => {
        ws.once('close', (code, reason) => resClose({ code, reason: reason.toString('utf8') }));
      });
      ws.once('open', () => resolve({ ws, closed, messages }));
      ws.once('error', reject);
    });

  try {
    // 1. Capacity eviction: minting a 3rd session evicts session #1 and immediately closes its active WS with 4001
    const c1 = auth.createSessionCookieValue(fakeNowMs);
    const c2 = auth.createSessionCookieValue(fakeNowMs);
    const dev1 = await openWs(c1);
    const dev2 = await openWs(c2);

    const c3 = auth.createSessionCookieValue(fakeNowMs);
    assert.equal(auth.verifySessionCookieValue(c1, fakeNowMs), false);
    const dev1Closed = await dev1.closed;
    assert.equal(dev1Closed.code, 4001);
    assert.equal(dev2.ws.readyState, WebSocket.OPEN);

    // 2. Outbound broadcast enforcement: advance clock past 30-day TTL WITHOUT triggering a new login/prune.
    //    Dev2 must receive ZERO broadcast frames and be closed with 4001 immediately!
    const dev3 = await openWs(c3);
    fakeNowMs += 31 * 86_400_000;
    sessions.broadcastGlobal({ type: 'acp_status', connected: true, version: '1.5.24' });
    const dev2Closed = await dev2.closed;
    assert.equal(dev2Closed.code, 4001);
    assert.equal(dev2.messages.length, 0, 'Expired WS must not receive outbound broadcasts');
    const dev3Closed = await dev3.closed;
    assert.equal(dev3Closed.code, 4001);
    assert.equal(dev3.messages.length, 0);

    // 3. Inbound message enforcement: open a fresh session, advance past TTL, send a ping -> MUST reject & close 4001
    const c4 = auth.createSessionCookieValue(fakeNowMs);
    const dev4 = await openWs(c4);
    dev4.ws.send(JSON.stringify({ type: 'ping' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(handledInboundPings, 1);

    fakeNowMs += 31 * 86_400_000;
    dev4.ws.send(JSON.stringify({ type: 'ping' }));
    const dev4Closed = await dev4.closed;
    assert.equal(dev4Closed.code, 4001);
    assert.equal(handledInboundPings, 1, 'Expired WS must not execute inbound operations');
  } finally {
    Date.now = origDateNow;
    wsGuard.dispose();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R26-02: api.logout enforces timeout, respects external AbortSignal cancellation, and exposes persisted:false on 500', async () => {
  const g = globalThis as unknown as {
    window?: unknown;
    fetch?: typeof fetch;
  };
  const origWindow = g.window;
  const origFetch = g.fetch;
  g.window = globalThis;

  try {
    // 1. Hanging server triggers application-level timeout with clear revocation-unconfirmed message
    g.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })) as typeof fetch;

    await assert.rejects(
      () => api.logout('current', 35),
      /退出请求超时，未能确认服务端已撤销本次会话/
    );
    await assert.rejects(
      () => api.logout('all', 35),
      /退出所有设备请求超时，未能确认服务端已完成全局撤销/
    );

    // 2. External AbortSignal (user pressing Escape / Cancel) aborts immediately without waiting for timeout
    const ac = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => api.logout('current', 5_000, ac.signal),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
    assert.ok(Date.now() - startedAt < 1_000, 'Caller abort should cancel hanging logout promptly');

    // 3. Server 500 with persisted:false propagates typed ApiError.persisted === false
    g.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, persisted: false, error: '已退出当前连接，但持久化失败' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => api.logout('all', 1_000),
      (err: unknown) => err instanceof ApiError && err.status === 500 && err.persisted === false
    );
  } finally {
    if (origWindow === undefined) {
      delete g.window;
    } else {
      g.window = origWindow;
    }
    if (origFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = origFetch;
    }
  }
});

test('prompt timeout waits for active compaction and reports an unconfirmed outcome after timeout', async () => {
  const g = globalThis as unknown as { window?: unknown; fetch?: typeof fetch };
  const origWindow = g.window;
  const origFetch = g.fetch;
  g.window = globalThis;

  try {
    g.fetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ ok: true, message: { id: 'm1' } }))), 80);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    })) as typeof fetch;
    const result = await api.sendPrompt('session-1', { text: 'hello' }, 15, () => true);
    assert.equal(result.ok, true);

    let compacting = true;
    const request = api.sendPrompt('session-1', { text: 'hello' }, 15, () => compacting);
    setTimeout(() => { compacting = false; }, 30);
    await assert.rejects(request, /发送超时，未能确认服务器是否收到/);
  } finally {
    if (origWindow === undefined) delete g.window;
    else g.window = origWindow;
    if (origFetch === undefined) delete g.fetch;
    else g.fetch = origFetch;
  }
});

test('Composer Ctrl+ArrowLeft crosses newline boundary at line start while leaving mid-line navigation native', () => {
  const sample = '第一行测试\n第二行测试\n\n第三行';
  const line2Start = sample.indexOf('第二行'); // immediately after first '\n'
  assert.equal(sample[line2Start - 1], '\n');

  // 1. Mid-line or start-of-text -> returns null so browser native word jump runs untouched
  assert.equal(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    null
  );
  assert.equal(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start + 2,
      selectionEnd: line2Start + 2,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    null
  );

  // 2. Right after '\n' -> steps across '\n' onto end of previous line
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start,
      selectionEnd: line2Start,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    { start: line2Start - 1, end: line2Start - 1, direction: 'none' }
  );

  // 3. Consecutive blank lines -> crosses each '\n' cleanly without stalling
  const line4Start = sample.indexOf('第三行');
  const step1 = computeCtrlLeftAcrossNewline({
    text: sample,
    selectionStart: line4Start,
    selectionEnd: line4Start,
    selectionDirection: 'none',
    shiftKey: false,
  });
  assert.deepEqual(step1, { start: line4Start - 1, end: line4Start - 1, direction: 'none' });
  const step2 = computeCtrlLeftAcrossNewline({
    text: sample,
    selectionStart: step1!.start,
    selectionEnd: step1!.end,
    selectionDirection: 'none',
    shiftKey: false,
  });
  assert.deepEqual(step2, { start: line4Start - 2, end: line4Start - 2, direction: 'none' });

  // 4. Ctrl+Shift+ArrowLeft extends backward selection across '\n' and shrinks forward selection across '\n'
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start,
      selectionEnd: line2Start + 3,
      selectionDirection: 'backward',
      shiftKey: true,
    }),
    { start: line2Start - 1, end: line2Start + 3, direction: 'backward' }
  );
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: 2,
      selectionEnd: line2Start,
      selectionDirection: 'forward',
      shiftKey: true,
    }),
    { start: 2, end: line2Start - 1, direction: 'forward' }
  );
});

test('R28-01: Cookie-authenticated write routes enforce trusted Origin/Sec-Fetch-Site while allowing same-origin, ALLOWED_ORIGINS, and Bearer clients', async () => {
  // 1. Unit matrix for validateCookieWriteOrigin
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://127.0.0.1:3080',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: '127.0.0.1:3080',
    }),
    true
  );
  // Same-origin non-HTTPS LAN IP (browsers omit Sec-Fetch-Site on non-trustworthy origins)
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://192.168.1.5:3080',
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '192.168.1.5:3080',
    }),
    true
  );
  // Default HTTPS port normalization
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: 'agy.example.com:443',
      isHttps: true,
    }),
    true
  );
  // Same-site cross-origin (different port or sibling subdomain) MUST be rejected
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://127.0.0.1:5173',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-site',
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://evil.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-site',
      hostHeader: 'agy.example.com',
      isHttps: true,
    }),
    false
  );
  // Cross-scheme downgrade on same host MUST be rejected
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'cross-site',
      hostHeader: 'agy.example.com',
      isHttps: true,
    }),
    false
  );
  // Null origin and missing source headers MUST fail closed
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'null',
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  // Referer fallback when Origin is absent
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: 'http://127.0.0.1:3080/chat',
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    true
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: 'http://127.0.0.1:5173/evil',
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  // Explicit ALLOWED_ORIGINS behind reverse proxy
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: '127.0.0.1:3080',
      allowedOrigins: ['https://agy.example.com'],
    }),
    true
  );

  // 2. End-to-end route enforcement on /api/updates/*, /api/sessions/:id/cancel, and /api/auth/logout
  const token = 'r2801-strong-secret-token-123456';
  const auth = new AuthService(token);
  let cliUpdateCalls = 0;
  let webuiUpdateCalls = 0;
  let confirmPendingCalls = 0;
  let cancelCalls = 0;

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: {
        agySettingsPath: '',
        processPerSession: false,
        allowedOrigins: ['https://trusted-proxy.example.com'],
        trustProxy: 'loopback',
      } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: {
        getVersion: async () => '1.0',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: {
        getLearnedDefaults: () => ({ configOptions: null, modes: null }),
        cancelTurn: async () => {
          cancelCalls += 1;
        },
      } as never,
      updates: {
        isUpdating: () => false,
        isCliMaintenanceActive: () => false,
        startCliUpdate: async () => {
          cliUpdateCalls += 1;
          return { state: 'running', target: 'cli', jobId: 'job-cli' };
        },
        startWebuiUpdate: async () => {
          webuiUpdateCalls += 1;
          return { state: 'running', target: 'webui', jobId: 'job-webui' };
        },
        confirmPendingWebuiCleanup: async () => {
          confirmPendingCalls += 1;
          return { ok: true };
        },
      } as never,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;
    const cookieHeader = `agy_webui_session=${auth.createSessionCookieValue()}`;
    const crossPortOrigin = `http://127.0.0.1:${addr.port === 5173 ? 5174 : 5173}`;

    // Same-site cross-origin Cookie POSTs MUST be rejected with 403 and NEVER invoke handlers
    for (const endpoint of [
      '/api/updates/cli',
      '/api/updates/webui',
      '/api/updates/webui/confirm-pending',
      '/api/sessions/s1/cancel',
      '/api/auth/logout',
    ]) {
      const res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: crossPortOrigin, 'Sec-Fetch-Site': 'same-site' },
      });
      assert.equal(res.status, 403, `Expected 403 for cross-origin cookie POST ${endpoint}`);
    }
    // Missing Origin/Referer/Sec-Fetch-Site on Cookie POST also fails closed
    const missingOriginRes = await fetch(`${base}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingOriginRes.status, 403);
    assert.equal(cliUpdateCalls, 0);
    assert.equal(webuiUpdateCalls, 0);
    assert.equal(confirmPendingCalls, 0);
    assert.equal(cancelCalls, 0);
    // Session cookie was NOT revoked by cross-origin /api/auth/logout attempt
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookieHeader } })).status, 200);

    // Same-origin Cookie POSTs succeed cleanly
    assert.equal(
      (await fetch(`${base}/api/updates/cli`, { method: 'POST', headers: { Cookie: cookieHeader, Origin: base } }))
        .status,
      202
    );
    assert.equal(
      (await fetch(`${base}/api/updates/webui`, { method: 'POST', headers: { Cookie: cookieHeader, Origin: base } }))
        .status,
      202
    );
    // Explicitly allowlisted proxy origin succeeds cleanly
    assert.equal(
      (
        await fetch(`${base}/api/updates/webui/confirm-pending`, {
          method: 'POST',
          headers: { Cookie: cookieHeader, Origin: 'https://trusted-proxy.example.com' },
        })
      ).status,
      200
    );
    assert.equal(cliUpdateCalls, 1);
    assert.equal(webuiUpdateCalls, 1);
    assert.equal(confirmPendingCalls, 1);

    // Bearer-authenticated clients succeed without Origin and even with an unrelated Origin
    assert.equal(
      (
        await fetch(`${base}/api/updates/cli`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      202
    );
    assert.equal(
      (
        await fetch(`${base}/api/updates/webui`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, Origin: crossPortOrigin },
        })
      ).status,
      202
    );
    assert.equal(cliUpdateCalls, 2);
    assert.equal(webuiUpdateCalls, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R28-02: resolvePrependScrollAction honors live pin intent after sending a message and preserves reading position only while unpinned', () => {
  // 1. Delayed history arrives AFTER user sent a message (now pinned at bottom) and turn already ended -> MUST stay pinned at bottom
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: true,
      hasNewUserMessage: false,
      currentScrollTop: 4200,
      currentScrollHeight: 6800,
      prevScrollHeight: 5000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'pin_bottom' }
  );

  // 2. History prepend and newly sent user message flush in the same render -> MUST pin to bottom
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: true,
      currentScrollTop: 80,
      currentScrollHeight: 4500,
      prevScrollHeight: 2000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'pin_bottom' }
  );

  // 3. User stayed unpinned browsing history (even after scrolling from 80 -> 500 while streaming grew bottom) ->
  // shifts LIVE scrollTop by exact anchor DOM displacement, never jumping back to stale request-time scrollTop
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: false,
      currentScrollTop: 500,
      currentScrollHeight: 4300, // +1800 prepended top + 500 streamed bottom
      prevScrollHeight: 2000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'preserve_position', nextScrollTop: 2300 }
  );

  // 4. Layout-less fallback (e.g. null anchor offsets) uses delta against live prevScrollHeight
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: false,
      currentScrollTop: 120,
      currentScrollHeight: 3400,
      prevScrollHeight: 2000,
      prevAnchorOffset: null,
      nextAnchorOffset: null,
    }),
    { kind: 'preserve_position', nextScrollTop: 1520 }
  );
});

test('R29-01: Default Vite dev proxy preserves Host header so same-origin Cookie writes succeed while cross-origin writes stay blocked', async () => {
  const projectRoot = resolveProjectRoot();
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    path.join(projectRoot, 'vite.config.ts')
  );
  assert.ok(loaded?.config, 'Expected vite.config.ts to load cleanly');

  const apiProxy = loaded.config.server?.proxy?.['/api'];
  assert.ok(
    apiProxy && typeof apiProxy === 'object',
    'Vite /api proxy must use an object config (string shorthand forces changeOrigin: true)'
  );
  assert.equal(apiProxy.changeOrigin, false);

  const wsProxy = loaded.config.server?.proxy?.['/ws'];
  assert.ok(wsProxy && typeof wsProxy === 'object');
  assert.equal(wsProxy.changeOrigin, false);

  const token = 'r2901-strong-secret-token-123456';
  const auth = new AuthService(token);
  let cliUpdateCalls = 0;
  let cancelCalls = 0;

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: {
        agySettingsPath: '',
        processPerSession: false,
        allowedOrigins: [],
        trustProxy: 'loopback',
      } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: {
        getVersion: async () => '1.0',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: {
        getLearnedDefaults: () => ({ configOptions: null, modes: null }),
        cancelTurn: async () => {
          cancelCalls += 1;
        },
      } as never,
      updates: {
        isUpdating: () => false,
        isCliMaintenanceActive: () => false,
        startCliUpdate: async () => {
          cliUpdateCalls += 1;
          return { state: 'running', target: 'cli', jobId: 'job-cli' };
        },
      } as never,
    })
  );

  const backend = http.createServer(app);
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendAddr = backend.address();
  assert.ok(backendAddr && typeof backendAddr === 'object');

  const viteServer = await createViteServer({
    configFile: false,
    root: path.join(projectRoot, 'client'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      proxy: {
        '/api': {
          ...apiProxy,
          target: `http://127.0.0.1:${backendAddr.port}`,
        },
      },
    },
  });

  try {
    await viteServer.listen();
    const viteAddr = viteServer.httpServer?.address();
    assert.ok(viteAddr && typeof viteAddr === 'object');
    const viteBase = `http://127.0.0.1:${viteAddr.port}`;

    // 1. Login via Vite dev proxy
    const loginRes = await fetch(`${viteBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookiePair.startsWith('agy_webui_session='));

    // 2. Auth probe succeeds
    const meRes = await fetch(`${viteBase}/api/auth/me`, { headers: { Cookie: cookiePair } });
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), { authenticated: true });

    // 3. Same-origin Cookie writes through Vite dev proxy succeed (Host preserved)
    const updateRes = await fetch(`${viteBase}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(updateRes.status, 202);
    const cancelRes = await fetch(`${viteBase}/api/sessions/s1/cancel`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cliUpdateCalls, 1);
    assert.equal(cancelCalls, 1);

    // 4. Cross-origin Cookie writes through Vite dev proxy are STILL rejected with 403
    const crossOrigin = `http://127.0.0.1:${viteAddr.port === 5999 ? 5998 : 5999}`;
    const evilRes = await fetch(`${viteBase}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: crossOrigin, 'Sec-Fetch-Site': 'same-site' },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(cliUpdateCalls, 1);

    // 5. Same-origin Cookie logout through Vite dev proxy succeeds
    const logoutRes = await fetch(`${viteBase}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ scope: 'current' }),
    });
    assert.equal(logoutRes.status, 200);
    const meAfter = await fetch(`${viteBase}/api/auth/me`, { headers: { Cookie: cookiePair } });
    assert.deepEqual(await meAfter.json(), { authenticated: false });
  } finally {
    await viteServer.close();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

test('resolveDisplayUsage locally restores elapsed 5H/7D buckets to 100% without mutating cached usage or misclassifying 1970 sentinels', () => {
  const b5h = {
    id: 'g-5h',
    name: '5H',
    window: '5h',
    remainingFraction: 0.72,
    remainingPercent: 72,
    resetTime: '2026-12-06T11:25:30.000Z',
  };
  const b7d = {
    id: 'g-7d',
    name: '7D',
    window: 'weekly',
    remainingFraction: 0.62,
    remainingPercent: 62,
    resetTime: '2026-12-10T00:00:00.000Z',
  };
  const bUnconsumed = {
    id: 'tp-5h',
    name: 'ThirdParty 5H',
    window: '5h',
    remainingFraction: 1,
    remainingPercent: 100,
    resetTime: '1970-01-01T00:00:00Z',
  };
  const cached = {
    fetchedAt: '2026-12-06T08:57:37.000Z',
    groups: [
      { name: 'Gemini', buckets: [b5h, b7d] },
      { name: 'ThirdParty', buckets: [bUnconsumed] },
    ],
    gemini5h: b5h,
    geminiWeekly: b7d,
    thirdParty5h: bUnconsumed,
  };

  // 1. Before 5H resetTime -> original reference preserved, hasLocalReset is false, absolute nextResetAtMs returned
  const beforeMs = Date.parse('2026-12-06T10:25:30.000Z');
  const beforeRes = resolveDisplayUsage(cached, beforeMs);
  assert.equal(beforeRes.usage, cached);
  assert.equal(beforeRes.hasLocalReset, false);
  assert.equal(beforeRes.nextResetAtMs, Date.parse(b5h.resetTime));
  assert.equal(formatResetCountdown(b5h.resetTime, beforeMs), '1h 0m 后刷新');

  // R30-01: Delayed arrival after mount computes timer against real wall-clock nowMs, never accumulating elapsed wait
  const mountMs = Date.parse('2026-12-06T11:25:27.000Z'); // 3s before 5H reset
  const delayedReceiveMs = Date.parse('2026-12-06T11:25:29.200Z'); // arrives 2.2s later (0.8s before reset)
  const delayedRes = resolveDisplayUsage(cached, delayedReceiveMs);
  assert.equal(delayedRes.hasLocalReset, false);
  assert.equal(delayedRes.nextResetAtMs, Date.parse(b5h.resetTime));
  assert.equal(computeNextQuotaTimerDelayMs(delayedRes.nextResetAtMs, delayedReceiveMs), 800 + 250);
  // Even if computed against an earlier mount timestamp, once wall-clock passes resetTime delay is 0ms (immediate sync)
  const staleMountRes = resolveDisplayUsage(cached, mountMs);
  assert.equal(
    computeNextQuotaTimerDelayMs(staleMountRes.nextResetAtMs, Date.parse('2026-12-06T11:25:30.700Z')),
    0
  );
  assert.equal(computeNextQuotaTimerDelayMs(null, delayedReceiveMs), null);

  // 2. After 5H resetTime elapsed, before 7D resetTime -> ONLY 5H resets to 100% + empty resetTime; 7D stays intact
  const midMs = Date.parse('2026-12-07T08:25:00.000Z');
  const midRes = resolveDisplayUsage(cached, midMs);
  assert.equal(midRes.hasLocalReset, true);
  assert.equal(midRes.usage?.gemini5h?.remainingPercent, 100);
  assert.equal(midRes.usage?.gemini5h?.remainingFraction, 1);
  assert.equal(midRes.usage?.gemini5h?.resetTime, '');
  assert.equal(formatResetCountdown(midRes.usage?.gemini5h?.resetTime, midMs), '未消耗');
  assert.equal(midRes.usage?.groups[0].buckets[0].remainingPercent, 100);
  assert.equal(midRes.usage?.groups[0].buckets[0].resetTime, '');
  // 7D still unexpired
  assert.equal(midRes.usage?.geminiWeekly?.remainingPercent, 62);
  assert.equal(midRes.usage?.geminiWeekly?.resetTime, b7d.resetTime);
  assert.equal(midRes.nextResetAtMs, Date.parse(b7d.resetTime));
  // Original cached object is NOT mutated
  assert.equal(cached.gemini5h.remainingPercent, 72);
  assert.equal(cached.gemini5h.resetTime, '2026-12-06T11:25:30.000Z');

  // 3. After BOTH 5H and 7D elapsed -> both restore to 100% and no future timer needed
  const afterAllMs = Date.parse('2026-12-11T00:00:00.000Z');
  const afterAllRes = resolveDisplayUsage(cached, afterAllMs);
  assert.equal(afterAllRes.hasLocalReset, true);
  assert.equal(afterAllRes.usage?.gemini5h?.remainingPercent, 100);
  assert.equal(afterAllRes.usage?.geminiWeekly?.remainingPercent, 100);
  assert.equal(afterAllRes.usage?.geminiWeekly?.resetTime, '');
  assert.equal(afterAllRes.nextResetAtMs, null);

  // 4. Fresh cache with only 1970-01-01 sentinel does NOT trigger hasLocalReset
  const freshUnconsumed = {
    fetchedAt: '2026-12-07T08:30:00.000Z',
    groups: [{ name: 'ThirdParty', buckets: [bUnconsumed] }],
    thirdParty5h: bUnconsumed,
  };
  const freshRes = resolveDisplayUsage(freshUnconsumed, afterAllMs);
  assert.equal(freshRes.usage, freshUnconsumed);
  assert.equal(freshRes.hasLocalReset, false);
  assert.equal(freshRes.nextResetAtMs, null);
  assert.equal(formatResetCountdown(bUnconsumed.resetTime, afterAllMs), '未消耗');
});

test('Context limit helpers normalize model slugs and recalculate ContextUsage accurately', () => {
  assert.equal(normalizeModelContextKey('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeModelContextKey('Gemini 4 Neon (High)'), 'gemini 4 neon');
  assert.equal(normalizeModelContextKey('gpt-oss-120b-medium'), 'gpt-oss-120b-medium');

  const webuiCfg = {
    defaultContextLimit: 256_000,
    modelContextLimits: { 'claude-opus-5-5': 200_000 },
  };
  assert.equal(resolveEffectiveContextLimit(webuiCfg, 'claude-opus-5-5-high'), 200_000);
  assert.equal(resolveEffectiveContextLimit(webuiCfg, 'gemini-4-neon'), 256_000);

  const raw = { used: 100_000, size: 1_000_000, percentage: 10 };
  const overridden = applyContextLimitToUsage(raw, 200_000);
  assert.deepEqual(overridden, { used: 100_000, size: 200_000, percentage: 50 });

  const restored = applyContextLimitToUsage(raw, null);
  assert.deepEqual(restored, raw);
  const estimate = { ...raw, estimated: true as const };
  assert.deepEqual(applyContextLimitToUsage(estimate, 200_000), { ...overridden, estimated: true });
  assert.deepEqual(applyContextLimitToUsage(raw, 50_000), { ...raw, size: 50_000, percentage: 200 });
  assert.deepEqual(applyContextLimitToUsage(estimate, 50_000), { ...estimate, size: 50_000, percentage: 200 });
  assert.deepEqual(applyContextLimitToUsage(estimate, null), estimate);
});

test('compaction deltas replace estimated usage without mutating earlier snapshots or unrelated messages', () => {
  const initial = makeMetricsChatFixture();
  const usage = { used: 8100, size: 100_000, percentage: 8.1, estimated: true as const };
  const pending = applyDeltaToSnapshot(initial, { kind: 'usage_update', usage });
  const message = {
    id: 'native-checkpoint', role: 'system' as const, blocks: [],
    compaction: { tokensBefore: 80_000, tokensAfter: usage.used, estimated: true as const, summary: 'Fixture' },
  };
  const appended = applyDeltaToSnapshot(pending, { kind: 'message_append', message });
  const measured = { used: 8200, size: 100_000, percentage: 8.2 };
  const updated = applyDeltaToSnapshot(appended, { kind: 'usage_update', usage: measured });
  const final = applyDeltaToSnapshot(updated, { kind: 'compaction_usage', messageId: message.id, tokensAfter: 8160 });
  assert.deepEqual(final.usage, measured);
  assert.deepEqual(final.messages.at(-1)?.compaction, { tokensBefore: 80_000, tokensAfter: 8160, summary: 'Fixture' });
  assert.equal(final.messages[0], initial.messages[0]);
  assert.equal(appended.usage?.estimated, true);
  assert.equal(appended.messages.at(-1)?.compaction?.estimated, true);
  assert.equal(appended.messages.at(-1)?.compaction?.tokensAfter, 8100);
});

test('GET/PUT /api/config persists CLI defaults & WebUI context limits while preserving existing settings.json keys', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-config-api-'));
  try {
    const agySettingsPath = path.join(tmpDir, 'settings.json');
    const webuiSettingsPath = path.join(tmpDir, '.agy-webui.settings.json');
    await fs.writeFile(
      agySettingsPath,
      JSON.stringify({
        trustedWorkspaces: ['F:\\Projects\\App'],
        permissions: { allow: ['command(git status)'] },
      }),
      'utf8'
    );

    const token = 'config-api-strong-token-987654';
    const auth = new AuthService(token);
    let refreshContextCalls = 0;

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: {
          projectRoot: tmpDir,
          agySettingsPath,
          webuiSettingsPath,
          processPerSession: false,
          allowedOrigins: [],
          trustProxy: 'loopback',
        } as unknown as ServerConfig,
        auth,
        acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.5.27', stderrTail: [] }) } as never,
        cli: {
          getVersion: async () => '1.5.27',
          prewarmModels: async () => [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
          getDefaultSessionOptions: () => ({
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                ],
              },
            ],
            modes: { currentModeId: 'default', availableModes: [] },
          }),
        } as never,
        workspaces: { listTrusted: () => [] } as never,
        sessions: {
          getLearnedDefaults: () => ({ configOptions: null, modes: null }),
          refreshContextLimits: () => {
            refreshContextCalls += 1;
          },
        } as never,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    try {
      // 1. Initial GET returns defaults and models
      const getRes1 = await fetch(`${base}/api/config`, { headers });
      assert.equal(getRes1.status, 200);
      const data1 = (await getRes1.json()) as Record<string, unknown> & {
        availableModels: Array<{ value: string; name: string }>;
        effective: Record<string, unknown>;
      };
      assert.equal(data1.availableModels.length, 2);
      assert.equal(data1.effective.thoughtLevel, 'high');
      assert.equal(data1.effective.defaultContextLimit, null);

      // 2. Reject invalid thoughtLevel and out-of-range context limit
      const badThought = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ thoughtLevel: 'ultra' }),
      });
      assert.equal(badThought.status, 400);

      const badCtx = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ defaultContextLimit: 100 }),
      });
      assert.equal(badCtx.status, 400);

      // 3. Valid PUT saves CLI settings + context overrides and invokes refreshContextLimits
      const putRes = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          model: 'claude-opus-5-5',
          thoughtLevel: 'xhigh',
          approvalMode: 'auto',
          toolPermission: 'always-proceed',
          verbosity: 'high',
          allowNonWorkspaceAccess: true,
          useG1Credits: true,
          enableTerminalSandbox: true,
          defaultContextLimit: 256_000,
          modelContextLimits: { 'claude-opus-5-5': 200_000 },
          autoCompact: false,
        }),
      });
      assert.equal(putRes.status, 200);
      const saved = (await putRes.json()) as { effective: Record<string, unknown> };
      assert.equal(saved.effective.model, 'claude-opus-5-5');
      assert.equal(saved.effective.thoughtLevel, 'xhigh');
      assert.equal(saved.effective.approvalMode, 'auto');
      assert.equal(saved.effective.toolPermission, 'always-proceed');
      assert.equal(saved.effective.verbosity, 'high');
      assert.equal(saved.effective.allowNonWorkspaceAccess, true);
      assert.equal(saved.effective.useG1Credits, true);
      assert.equal(saved.effective.enableTerminalSandbox, true);
      assert.equal(saved.effective.defaultContextLimit, 256_000);
      assert.equal(saved.effective.autoCompact, false);
      assert.deepEqual(saved.effective.modelContextLimits, { 'claude-opus-5-5': 200_000 });
      assert.equal(refreshContextCalls, 1);

      // Verify trustedWorkspaces and permissions were preserved in settings.json
      const rawAgy = JSON.parse(await fs.readFile(agySettingsPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(rawAgy.trustedWorkspaces, ['F:\\Projects\\App']);
      assert.deepEqual(rawAgy.permissions, { allow: ['command(git status)'] });
      assert.equal(rawAgy.agentMode, 'auto');

      // Verify .agy-webui.settings.json persistence
      const persistedWebui = readWebuiSettingsFile(webuiSettingsPath);
      assert.equal(persistedWebui.defaultContextLimit, 256_000);
      assert.deepEqual(persistedWebui.modelContextLimits, { 'claude-opus-5-5': 200_000 });

      // 4. Clearing per-model & default limits via null works cleanly
      const clearRes = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          defaultContextLimit: null,
          modelContextLimits: { 'claude-opus-5-5': null },
          autoCompact: true,
        }),
      });
      assert.equal(clearRes.status, 200);
      const cleared = (await clearRes.json()) as { effective: Record<string, unknown> };
      assert.equal(cleared.effective.defaultContextLimit, null);
      assert.equal(cleared.effective.autoCompact, true);
      assert.deepEqual(cleared.effective.modelContextLimits, {});
      assert.equal(refreshContextCalls, 2);

      const planRes = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ approvalMode: 'plan' }),
      });
      assert.equal(planRes.status, 200);
      const planned = JSON.parse(await fs.readFile(agySettingsPath, 'utf8')) as Record<string, unknown>;
      for (const toolPermission of ['request-review', 'always-proceed', 'request-review']) {
        const turboRes = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ toolPermission }),
        });
        assert.equal(turboRes.status, 200);
        const result = (await turboRes.json()) as { effective: Record<string, unknown> };
        assert.equal(result.effective.toolPermission, toolPermission);
        assert.equal(result.effective.approvalMode, 'plan');
        const statusRes = await fetch(`${base}/api/status`, { headers });
        assert.equal(statusRes.status, 200);
        assert.equal((await statusRes.json()).toolPermission, toolPermission);
        assert.deepEqual(JSON.parse(await fs.readFile(agySettingsPath, 'utf8')), { ...planned, toolPermission });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/workspaces/media serves safe inline images and HTTP Range videos while blocking SVG/secrets', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-media-api-'));
  try {
    const pngPath = path.join(tmpDir, 'frame.png');
    const mp4Path = path.join(tmpDir, 'demo.mp4');
    const svgPath = path.join(tmpDir, 'vector.svg');
    const envPath = path.join(tmpDir, '.env');

    await fs.writeFile(pngPath, Buffer.from('PNGDATA12345678'));
    await fs.writeFile(mp4Path, Buffer.from('0123456789ABCDEF'));
    await fs.writeFile(svgPath, '<svg></svg>', 'utf8');
    await fs.writeFile(envPath, 'SECRET=1', 'utf8');

    const token = 'media-api-strong-token-12345678';
    const auth = new AuthService(token);
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: token,
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const workspaces = new WorkspaceService(cfg);

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: cfg,
        auth,
        acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.5.27', stderrTail: [] }) } as never,
        cli: {
          getVersion: async () => '1.5.27',
          getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
        } as never,
        workspaces,
        sessions: { getLearnedDefaults: () => ({ configOptions: null, modes: null }) } as never,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: `Bearer ${token}` };

    try {
      const pngRes = await fetch(
        `${base}/api/workspaces/media?cwd=${encodeURIComponent(tmpDir)}&path=${encodeURIComponent('frame.png')}`,
        { headers }
      );
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get('content-type'), 'image/png');
      assert.equal(await pngRes.text(), 'PNGDATA12345678');

      const rangeRes = await fetch(
        `${base}/api/workspaces/media?cwd=${encodeURIComponent(tmpDir)}&path=${encodeURIComponent('demo.mp4')}`,
        { headers: { ...headers, Range: 'bytes=4-9' } }
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
      assert.equal(rangeRes.headers.get('content-range'), 'bytes 4-9/16');
      assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(await rangeRes.text(), '456789');

      const badRangeRes = await fetch(
        `${base}/api/workspaces/media?cwd=${encodeURIComponent(tmpDir)}&path=${encodeURIComponent('demo.mp4')}`,
        { headers: { ...headers, Range: 'bytes=999-1000' } }
      );
      assert.equal(badRangeRes.status, 416);

      const svgRes = await fetch(
        `${base}/api/workspaces/media?cwd=${encodeURIComponent(tmpDir)}&path=${encodeURIComponent('vector.svg')}`,
        { headers }
      );
      assert.equal(svgRes.status, 415);

      const envRes = await fetch(
        `${base}/api/workspaces/media?cwd=${encodeURIComponent(tmpDir)}&path=${encodeURIComponent('.env')}`,
        { headers }
      );
      assert.equal(envRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
