import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ALLOWED_GITHUB_HOSTS = new Set(['api.github.com', 'github.com']);
const MAX_REMOTE_JSON_BYTES = 256 * 1024;
const MAX_RELEASE_NOTES_CHARS = 2_500;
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

export const defaultCommandRunner: CommandRunner = async (command, args, options) => {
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

export function clampReleaseNotes(raw: string): string {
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

export function extractCommandErrorLogs(err: unknown): string {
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
