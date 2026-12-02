import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import type {
  CliUpdateCheckInfo,
  SelfUpdateRestartMode,
  UpdateCheckResponse,
  UpdateCommitItem,
  UpdateJobStatus,
  WebuiUpdateCheckInfo,
} from '../shared/protocol.js';
import type { AcpClient } from './acp-client.js';
import type { CliBridge } from './cli-bridge.js';
import { readPackageVersionFromDisk, type ServerConfig } from './config.js';
import type { SessionManager } from './session-manager.js';

const execFileAsync = promisify(execFile);

const WEBUI_GITHUB_OWNER = 'kjqg-cn';
const WEBUI_GITHUB_REPO = 'agy-webui';
const WEBUI_GITHUB_RELEASES_URL = `https://github.com/${WEBUI_GITHUB_OWNER}/${WEBUI_GITHUB_REPO}/releases`;
const CLI_GITHUB_OWNER = 'google-antigravity';
const CLI_GITHUB_REPO = 'antigravity-cli';
const CLI_GITHUB_RELEASES_URL = `https://github.com/${CLI_GITHUB_OWNER}/${CLI_GITHUB_REPO}/releases`;
const ALLOWED_GITHUB_HOSTS = new Set(['api.github.com', 'github.com']);
const MAX_REMOTE_JSON_BYTES = 256 * 1024;
const MAX_RELEASE_NOTES_CHARS = 2_500;
const UPDATE_CHECK_CACHE_TTL_MS = 5 * 60 * 1000;
const UPDATE_CHECK_ERROR_CACHE_TTL_MS = 15 * 1000;
const MAX_OUTPUT_CHARS = 12_000;
const MAX_DIRTY_FILES = 20;

export class UpdateError extends Error {
  readonly statusCode: number;
  readonly logs?: string;

  constructor(message: string, statusCode = 500, logs?: string) {
    super(message);
    this.statusCode = statusCode;
    this.logs = logs;
  }
}

export interface CommandRunResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer?: number }
) => Promise<CommandRunResult>;

export interface RemoteHttpResponse {
  status: number;
  body: string;
}

export type RemoteHttpFetcher = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
) => Promise<RemoteHttpResponse>;

export interface UpdateServiceOptions {
  runCommand?: CommandRunner;
  fetchRemote?: RemoteHttpFetcher;
  onRestart?: (mode: SelfUpdateRestartMode) => void;
  restartDelayMs?: number;
  cacheTtlMs?: number;
  errorCacheTtlMs?: number;
  bootId?: string;
  runningWebuiVersion?: string;
}

const defaultCommandRunner: CommandRunner = async (command, args, options) => {
  const { stdout, stderr } = await execFileAsync(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

/**
 * Resolves `npm` into a shell-free `(command, prefixArgs)` tuple across Windows, macOS, and Linux
 * so `execFile` can invoke `npm ci` / `npm run build` with `shell: false`.
 */
export function resolveNpmCommand(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform
): { command: string; prefixArgs: string[] } {
  const execDir = path.dirname(execPath);
  const candidates =
    platform === 'win32'
      ? [path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      : [
          path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: execPath, prefixArgs: [candidate] };
    }
  }
  if (platform === 'win32') {
    throw new UpdateError('未找到本机 npm-cli.js，无法执行自动构建，请在终端手动更新', 500);
  }
  return { command: 'npm', prefixArgs: [] };
}

/**
 * Ensures the directory containing the running `node` executable is prepended to `PATH`
 * (handling Windows case-insensitive `Path`/`PATH` keys) so `npm run build` subshells
 * always find `node` and `npm` even under minimal daemon/LaunchAgent/systemd environments.
 */
export function buildNpmEnv(
  baseEnv: NodeJS.ProcessEnv,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const execDir = path.dirname(execPath);
  if (!execDir) return env;

  const sep = platform === 'win32' ? ';' : ':';
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  const existingVal = pathKeys.map((k) => env[k]).find((v) => typeof v === 'string' && v.length > 0) || '';
  const parts = existingVal ? existingVal.split(sep).filter(Boolean) : [];
  const norm = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const targetNorm = norm(execDir);
  if (parts.length > 0 && norm(parts[0]) === targetNorm) {
    return env;
  }

  const nextPath = [execDir, ...parts.filter((p) => norm(p) !== targetNorm)].join(sep);
  if (pathKeys.length === 0) {
    env.PATH = nextPath;
  } else {
    for (const k of pathKeys) {
      env[k] = nextPath;
    }
  }
  return env;
}

/**
 * Parses `git status --porcelain --untracked-files=no` output into bounded display file paths
 * plus the count of any additional omitted dirty files.
 */
export function parseGitStatusDirtySummary(
  stdout: string,
  maxFiles = MAX_DIRTY_FILES
): { files: string[]; truncatedCount: number } {
  const files: string[] = [];
  let truncatedCount = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let filePath = rawLine.slice(3).trim();
    if (!filePath) continue;
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()?.trim() || filePath;
    }
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1);
    }
    if (files.length < maxFiles) {
      files.push(filePath);
    } else {
      truncatedCount += 1;
    }
  }
  return { files, truncatedCount };
}

/**
 * Parses `git status --porcelain --untracked-files=no` output into clean display file paths.
 */
export function parseGitStatusDirtyFiles(stdout: string): string[] {
  return parseGitStatusDirtySummary(stdout).files;
}

/**
 * Strips ANSI escape sequences without control-character regexes (ESLint no-control-regex clean).
 */
export function stripAnsi(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 27 && raw[i + 1] === '[') {
      i += 2;
      while (i < raw.length) {
        const ch = raw.charCodeAt(i);
        i += 1;
        if (ch >= 64 && ch <= 126) break;
      }
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

/**
 * Redacts embedded credentials (`user:pass@` or `token@`) inside URLs before returning command logs to browsers.
 */
export function redactSensitiveUrls(raw: string): string {
  return raw.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g, '$1***@');
}

export function clampLogOutput(raw: string): string {
  const cleaned = redactSensitiveUrls(stripAnsi(raw)).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= MAX_OUTPUT_CHARS) return cleaned;
  return `...[truncated]...\n${cleaned.slice(-MAX_OUTPUT_CHARS)}`;
}

function clampReleaseNotes(raw: string): string {
  const cleaned = redactSensitiveUrls(stripAnsi(raw)).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= MAX_RELEASE_NOTES_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_RELEASE_NOTES_CHARS).trimEnd()}\n...`;
}

/**
 * Normalizes a release tag or version string (e.g. `v1.5.22`, `1.5.22-rc.1`) into clean semver.
 * Returns null if the string is not a valid semver version.
 */
export function normalizeSemverTag(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/);
  return match ? match[1] : null;
}

function splitSemverCoreAndPre(version: string): [string, string] {
  const idx = version.indexOf('-');
  return idx >= 0 ? [version.slice(0, idx), version.slice(idx + 1)] : [version, ''];
}

/**
 * Compares two semver strings (`a` vs `b`): returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = normalizeSemverTag(aRaw);
  const b = normalizeSemverTag(bRaw);
  if (!a || !b) return 0;

  const [aCore, aPre] = splitSemverCoreAndPre(a);
  const [bCore, bPre] = splitSemverCoreAndPre(b);
  const aNums = aCore.split('.').map(Number);
  const bNums = bCore.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (aNums[i] !== bNums[i]) return aNums[i] > bNums[i] ? 1 : -1;
  }

  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;

  const aParts = aPre.split('.');
  const bParts = bPre.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    const aIsNum = /^\d+$/.test(ap);
    const bIsNum = /^\d+$/.test(bp);
    if (aIsNum && bIsNum) return Number(ap) > Number(bp) ? 1 : -1;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return ap > bp ? 1 : -1;
  }
  return 0;
}

function shouldBypassProxy(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env.NO_PROXY || env.no_proxy || '';
  if (!raw.trim()) return false;
  const hostLower = hostname.toLowerCase();
  for (const item of raw.split(',')) {
    const rule = item.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    const cleanRule = rule.startsWith('.') ? rule.slice(1) : rule;
    if (hostLower === cleanRule || hostLower.endsWith(`.${cleanRule}`)) return true;
  }
  return false;
}

function getHttpProxyUrl(hostname: string, env: NodeJS.ProcessEnv): URL | null {
  if (shouldBypassProxy(hostname, env)) return null;
  const raw = (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed;
    }
  } catch {
    // Ignore malformed proxy value and fall back to direct HTTPS
  }
  return null;
}

/**
 * Zero-dependency HTTPS GET helper restricted strictly to allowlisted GitHub hosts (port 443),
 * with bounded response size (256 KB), HTTPS-only redirects, hard wall-clock deadline across
 * proxy CONNECT + TLS handshake + HTTP body + redirects, and HTTP(S) CONNECT proxy support
 * from `config.childEnv` (including Windows WinINET auto-detected system proxies).
 */
export async function fetchGitHubHttpsText(
  rawUrl: string,
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  redirectsLeft = 3,
  deadlineMs = Date.now() + timeoutMs
): Promise<RemoteHttpResponse> {
  const target = new URL(rawUrl);
  if (
    target.protocol !== 'https:' ||
    !ALLOWED_GITHUB_HOSTS.has(target.hostname.toLowerCase()) ||
    (target.port !== '' && target.port !== '443')
  ) {
    throw new Error(`Blocked disallowed remote update URL: ${redactSensitiveUrls(rawUrl)}`);
  }

  if (deadlineMs - Date.now() <= 0) {
    throw new Error(`Remote update request timeout (${timeoutMs}ms)`);
  }

  const proxyUrl = getHttpProxyUrl(target.hostname, env);
  const targetPort = 443;

  const openTunnelSocket = async (): Promise<tls.TLSSocket | null> => {
    if (!proxyUrl) return null;
    const connectBudgetMs = deadlineMs - Date.now();
    if (connectBudgetMs <= 0) {
      throw new Error(`Proxy CONNECT/TLS timeout (${timeoutMs}ms)`);
    }
    return new Promise<tls.TLSSocket>((resolve, reject) => {
      const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
      const proxyHeaders: Record<string, string> = {
        Host: `${target.hostname}:${targetPort}`,
      };
      if (proxyUrl.username || proxyUrl.password) {
        const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
        proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
      const mod = proxyUrl.protocol === 'https:' ? https : http;
      const connectReq = mod.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: proxyHeaders,
        timeout: connectBudgetMs,
        agent: false,
      });

      let settled = false;
      let rawSocket: net.Socket | undefined;
      let tlsSocket: tls.TLSSocket | undefined;

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        connectReq.destroy();
        tlsSocket?.destroy();
        rawSocket?.destroy();
        reject(err);
      };

      const finishOk = (sock: tls.TLSSocket) => {
        if (settled) {
          sock.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(sock);
      };

      const timer = setTimeout(() => {
        finishErr(new Error(`Proxy CONNECT/TLS timeout (${timeoutMs}ms)`));
      }, connectBudgetMs);

      connectReq.once('connect', (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        rawSocket = socket;
        socket.once('error', (err) => finishErr(err));
        if (res.statusCode !== 200) {
          finishErr(new Error(`Proxy CONNECT failed (HTTP ${res.statusCode ?? 0})`));
          return;
        }
        if (deadlineMs - Date.now() <= 0) {
          finishErr(new Error(`Proxy CONNECT/TLS timeout (${timeoutMs}ms)`));
          return;
        }
        if (head.length > 0) {
          socket.unshift(head);
        }
        tlsSocket = tls.connect({ socket, servername: target.hostname });
        tlsSocket.once('error', (err) => finishErr(err));
        tlsSocket.once('close', () => {
          finishErr(new Error('Proxy TLS socket closed before handshake completed'));
        });
        tlsSocket.once('secureConnect', () => {
          if (tlsSocket) finishOk(tlsSocket);
        });
      });
      connectReq.once('timeout', () => {
        finishErr(new Error(`Proxy CONNECT timeout (${timeoutMs}ms)`));
      });
      connectReq.once('error', (err) => finishErr(err));
      connectReq.once('close', () => {
        if (!rawSocket) {
          finishErr(new Error('Proxy connection closed before CONNECT completed'));
        }
      });
      connectReq.end();
    });
  };

  const tunnelSocket = await openTunnelSocket();
  const reqBudgetMs = deadlineMs - Date.now();
  if (reqBudgetMs <= 0) {
    tunnelSocket?.destroy();
    throw new Error(`Remote update request timeout (${timeoutMs}ms)`);
  }
  if (tunnelSocket && tunnelSocket.destroyed) {
    throw new Error('Proxy TLS socket closed before HTTP request');
  }

  const response = await new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
    let settled = false;

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(reqTimer);
      req.destroy();
      tunnelSocket?.destroy();
      reject(err);
    };

    const finishOk = (value: { status: number; location?: string; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(reqTimer);
      tunnelSocket?.destroy();
      resolve(value);
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'agy-webui',
          ...headers,
        },
        agent: false,
        ...(tunnelSocket ? { createConnection: () => tunnelSocket } : {}),
        timeout: reqBudgetMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_REMOTE_JSON_BYTES) {
            finishErr(new Error('Remote update response exceeded size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finishOk({ status, location, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('aborted', () => {
          finishErr(new Error('Remote update response aborted'));
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishErr(new Error('Remote update response closed prematurely'));
          }
        });
        res.on('error', (err) => finishErr(err));
      }
    );

    const reqTimer = setTimeout(() => {
      finishErr(new Error(`Remote update request timeout (${timeoutMs}ms)`));
    }, reqBudgetMs);

    req.once('timeout', () => {
      finishErr(new Error(`Remote update request timeout (${timeoutMs}ms)`));
    });
    req.once('error', (err) => finishErr(err));
    req.end();
  });

  if (response.status >= 300 && response.status < 400 && response.location && redirectsLeft > 0) {
    const nextUrl = new URL(response.location, target).toString();
    return fetchGitHubHttpsText(nextUrl, headers, env, timeoutMs, redirectsLeft - 1, deadlineMs);
  }

  return { status: response.status, body: response.body };
}

function extractCommandErrorLogs(err: unknown): string {
  if (!err || typeof err !== 'object') return clampLogOutput(String(err));
  const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof e.stdout === 'string' && e.stdout.trim()) parts.push(e.stdout.trim());
  if (typeof e.stderr === 'string' && e.stderr.trim()) parts.push(e.stderr.trim());
  if (parts.length === 0 && typeof e.message === 'string' && e.message.trim()) {
    parts.push(e.message.trim());
  }
  return clampLogOutput(parts.join('\n'));
}

function moveDirSafe(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EBUSY') {
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

function sha256FileSync(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export const PENDING_UPDATE_MARKER_FILE = '.agy-update-pending.json';
const SAFE_BACKUP_DIR_RE = /^\.agy-update-bak-[a-zA-Z0-9_-]+$/;

export interface PendingUpdateMarker {
  jobId: string;
  prevHead: string | null;
  targetHead: string;
  backupDirName: string;
  hadDistBefore: boolean;
  hadNodeModulesBefore: boolean;
  restartMode: SelfUpdateRestartMode;
  createdAt: string;
}

/**
 * Cleans up the preserved self-update backup directory & pending marker once the newly
 * started server process has successfully booted and bound its HTTP listener (R08-04).
 */
export function cleanupCompletedSelfUpdateBackups(projectRoot: string): {
  cleaned: boolean;
  backupDirName?: string;
} {
  const markerPath = path.join(projectRoot, PENDING_UPDATE_MARKER_FILE);
  if (!fs.existsSync(markerPath)) {
    return { cleaned: false };
  }
  let backupDirName: string | undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<PendingUpdateMarker>;
    if (typeof parsed.backupDirName === 'string' && SAFE_BACKUP_DIR_RE.test(parsed.backupDirName)) {
      backupDirName = parsed.backupDirName;
      const backupDir = path.join(projectRoot, backupDirName);
      if (fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }
  } catch {
    // Corrupted marker: still remove marker file without touching any unvalidated path
  }
  try {
    fs.rmSync(markerPath, { force: true });
  } catch {
    // Best-effort marker cleanup
  }
  if (backupDirName) {
    console.log(`[update] New server process is listening; cleaned up previous update backup (${backupDirName}).`);
  }
  return { cleaned: true, backupDirName };
}

/**
 * Spawns a tiny detached Node helper for `SELF_UPDATE_RESTART_MODE=spawn` (unsupervised machines).
 * All parameters are passed via environment variables (zero string interpolation into code):
 * 1. Waits until `oldPid` fully exits so the listening port is freed.
 * 2. Waits 2.5s and probes the port: if an external daemon already respawned the server, exits cleanly.
 * 3. Spawns the updated entry script and polls readiness up to 15s.
 * 4. If the new process exits early or fails to open the port, restores `dist`, `node_modules`, and
 *    clean Git HEAD from `.agy-update-pending.json` + backup dir and respawns the previous version (R08-04).
 */
export function spawnDetachedSelfRestart(options: {
  oldPid: number;
  port: number;
  host: string;
  entryScript: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): void {
  const probeHost =
    !options.host || options.host === '0.0.0.0'
      ? '127.0.0.1'
      : options.host === '::'
        ? '::1'
        : options.host;
  const helperScript = [
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const path = require('node:path');",
    "const { execFileSync, spawn } = require('node:child_process');",
    'const oldPid = Number(process.env.AGY_RESTART_OLD_PID || 0);',
    'const port = Number(process.env.AGY_RESTART_PORT || 3080);',
    "const probeHost = process.env.AGY_RESTART_PROBE_HOST || '127.0.0.1';",
    "const entry = process.env.AGY_RESTART_ENTRY || '';",
    "const cwd = process.env.AGY_RESTART_CWD || process.cwd();",
    "const extraArgv = JSON.parse(process.env.AGY_RESTART_ARGV_JSON || '[]');",
    `const pendingFile = path.join(cwd, '${PENDING_UPDATE_MARKER_FILE}');`,
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const isAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };',
    'const isPortOpen = () => new Promise((resolve) => {',
    '  const sock = net.createConnection({ host: probeHost, port });',
    '  const done = (v) => { sock.destroy(); resolve(v); };',
    '  sock.setTimeout(800, () => done(false));',
    "  sock.once('connect', () => done(true));",
    "  sock.once('error', () => done(false));",
    '});',
    'const moveSafe = (src, dest) => {',
    '  try { fs.renameSync(src, dest); } catch (e) {',
    "    if (e && (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EBUSY')) {",
    '      fs.cpSync(src, dest, { recursive: true });',
    '      fs.rmSync(src, { recursive: true, force: true });',
    '      return;',
    '    }',
    '    throw e;',
    '  }',
    '};',
    'const rollbackPending = () => {',
    '  if (!fs.existsSync(pendingFile)) return false;',
    '  let marker;',
    "  try { marker = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return false; }",
    "  const bakName = marker && typeof marker.backupDirName === 'string' ? marker.backupDirName : '';",
    '  if (!/^\\.agy-update-bak-[a-zA-Z0-9_-]+$/.test(bakName)) return false;',
    '  const bakRoot = path.join(cwd, bakName);',
    '  if (!fs.existsSync(bakRoot)) return false;',
    '  let ok = true;',
    "  const distBak = path.join(bakRoot, 'dist');",
    "  const nmBak = path.join(bakRoot, 'node_modules');",
    "  const liveDist = path.join(cwd, 'dist');",
    "  const liveNm = path.join(cwd, 'node_modules');",
    '  try {',
    '    if (fs.existsSync(distBak)) {',
    '      fs.rmSync(liveDist, { recursive: true, force: true });',
    '      moveSafe(distBak, liveDist);',
    '    }',
    '  } catch { ok = false; }',
    '  try {',
    '    if (fs.existsSync(nmBak)) {',
    '      fs.rmSync(liveNm, { recursive: true, force: true });',
    '      moveSafe(nmBak, liveNm);',
    '    }',
    '  } catch { ok = false; }',
    "  const prevHead = marker && typeof marker.prevHead === 'string' ? marker.prevHead : '';",
    '  if (/^[0-9a-f]{7,64}$/i.test(prevHead)) {',
    '    try {',
    "      const st = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', timeout: 8000, windowsHide: true });",
    '      if (!st.trim()) {',
    "        execFileSync('git', ['reset', '--hard', prevHead], { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true });",
    '      }',
    '    } catch { ok = false; }',
    '  }',
    '  if (ok) {',
    '    try { fs.rmSync(bakRoot, { recursive: true, force: true }); } catch {}',
    '    try { fs.rmSync(pendingFile, { force: true }); } catch {}',
    '  }',
    '  return ok;',
    '};',
    '(async () => {',
    '  const deadline = Date.now() + 15000;',
    '  while (Date.now() < deadline && isAlive(oldPid)) await sleep(200);',
    '  await sleep(2500);',
    '  if (await isPortOpen()) process.exit(0);',
    '  if (!entry) process.exit(1);',
    '  const cleanEnv = { ...process.env };',
    '  delete cleanEnv.AGY_RESTART_OLD_PID;',
    '  delete cleanEnv.AGY_RESTART_PORT;',
    '  delete cleanEnv.AGY_RESTART_PROBE_HOST;',
    '  delete cleanEnv.AGY_RESTART_ENTRY;',
    '  delete cleanEnv.AGY_RESTART_CWD;',
    '  delete cleanEnv.AGY_RESTART_ARGV_JSON;',
    "  const child = spawn(process.execPath, [entry, ...extraArgv], { cwd, env: cleanEnv, detached: true, stdio: 'ignore', windowsHide: true });",
    '  child.unref();',
    '  const readyDeadline = Date.now() + 15000;',
    '  let ready = false;',
    '  while (Date.now() < readyDeadline) {',
    '    if (await isPortOpen()) { ready = true; break; }',
    '    if (child.pid && !isAlive(child.pid)) break;',
    '    await sleep(400);',
    '  }',
    '  if (ready) process.exit(0);',
    '  if (child.pid && isAlive(child.pid)) {',
    '    try { process.kill(child.pid); } catch {}',
    '    await sleep(500);',
    '  }',
    '  if (rollbackPending() && fs.existsSync(entry)) {',
    "    const recovered = spawn(process.execPath, [entry, ...extraArgv], { cwd, env: cleanEnv, detached: true, stdio: 'ignore', windowsHide: true });",
    '    recovered.unref();',
    '  }',
    '  process.exit(1);',
    '})().catch(() => process.exit(1));',
  ].join('\n');

  const child = spawn(process.execPath, ['-e', helperScript], {
    cwd: options.cwd,
    env: {
      ...options.env,
      AGY_RESTART_OLD_PID: String(options.oldPid),
      AGY_RESTART_PORT: String(options.port),
      AGY_RESTART_PROBE_HOST: probeHost,
      AGY_RESTART_ENTRY: options.entryScript,
      AGY_RESTART_CWD: options.cwd,
      AGY_RESTART_ARGV_JSON: JSON.stringify(options.argv),
    },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

export class UpdateService {
  private readonly config: ServerConfig;
  private readonly acp: AcpClient;
  private readonly cli: CliBridge;
  private readonly sessions: SessionManager;
  private readonly runCommand: CommandRunner;
  private readonly fetchRemote: RemoteHttpFetcher;
  private readonly onRestart?: (mode: SelfUpdateRestartMode) => void;
  private readonly restartDelayMs: number;
  private readonly cacheTtlMs: number;
  private readonly errorCacheTtlMs: number;
  private readonly bootId: string;
  private readonly runningWebuiVersion?: string;

  private cachedCheck: { value: UpdateCheckResponse; expiresAt: number } | null = null;
  private inFlightCheck: Promise<UpdateCheckResponse> | null = null;
  private updateInFlight = false;
  private cliMaintenanceActive = false;
  private currentJob: UpdateJobStatus;

  constructor(
    config: ServerConfig,
    acp: AcpClient,
    cli: CliBridge,
    sessions: SessionManager,
    options: UpdateServiceOptions = {}
  ) {
    this.config = config;
    this.acp = acp;
    this.cli = cli;
    this.sessions = sessions;
    this.runCommand = options.runCommand ?? defaultCommandRunner;
    this.fetchRemote =
      options.fetchRemote ??
      ((url, headers, timeoutMs) => fetchGitHubHttpsText(url, headers, this.config.childEnv, timeoutMs));
    this.onRestart = options.onRestart;
    this.restartDelayMs = options.restartDelayMs ?? 1500;
    this.cacheTtlMs = options.cacheTtlMs ?? UPDATE_CHECK_CACHE_TTL_MS;
    this.errorCacheTtlMs = options.errorCacheTtlMs ?? UPDATE_CHECK_ERROR_CACHE_TTL_MS;
    this.bootId = options.bootId ?? crypto.randomBytes(6).toString('hex');
    this.runningWebuiVersion = options.runningWebuiVersion;
    this.currentJob = {
      jobId: null,
      kind: null,
      state: 'idle',
      phase: null,
      startedAt: null,
      finishedAt: null,
      bootId: this.bootId,
    };
  }

  isUpdating(): boolean {
    return this.updateInFlight;
  }

  isCliMaintenanceActive(): boolean {
    return this.cliMaintenanceActive;
  }

  getUpdateStatus(): UpdateJobStatus {
    return { ...this.currentJob };
  }

  private getGitEnv(): NodeJS.ProcessEnv {
    return {
      ...this.config.childEnv,
      GIT_TERMINAL_PROMPT: '0',
    };
  }

  private getRestartMode(): SelfUpdateRestartMode {
    return this.config.selfUpdateRestartMode === 'spawn' ? 'spawn' : 'exit';
  }

  private async getCurrentCliVersion(forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      const acpVer = this.acp.getStatus().version;
      if (acpVer && acpVer !== 'unknown') return acpVer;
    }
    const cliVer = await this.cli.getVersion(forceRefresh);
    if (cliVer && cliVer !== 'unknown') return cliVer;
    return this.acp.getStatus().version || 'unknown';
  }

  private async inspectWebuiGitState(
    fetchRemote: boolean,
    includeReleaseNotes = false
  ): Promise<WebuiUpdateCheckInfo> {
    const projectRoot = this.config.projectRoot;
    const currentVersion = this.runningWebuiVersion || readPackageVersionFromDisk(projectRoot);
    const selfUpdateEnabled = Boolean(this.config.enableSelfUpdate);
    const restartMode = this.getRestartMode();

    const baseInfo: WebuiUpdateCheckInfo = {
      currentVersion,
      latestVersion: null,
      currentCommit: null,
      latestCommit: null,
      branch: null,
      upstream: null,
      isGitRepo: false,
      behindCount: 0,
      aheadCount: 0,
      hasUpdate: false,
      workingTreeClean: true,
      dirtyFiles: [],
      dirtyTruncatedCount: 0,
      canFastForward: false,
      selfUpdateEnabled,
      restartMode,
      commits: [],
      releaseUrl: WEBUI_GITHUB_RELEASES_URL,
      releaseVersion: null,
      publishedAt: null,
      releaseNotes: null,
    };

    const gitEnv = this.getGitEnv();
    try {
      const { stdout } = await this.runCommand('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 8_000,
      });
      if (stdout.trim() !== 'true') {
        return { ...baseInfo, error: '当前目录不是 Git 仓库，请前往 GitHub Releases 手动检查更新' };
      }
    } catch {
      return { ...baseInfo, error: '当前目录不是 Git 仓库或本机未安装 git，请前往 GitHub Releases 手动检查更新' };
    }

    baseInfo.isGitRepo = true;

    try {
      const [branchRes, commitRes, statusRes] = await Promise.all([
        this.runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
        this.runCommand('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
        this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
      ]);
      baseInfo.branch = branchRes.stdout.trim() || null;
      baseInfo.currentCommit = commitRes.stdout.trim() || null;
      const dirtySummary = parseGitStatusDirtySummary(statusRes.stdout);
      baseInfo.dirtyFiles = dirtySummary.files;
      baseInfo.dirtyTruncatedCount = dirtySummary.truncatedCount;
      baseInfo.workingTreeClean = dirtySummary.files.length === 0;
    } catch (err) {
      return {
        ...baseInfo,
        error: `读取本地 Git 状态失败：${extractCommandErrorLogs(err)}`,
      };
    }

    let upstream: string;
    try {
      const upRes = await this.runCommand(
        'git',
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }
      );
      upstream = upRes.stdout.trim();
      if (!upstream || upstream.startsWith('-')) {
        return {
          ...baseInfo,
          error: '当前分支未配置有效的远端跟踪分支（upstream），无法自动比对远端更新',
        };
      }
      baseInfo.upstream = upstream;
    } catch {
      return {
        ...baseInfo,
        error: '当前分支未配置远端跟踪分支（upstream），无法自动比对远端更新',
      };
    }

    if (fetchRemote) {
      const remoteName = upstream.split('/')[0] || 'origin';
      if (!/^[a-zA-Z0-9._-]+$/.test(remoteName) || remoteName.startsWith('-')) {
        return {
          ...baseInfo,
          error: `远端名称格式无效（${remoteName}），已阻止拉取远端元数据`,
        };
      }
      try {
        await this.runCommand('git', ['fetch', '--quiet', '--', remoteName], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 25_000,
        });
      } catch (err) {
        return {
          ...baseInfo,
          error: `拉取远端元数据（git fetch）失败，请检查网络或代理：${extractCommandErrorLogs(err)}`,
        };
      }
    }

    try {
      const [countRes, latestCommitRes] = await Promise.all([
        this.runCommand('git', ['rev-list', '--left-right', '--count', `HEAD...${upstream}`], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
        this.runCommand('git', ['rev-parse', '--short', upstream], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
      ]);
      const parts = countRes.stdout.trim().split(/\s+/);
      const ahead = Number(parts[0] || 0);
      const behind = Number(parts[1] || 0);
      baseInfo.aheadCount = Number.isFinite(ahead) ? ahead : 0;
      baseInfo.behindCount = Number.isFinite(behind) ? behind : 0;
      baseInfo.latestCommit = latestCommitRes.stdout.trim() || null;
      baseInfo.hasUpdate = baseInfo.behindCount > 0;
      baseInfo.canFastForward = baseInfo.behindCount > 0 && baseInfo.aheadCount === 0 && baseInfo.workingTreeClean;
    } catch (err) {
      return {
        ...baseInfo,
        error: `比对远端提交差异失败：${extractCommandErrorLogs(err)}`,
      };
    }

    try {
      const pkgRes = await this.runCommand('git', ['show', `${upstream}:package.json`], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 8_000,
      });
      const parsed = JSON.parse(pkgRes.stdout) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        baseInfo.latestVersion = parsed.version.trim();
      }
    } catch {
      // Optional metadata; commit counts still work
    }

    if (baseInfo.behindCount > 0) {
      try {
        const logRes = await this.runCommand(
          'git',
          ['log', '--format=%h\t%s', `HEAD..${upstream}`, '-n', '10'],
          { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }
        );
        const commits: UpdateCommitItem[] = [];
        for (const line of logRes.stdout.split(/\r?\n/)) {
          const tabIdx = line.indexOf('\t');
          if (tabIdx <= 0) continue;
          commits.push({
            hash: line.slice(0, tabIdx).trim(),
            subject: line.slice(tabIdx + 1).trim(),
          });
        }
        baseInfo.commits = commits;
      } catch {
        // Non-fatal
      }
    }

    if (includeReleaseNotes) {
      // Best-effort fetch of latest GitHub Release notes for AGY WebUI (silent when no releases exist yet)
      try {
        const release = await this.fetchLatestGitHubRelease(
          WEBUI_GITHUB_OWNER,
          WEBUI_GITHUB_REPO,
          WEBUI_GITHUB_RELEASES_URL
        );
        baseInfo.releaseVersion = release.version;
        baseInfo.publishedAt = release.publishedAt;
        baseInfo.releaseNotes = release.releaseNotes;
        baseInfo.releaseUrl = release.releaseUrl;
      } catch {
        // Optional metadata (e.g. 404 before first release or offline); Git status remains authoritative
      }
    }

    return baseInfo;
  }

  private async fetchLatestGitHubRelease(
    owner: string,
    repo: string,
    fallbackReleasesUrl: string
  ): Promise<{
    version: string;
    releaseUrl: string;
    publishedAt: string | null;
    releaseNotes: string | null;
  }> {
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
    const apiRes = await this.fetchRemote(
      apiUrl,
      {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      12_000
    );

    if (apiRes.status === 200) {
      const parsed = JSON.parse(apiRes.body) as {
        tag_name?: unknown;
        html_url?: unknown;
        published_at?: unknown;
        body?: unknown;
      };
      const version = normalizeSemverTag(typeof parsed.tag_name === 'string' ? parsed.tag_name : null);
      if (!version) {
        throw new Error('无法解析远端 Release 版本号');
      }
      const htmlUrl =
        typeof parsed.html_url === 'string' && /^https:\/\/github\.com\//i.test(parsed.html_url)
          ? parsed.html_url
          : fallbackReleasesUrl;
      const publishedAt =
        typeof parsed.published_at === 'string' && parsed.published_at.trim() ? parsed.published_at.trim() : null;
      const releaseNotes =
        typeof parsed.body === 'string' && parsed.body.trim() ? clampReleaseNotes(parsed.body) : null;
      return { version, releaseUrl: htmlUrl, publishedAt, releaseNotes };
    }

    // Fallback to GitHub web latest JSON endpoint when REST API hits per-IP rate limit (403/429)
    if (apiRes.status === 403 || apiRes.status === 429) {
      const webUrl = `https://github.com/${owner}/${repo}/releases/latest`;
      const webRes = await this.fetchRemote(webUrl, { Accept: 'application/json' }, 12_000);
      if (webRes.status === 200) {
        const parsed = JSON.parse(webRes.body) as { tag_name?: unknown };
        const rawTag = typeof parsed.tag_name === 'string' ? parsed.tag_name.trim() : '';
        const version = normalizeSemverTag(rawTag);
        if (!version) {
          throw new Error('无法解析远端 Release 版本号');
        }
        return {
          version,
          releaseUrl: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(rawTag)}`,
          publishedAt: null,
          releaseNotes: null,
        };
      }
      throw new Error(`GitHub Releases 响应异常 (HTTP ${webRes.status})`);
    }

    throw new Error(`GitHub Releases API 响应异常 (HTTP ${apiRes.status})`);
  }

  private async inspectCliReleaseState(): Promise<CliUpdateCheckInfo> {
    const currentVersion = this.cliMaintenanceActive
      ? this.acp.getStatus().version || 'unknown'
      : await this.getCurrentCliVersion(false);

    try {
      const release = await this.fetchLatestGitHubRelease(
        CLI_GITHUB_OWNER,
        CLI_GITHUB_REPO,
        CLI_GITHUB_RELEASES_URL
      );
      const normalizedCurrent = normalizeSemverTag(currentVersion);
      if (!normalizedCurrent) {
        return {
          currentVersion,
          latestVersion: release.version,
          hasUpdate: false,
          publishedAt: release.publishedAt,
          releaseNotes: release.releaseNotes,
          releaseUrl: release.releaseUrl,
          error: '未能识别本机 Antigravity CLI 版本号，无法自动比对远端更新（请检查 agy --version）',
        };
      }
      const hasUpdate = compareSemver(release.version, normalizedCurrent) > 0;
      return {
        currentVersion,
        latestVersion: release.version,
        hasUpdate,
        publishedAt: release.publishedAt,
        releaseNotes: release.releaseNotes,
        releaseUrl: release.releaseUrl,
      };
    } catch (err) {
      const reason = clampLogOutput(err instanceof Error ? err.message : String(err));
      return {
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        publishedAt: null,
        releaseNotes: null,
        releaseUrl: CLI_GITHUB_RELEASES_URL,
        error: `检查 CLI 远端最新版本失败，请检查网络或代理：${reason}`,
      };
    }
  }

  async checkUpdates(forceRefresh = false): Promise<UpdateCheckResponse> {
    const now = Date.now();
    if (!forceRefresh && this.cachedCheck && now < this.cachedCheck.expiresAt) {
      return {
        ...this.cachedCheck.value,
        busy: this.sessions.hasAnyActiveWork(),
        updateInFlight: this.updateInFlight,
      };
    }

    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    const task = (async (): Promise<UpdateCheckResponse> => {
      const [webui, cli] = await Promise.all([
        this.inspectWebuiGitState(true, true),
        this.inspectCliReleaseState(),
      ]);
      const result: UpdateCheckResponse = {
        checkedAt: new Date().toISOString(),
        busy: this.sessions.hasAnyActiveWork(),
        updateInFlight: this.updateInFlight,
        webui,
        cli,
      };
      const hasError = Boolean(webui.error || cli.error);
      const ttl = hasError ? Math.min(this.cacheTtlMs, this.errorCacheTtlMs) : this.cacheTtlMs;
      this.cachedCheck = { value: result, expiresAt: Date.now() + ttl };
      return result;
    })().finally(() => {
      if (this.inFlightCheck === task) {
        this.inFlightCheck = null;
      }
    });

    this.inFlightCheck = task;
    return task;
  }

  /**
   * Validates remote CLI release availability & preconditions before launching an asynchronous
   * `agy update` job (`202 Accepted`). When CLI is already up-to-date, returns immediately (`200`)
   * without disrupting `agy acp` or blindly invoking `agy update`.
   */
  async startCliUpdate(): Promise<UpdateJobStatus> {
    if (this.updateInFlight) {
      throw new UpdateError('已有更新任务正在执行，请稍候完成后再试', 409);
    }
    if (this.sessions.hasAnyActiveWork()) {
      throw new UpdateError('当前有正在运行的会话或待处理审批，请等待完成或中断后再更新 CLI', 409);
    }

    this.updateInFlight = true;
    let cliState: CliUpdateCheckInfo;
    try {
      cliState = await this.inspectCliReleaseState();
      if (cliState.error) {
        throw new UpdateError(cliState.error, 502);
      }
      if (this.sessions.hasAnyActiveWork()) {
        throw new UpdateError('当前有正在运行的会话或待处理审批，请等待完成或中断后再更新 CLI', 409);
      }
    } catch (err) {
      this.updateInFlight = false;
      throw err;
    }

    const jobId = crypto.randomBytes(6).toString('hex');
    const startedAt = new Date().toISOString();

    if (!cliState.hasUpdate) {
      this.currentJob = {
        jobId,
        kind: 'cli',
        state: 'succeeded',
        phase: '已是最新版本',
        startedAt,
        finishedAt: startedAt,
        bootId: this.bootId,
        fromVersion: cliState.currentVersion,
        toVersion: cliState.currentVersion,
        updated: false,
        output: `当前 Antigravity CLI（v${cliState.currentVersion}）已是最新版本，无需更新。`,
      };
      this.updateInFlight = false;
      return this.getUpdateStatus();
    }

    this.cliMaintenanceActive = true;
    this.cli.setMaintenanceBlocked?.(true);
    this.currentJob = {
      jobId,
      kind: 'cli',
      state: 'running',
      phase: `发现新版本 v${cliState.latestVersion}，正在准备更新 Antigravity CLI...`,
      startedAt,
      finishedAt: null,
      bootId: this.bootId,
      fromVersion: cliState.currentVersion,
      output: '',
    };

    void this.runCliUpdateJob(jobId, cliState.currentVersion);
    return this.getUpdateStatus();
  }

  private async runCliUpdateJob(jobId: string, initialFromVersion?: string): Promise<void> {
    let fromVersion = initialFromVersion || 'unknown';
    let output = '';
    let updateFailedErr: unknown = null;
    let resumeWarning: string | undefined;

    try {
      this.cli.setMaintenanceBlocked?.(true);
      if (fromVersion === 'unknown') {
        fromVersion = await this.getCurrentCliVersion(false).catch(() => 'unknown');
        if (this.currentJob.jobId === jobId) {
          this.currentJob = { ...this.currentJob, fromVersion };
        }
      }

      this.currentJob = { ...this.currentJob, phase: '正在暂停 agy acp 并等待进行中的 CLI 查询退出...' };
      const [, cliDrained] = await Promise.all([
        this.acp.stopForMaintenance(),
        typeof this.cli.waitForIdle === 'function' ? this.cli.waitForIdle(15_000) : Promise.resolve(true),
      ]);
      if (!cliDrained) {
        throw new Error(
          '等待已启动的 CLI 查询进程退出超时（15s），为避免 Windows 文件锁冲突已取消本次 agy update，请稍后重试'
        );
      }

      this.currentJob = { ...this.currentJob, phase: '正在执行 agy update...' };
      const res = await this.runCommand(this.config.agyBin, ['update'], {
        cwd: this.config.projectRoot,
        env: this.config.childEnv,
        timeoutMs: 120_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      output = clampLogOutput([res.stdout, res.stderr].filter((s) => s.trim()).join('\n'));
    } catch (err) {
      updateFailedErr = err;
      output = extractCommandErrorLogs(err);
    } finally {
      this.cli.clearVersionCache();
      this.currentJob = { ...this.currentJob, phase: '正在恢复 agy acp 服务连接...', output };
      try {
        await this.acp.resumeAfterMaintenance();
      } catch (resumeErr) {
        const reason = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
        console.error('[update] Failed to resume ACP after CLI update:', reason);
        resumeWarning = `CLI 更新执行完成，但自动恢复 agy acp 连接失败（${reason}），请稍后检查本机服务状态或手动重启`;
      }
      this.cliMaintenanceActive = false;
      this.cli.setMaintenanceBlocked?.(false);
    }

    try {
      if (updateFailedErr) {
        const msg = output || (updateFailedErr instanceof Error ? updateFailedErr.message : String(updateFailedErr));
        this.currentJob = {
          ...this.currentJob,
          state: 'failed',
          phase: 'CLI 更新失败',
          finishedAt: new Date().toISOString(),
          fromVersion,
          output,
          error: `执行 agy update 失败：${msg}`,
          warning: resumeWarning,
        };
      } else {
        const toVersion = await this.getCurrentCliVersion(true).catch(() => fromVersion);
        const updated = toVersion !== 'unknown' && fromVersion !== toVersion;
        const finalOutput =
          output || (toVersion === fromVersion ? `当前已是最新版本 (v${toVersion})` : `已更新至 v${toVersion}`);
        this.currentJob = {
          ...this.currentJob,
          state: 'succeeded',
          phase: resumeWarning ? 'CLI 更新已完成（ACP 恢复告警）' : 'CLI 更新完成',
          finishedAt: new Date().toISOString(),
          fromVersion,
          toVersion,
          updated,
          output: finalOutput,
          warning: resumeWarning,
        };
      }
    } finally {
      this.cachedCheck = null;
      this.updateInFlight = false;
    }
  }

  /**
   * Validates gates & Git preconditions synchronously, then launches an asynchronous WebUI
   * pull/install/build/restart job so HTTP callers receive `202 Accepted` immediately.
   */
  async startWebuiUpdate(): Promise<UpdateJobStatus> {
    if (!this.config.enableSelfUpdate) {
      throw new UpdateError(
        '未启用 WebUI 一键自更新：请在项目 .env 中设置 ENABLE_SELF_UPDATE=true 并重启服务后再试，或复制页面命令手动更新',
        403
      );
    }
    if (this.updateInFlight) {
      throw new UpdateError('已有更新任务正在执行，请稍候完成后再试', 409);
    }
    if (this.sessions.hasAnyActiveWork()) {
      throw new UpdateError('当前有正在运行的会话或待处理审批，请等待完成或中断后再更新 WebUI', 409);
    }

    // Acquire single-flight + maintenance admission lock BEFORE awaiting git fetch
    this.updateInFlight = true;
    const restartMode = this.getRestartMode();
    let state: WebuiUpdateCheckInfo;

    try {
      state = await this.inspectWebuiGitState(true, false);
      if (!state.isGitRepo || state.error) {
        throw new UpdateError(state.error || '当前目录不是有效的 Git 仓库，无法自动更新', 400);
      }
      if (!state.workingTreeClean) {
        const extra = (state.dirtyTruncatedCount ?? 0) > 0 ? ` 等共 ${state.dirtyFiles.length + (state.dirtyTruncatedCount ?? 0)} 个文件` : state.dirtyFiles.length > 5 ? ' 等' : '';
        throw new UpdateError(
          `检测到本地源码有未提交改动（${state.dirtyFiles.slice(0, 5).join(', ')}${extra}），请先提交或暂存后再更新`,
          409
        );
      }
      if (state.aheadCount > 0) {
        throw new UpdateError(
          `当前分支领先远端 ${state.aheadCount} 个未推送提交，无法快进更新（--ff-only），请手动处理后再试`,
          409
        );
      }
      if (this.sessions.hasAnyActiveWork()) {
        throw new UpdateError('当前有正在运行的会话或待处理审批，请等待完成或中断后再更新 WebUI', 409);
      }
    } catch (err) {
      this.updateInFlight = false;
      throw err;
    }

    const jobId = crypto.randomBytes(6).toString('hex');
    const startedAt = new Date().toISOString();

    if (state.behindCount === 0) {
      this.currentJob = {
        jobId,
        kind: 'webui',
        state: 'succeeded',
        phase: '已是最新版本',
        startedAt,
        finishedAt: startedAt,
        bootId: this.bootId,
        fromVersion: state.currentVersion,
        toVersion: state.currentVersion,
        fromCommit: state.currentCommit,
        toCommit: state.currentCommit,
        updated: false,
        restarting: false,
        restartMode,
        output: '当前 WebUI 已是最新版本，无需更新。',
      };
      this.updateInFlight = false;
      return this.getUpdateStatus();
    }

    this.currentJob = {
      jobId,
      kind: 'webui',
      state: 'running',
      phase: '准备拉取远端代码并备份现有产物...',
      startedAt,
      finishedAt: null,
      bootId: this.bootId,
      fromVersion: state.currentVersion,
      fromCommit: state.currentCommit,
      restartMode,
      output: '',
    };

    void this.runWebuiUpdateJob(jobId, state, restartMode);
    return this.getUpdateStatus();
  }

  private async runWebuiUpdateJob(
    jobId: string,
    state: WebuiUpdateCheckInfo,
    restartMode: SelfUpdateRestartMode
  ): Promise<void> {
    const projectRoot = this.config.projectRoot;
    const gitEnv = this.getGitEnv();
    const npmEnv = buildNpmEnv(this.config.childEnv);
    const logs: string[] = [];
    const liveDistDir = path.join(projectRoot, 'dist');
    const liveNodeModulesDir = path.join(projectRoot, 'node_modules');
    const stagingDir = path.join(projectRoot, `.agy-update-stage-${jobId}`);
    const backupRoot = path.join(projectRoot, `.agy-update-bak-${jobId}`);
    const distBackupDir = path.join(backupRoot, 'dist');
    const nmBackupDir = path.join(backupRoot, 'node_modules');

    const hadDistBefore = fs.existsSync(path.join(liveDistDir, 'client', 'index.html'));
    const hadServerDistBefore = fs.existsSync(path.join(liveDistDir, 'server', 'server', 'index.js'));
    const hadNodeModulesBefore = fs.existsSync(liveNodeModulesDir);

    let prevHead: string | null = null;
    let worktreeAdded = false;
    let linkedStagedNodeModules = false;
    let gitAdvanced = false;
    let nodeModulesSwapped = false;
    let distSwapped = false;
    let npmInstallAttempted = false;
    let restartScheduled = false;
    let preserveBackupForManualRecovery = false;
    let preserveBackupUntilBoot = false;

    const flushLogs = (phase?: string) => {
      if (this.currentJob.jobId !== jobId) return;
      this.currentJob = {
        ...this.currentJob,
        ...(phase ? { phase } : {}),
        output: clampLogOutput(logs.join('\n')),
      };
    };

    try {
      const upstreamRef = state.upstream || 'origin/main';
      const [headRes, targetRes] = await Promise.all([
        this.runCommand('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }),
        this.runCommand('git', ['rev-parse', upstreamRef], { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }),
      ]);
      const parsedHead = headRes.stdout.trim();
      const targetHead = targetRes.stdout.trim();
      if (/^[0-9a-f]{7,64}$/i.test(parsedHead)) {
        prevHead = parsedHead;
      }
      if (!/^[0-9a-f]{7,64}$/i.test(targetHead)) {
        throw new Error(`无法解析远端目标提交哈希（${upstreamRef}）`);
      }

      // Stage 1: Build & verify completely inside an isolated git worktree so live dist/,
      // node_modules/, Git HEAD, and any concurrent local edits remain untouched on failure (R01-05).
      flushLogs('正在创建隔离构建工作区 (git worktree)...');
      logs.push(`$ git worktree add --detach ${path.basename(stagingDir)} ${targetHead.slice(0, 12)}`);
      await this.runCommand('git', ['worktree', 'add', '--detach', stagingDir, targetHead], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 30_000,
      });
      worktreeAdded = true;

      const liveLockHash = sha256FileSync(path.join(projectRoot, 'package-lock.json'));
      const stagedLockHash = sha256FileSync(path.join(stagingDir, 'package-lock.json'));
      const lockChanged = liveLockHash !== stagedLockHash;
      const stagedNodeModulesDir = path.join(stagingDir, 'node_modules');
      const npmCmd = resolveNpmCommand();

      if (lockChanged) {
        npmInstallAttempted = true;
        const npmArgs = stagedLockHash ? ['ci'] : ['install'];
        logs.push(`$ npm ${npmArgs.join(' ')} (staging)`);
        flushLogs(`检测到依赖变更，正在隔离目录执行 npm ${npmArgs.join(' ')}...`);
        const installRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, ...npmArgs], {
          cwd: stagingDir,
          env: npmEnv,
          timeoutMs: 180_000,
        });
        if (installRes.stdout.trim()) logs.push(installRes.stdout.trim());
        if (installRes.stderr.trim()) logs.push(installRes.stderr.trim());
        flushLogs();
      } else if (hadNodeModulesBefore && !fs.existsSync(stagedNodeModulesDir)) {
        fs.symlinkSync(
          liveNodeModulesDir,
          stagedNodeModulesDir,
          process.platform === 'win32' ? 'junction' : 'dir'
        );
        linkedStagedNodeModules = true;
      }

      logs.push('$ npm run build (staging)');
      flushLogs('正在隔离目录构建前端与服务端 (npm run build)...');
      const buildRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, 'run', 'build'], {
        cwd: stagingDir,
        env: npmEnv,
        timeoutMs: 180_000,
      });
      if (buildRes.stdout.trim()) logs.push(buildRes.stdout.trim());
      if (buildRes.stderr.trim()) logs.push(buildRes.stderr.trim());
      flushLogs();

      const stagedDistDir = path.join(stagingDir, 'dist');
      const stagedClientIndex = path.join(stagedDistDir, 'client', 'index.html');
      const stagedServerEntry = path.join(stagedDistDir, 'server', 'server', 'index.js');
      if (!fs.existsSync(stagedClientIndex)) {
        throw new Error('隔离构建产物缺少 dist/client/index.html，已中止切换');
      }
      if (hadServerDistBefore && !fs.existsSync(stagedServerEntry)) {
        throw new Error('隔离构建产物缺少 dist/server/server/index.js，已中止切换');
      }
      if (fs.existsSync(stagedServerEntry)) {
        logs.push('$ node --check dist/server/server/index.js (staging)');
        flushLogs('正在校验新版本服务端入口语法...');
        await this.runCommand(process.execPath, ['--check', stagedServerEntry], {
          cwd: stagingDir,
          env: npmEnv,
          timeoutMs: 15_000,
        });
        logs.push('$ node dist/server/server/index.js --self-check (staging)');
        flushLogs('正在隔离目录执行新版本启动自检 (--self-check)...');
        const selfCheckRes = await this.runCommand(process.execPath, [stagedServerEntry, '--self-check'], {
          cwd: stagingDir,
          env: {
            ...npmEnv,
            AUTH_TOKEN: npmEnv.AUTH_TOKEN || 'self-check-ephemeral-token-1234',
          },
          timeoutMs: 15_000,
        });
        if (!selfCheckRes.stdout.includes('AGY_SELF_CHECK_OK')) {
          throw new Error(
            `隔离启动自检未返回就绪标记：${clampLogOutput(selfCheckRes.stdout || selfCheckRes.stderr || 'empty output')}`
          );
        }
      }

      // Pre-swap guards: verify no sessions started AND no local tracked edits appeared mid-build
      if (this.sessions.hasAnyActiveWork()) {
        throw new UpdateError(
          '隔离构建已完成，但检测到活跃会话或待处理审批，已中止切换（原有运行版本未受影响），请待空闲后重试。',
          409
        );
      }
      const [statusAfterBuild, headAfterBuild] = await Promise.all([
        this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
        this.runCommand('git', ['rev-parse', 'HEAD'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
      ]);
      const dirtyAfterBuild = parseGitStatusDirtySummary(statusAfterBuild.stdout);
      if (dirtyAfterBuild.files.length > 0) {
        throw new UpdateError(
          `构建期间检测到本地源码出现新的未提交改动（${dirtyAfterBuild.files.slice(0, 5).join(', ')}），已中止切换并保留您的本地修改。`,
          409
        );
      }
      if (prevHead && headAfterBuild.stdout.trim() !== prevHead) {
        throw new UpdateError('构建期间本地 Git HEAD 已变更，已中止切换以防覆盖本地提交。', 409);
      }

      // Stage 2: Atomic swap into live projectRoot (pinned to the exact verified targetHead)
      flushLogs('隔离构建校验通过，正在切换新版本产物...');
      fs.mkdirSync(backupRoot, { recursive: true });

      logs.push(`$ git merge --ff-only ${targetHead.slice(0, 12)}`);
      const mergeRes = await this.runCommand('git', ['merge', '--ff-only', targetHead], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 30_000,
      });
      gitAdvanced = true;
      if (mergeRes.stdout.trim()) logs.push(mergeRes.stdout.trim());
      if (mergeRes.stderr.trim()) logs.push(mergeRes.stderr.trim());

      if (lockChanged && fs.existsSync(stagedNodeModulesDir)) {
        if (fs.existsSync(liveNodeModulesDir)) {
          moveDirSafe(liveNodeModulesDir, nmBackupDir);
        }
        moveDirSafe(stagedNodeModulesDir, liveNodeModulesDir);
        nodeModulesSwapped = true;
      }

      if (fs.existsSync(liveDistDir)) {
        moveDirSafe(liveDistDir, distBackupDir);
      }
      moveDirSafe(stagedDistDir, liveDistDir);
      distSwapped = true;

      // Read updated version directly from disk WITHOUT mutating the running process's cached version
      const toVersion = readPackageVersionFromDisk(projectRoot);
      let toCommit = state.latestCommit;
      try {
        const newHeadRes = await this.runCommand('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        });
        toCommit = newHeadRes.stdout.trim() || toCommit;
      } catch {
        // Keep latestCommit fallback
      }

      this.cachedCheck = null;
      if (this.onRestart) {
        const pendingMarker: PendingUpdateMarker = {
          jobId,
          prevHead,
          targetHead,
          backupDirName: path.basename(backupRoot),
          hadDistBefore,
          hadNodeModulesBefore,
          restartMode,
          createdAt: new Date().toISOString(),
        };
        fs.writeFileSync(
          path.join(projectRoot, PENDING_UPDATE_MARKER_FILE),
          `${JSON.stringify(pendingMarker, null, 2)}\n`,
          'utf8'
        );
        preserveBackupUntilBoot = true;
        restartScheduled = true;
        this.currentJob = {
          ...this.currentJob,
          state: 'restarting',
          phase: '构建成功，正在重启服务...',
          finishedAt: new Date().toISOString(),
          updated: true,
          restarting: true,
          restartMode,
          toVersion,
          toCommit,
          output: clampLogOutput(logs.join('\n')),
        };
        const restartFn = this.onRestart;
        setTimeout(() => restartFn(restartMode), this.restartDelayMs).unref();
      } else {
        this.currentJob = {
          ...this.currentJob,
          state: 'succeeded',
          phase: '构建完成',
          finishedAt: new Date().toISOString(),
          updated: true,
          restarting: false,
          restartMode,
          toVersion,
          toCommit,
          output: clampLogOutput(logs.join('\n')),
        };
      }
    } catch (err) {
      const detail = err instanceof UpdateError ? err.message : extractCommandErrorLogs(err);
      if (detail) logs.push(detail);

      const touchedLiveTree = gitAdvanced || nodeModulesSwapped || distSwapped;
      let rolledBack = !touchedLiveTree;

      if (touchedLiveTree) {
        flushLogs('产物切换失败，正在回退并校验旧版本完整性...');
        let distRestored = true;
        let nmRestored = true;
        let gitRestored = true;

        try {
          if (fs.existsSync(distBackupDir)) {
            fs.rmSync(liveDistDir, { recursive: true, force: true });
            moveDirSafe(distBackupDir, liveDistDir);
          }
        } catch (rbErr) {
          distRestored = false;
          logs.push(`[rollback dist failed] ${extractCommandErrorLogs(rbErr)}`);
        }

        try {
          if (fs.existsSync(nmBackupDir)) {
            fs.rmSync(liveNodeModulesDir, { recursive: true, force: true });
            moveDirSafe(nmBackupDir, liveNodeModulesDir);
          }
        } catch (rbErr) {
          nmRestored = false;
          logs.push(`[rollback node_modules failed] ${extractCommandErrorLogs(rbErr)}`);
        }

        if (gitAdvanced && prevHead) {
          try {
            const stRes = await this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
              cwd: projectRoot,
              env: gitEnv,
              timeoutMs: 8_000,
            });
            const unexpectedDirty = parseGitStatusDirtySummary(stRes.stdout).files;
            if (unexpectedDirty.length > 0) {
              gitRestored = false;
              logs.push(
                `[rollback skipped git reset] 检测到本地跟踪文件有未提交改动（${unexpectedDirty.slice(0, 5).join(', ')}），为避免丢失修改未执行 git reset --hard。`
              );
            } else {
              logs.push(`$ git reset --hard ${prevHead} (rollback)`);
              await this.runCommand('git', ['reset', '--hard', prevHead], {
                cwd: projectRoot,
                env: gitEnv,
                timeoutMs: 15_000,
              });
            }
          } catch (rbErr) {
            gitRestored = false;
            logs.push(`[rollback git failed] ${extractCommandErrorLogs(rbErr)}`);
          }
        }

        const oldClientIntact = !hadDistBefore || fs.existsSync(path.join(liveDistDir, 'client', 'index.html'));
        const oldServerIntact =
          !hadServerDistBefore || fs.existsSync(path.join(liveDistDir, 'server', 'server', 'index.js'));
        const oldNmIntact = !hadNodeModulesBefore || fs.existsSync(liveNodeModulesDir);
        rolledBack = distRestored && nmRestored && gitRestored && oldClientIntact && oldServerIntact && oldNmIntact;
        if (rolledBack) {
          logs.push('[rollback] 已完整恢复旧版本源码、依赖与 dist 产物，并通过启动产物校验。');
        } else {
          preserveBackupForManualRecovery = true;
          logs.push(`[rollback incomplete] 备份目录已保留在 ${path.basename(backupRoot)}，请在终端检查后手动恢复。`);
        }
      } else {
        logs.push('[staging] 隔离构建阶段已中止，运行中的旧版本源码、依赖与 dist 产物均未被修改。');
      }

      const summaryReason = detail || (err instanceof Error ? err.message : String(err));
      const npmHint = npmInstallAttempted ? '；如依赖安装中途中断，可稍后重试或在终端手动执行 npm ci' : '';
      const errorMessage = !touchedLiveTree
        ? `WebUI 隔离构建未通过（运行中的旧版本、依赖与本地文件均未受影响${npmHint}）：${summaryReason}`
        : rolledBack
          ? `WebUI 切换失败，已完整回退至更新前版本并校验旧产物完好（可稍后重试${npmHint}）：${summaryReason}`
          : `WebUI 更新失败且回滚未完全通过完整性校验，请在终端检查仓库、node_modules 与 dist 状态：${summaryReason}`;

      this.cachedCheck = null;
      this.currentJob = {
        ...this.currentJob,
        state: 'failed',
        phase: !touchedLiveTree ? '隔离构建失败（旧版本未受影响）' : rolledBack ? '更新失败（已完整回退）' : '更新失败（需人工检查）',
        finishedAt: new Date().toISOString(),
        updated: false,
        restarting: false,
        rolledBack,
        output: clampLogOutput(logs.join('\n')),
        error: errorMessage,
      };
    } finally {
      if (linkedStagedNodeModules) {
        try {
          fs.unlinkSync(path.join(stagingDir, 'node_modules'));
        } catch {
          // Best-effort junction/symlink unlink before removing staging worktree
        }
      }
      if (worktreeAdded) {
        try {
          await this.runCommand('git', ['worktree', 'remove', '--force', stagingDir], {
            cwd: projectRoot,
            env: gitEnv,
            timeoutMs: 15_000,
          });
        } catch {
          // Fallback to direct rmSync below
        }
      }
      if (fs.existsSync(stagingDir)) {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Best-effort staging cleanup
        }
      }
      if (!preserveBackupForManualRecovery && !preserveBackupUntilBoot && fs.existsSync(backupRoot)) {
        try {
          fs.rmSync(backupRoot, { recursive: true, force: true });
        } catch {
          // Best-effort backup cleanup
        }
      }
      if (!restartScheduled) {
        this.updateInFlight = false;
      }
    }
  }
}
