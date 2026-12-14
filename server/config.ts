import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import type {
  ContextUsage,
  SelfUpdateRestartMode,
  WebuiContextSettings,
  WorkspaceInfo,
} from '../shared/protocol.js';
import { parseTrustProxyMode, type TrustProxyMode } from './auth.js';

export interface ServerConfig {
  host: string;
  port: number;
  authToken: string;
  authTokenGenerated: boolean;
  authTokenWeak: boolean;
  authTokenFile: string;
  allowedOrigins: string[];
  trustProxy?: TrustProxyMode;
  authGlobalMaxFailures?: number;
  authGlobalWindowMs?: number;
  sessionSizeWaitMs?: number;
  sessionSizeRefreshWaitMs?: number;
  agyBin: string;
  agySettingsPath: string;
  webuiSettingsPath?: string;
  applyCliPermissions: boolean;
  extraWorkspaces: string[];
  allowAnyWorkspace?: boolean;
  extraLogDirs?: string[];
  processPerSession: boolean;
  quotaCacheTtlMs: number;
  updateCheckCacheTtlMs?: number;
  enableSelfUpdate?: boolean;
  selfUpdateRestartMode?: SelfUpdateRestartMode;
  projectRoot: string;
  runtimeRoot?: string;
  childEnv: NodeJS.ProcessEnv;
  proxySummary: string;
}

const COMMON_WEAK_TOKENS = new Set([
  'admin',
  'admin123',
  'admin1234',
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password123',
  'qwerty',
  'qwerty123',
  'changeme',
  'secret',
  'token',
  'test',
  'test123',
  'root',
  'agy',
  'agy-webui',
]);

export function isWeakAuthToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 12) return true;
  return COMMON_WEAK_TOKENS.has(trimmed.toLowerCase());
}

/**
 * Normalizes a filesystem path from either OS-native format or ACP format
 * (ACP on Windows returns paths like "/D:/Projects/foo").
 */
export function toNativePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let cleaned = trimmed;
  if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return path.resolve(cleaned);
}

/**
 * Produces a canonical comparison key for a workspace path.
 * On Windows: forward slashes, lowercase drive + path, no trailing slash (except root).
 * On POSIX: resolved absolute path, no trailing slash (except root).
 */
export function normalizeWorkspacePath(raw: string, platform: NodeJS.Platform = process.platform): string {
  let cleaned = raw.trim();
  if (!cleaned) return '';
  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  const resolved = platform === 'win32' ? path.win32.resolve(cleaned) : path.posix.resolve(cleaned);
  let normalized = resolved.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseCliArgs(argv: string[]): { host?: string; port?: number } {
  const result: { host?: string; port?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      result.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      result.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0 && n <= 65535) result.port = n;
    } else if (arg.startsWith('--port=')) {
      const n = Number(arg.slice('--port='.length));
      if (Number.isInteger(n) && n > 0 && n <= 65535) result.port = n;
    }
  }
  return result;
}

function isAgyWebuiRoot(dir: string): boolean {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
    return parsed.name === 'agy-webui';
  } catch {
    return false;
  }
}

export function resolveProjectRoot(startDir: string = import.meta.dirname): string {
  // Walk upward from compiled/source module dir looking for this project's package.json
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (isAgyWebuiRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const cwdPkg = path.resolve(process.cwd(), 'package.json');
  if (fs.existsSync(cwdPkg)) return process.cwd();
  return path.resolve(import.meta.dirname, '..');
}

const cachedWebuiVersions = new Map<string, string>();

/**
 * Reads `package.json` version directly from disk without mutating the running process's
 * frozen version cache (safe to call after `git pull` during self-update).
 */
export function readPackageVersionFromDisk(projectRoot?: string): string {
  const root = projectRoot || resolveProjectRoot();
  try {
    const pkgPath = path.join(root, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback below
  }
  return '0.1.0';
}

/**
 * Returns the WebUI version frozen for this running process (cached once per `projectRoot`).
 * When `forceRefresh` is true, reads directly from disk without overwriting the process cache.
 */
export function readWebuiVersion(projectRoot?: string, forceRefresh = false): string {
  const root = projectRoot || resolveProjectRoot();
  if (forceRefresh) {
    return readPackageVersionFromDisk(root);
  }
  const cached = cachedWebuiVersions.get(root);
  if (cached) return cached;
  const version = readPackageVersionFromDisk(root);
  cachedWebuiVersions.set(root, version);
  return version;
}

function resolveOrCreateAuthToken(projectRoot: string): { token: string; generated: boolean; tokenFile: string } {
  const tokenFile = path.join(projectRoot, '.agy-webui.token');
  const fromEnv = process.env.AUTH_TOKEN?.trim();
  if (fromEnv) {
    return { token: fromEnv, generated: false, tokenFile };
  }
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 16) {
      return { token: existing, generated: false, tokenFile };
    }
  }
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return { token: generated, generated: true, tokenFile };
}

export function loadServerConfig(argv: string[] = process.argv.slice(2)): ServerConfig {
  const detectedRoot = resolveProjectRoot();
  const envDataRoot = process.env.AGY_WEBUI_DATA_ROOT?.trim();
  const projectRoot =
    envDataRoot && isAgyWebuiRoot(path.resolve(envDataRoot)) ? path.resolve(envDataRoot) : detectedRoot;
  const envRuntimeRoot = process.env.AGY_WEBUI_RUNTIME_ROOT?.trim();
  const runtimeRoot =
    envRuntimeRoot && isAgyWebuiRoot(path.resolve(envRuntimeRoot)) ? path.resolve(envRuntimeRoot) : detectedRoot;
  dotenv.config({ path: path.join(projectRoot, '.env') });

  const cli = parseCliArgs(argv);
  const host = cli.host || process.env.HOST?.trim() || '127.0.0.1';
  const envPort = Number(process.env.PORT);
  const port = cli.port || (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 3080);
  const { token, generated, tokenFile } = resolveOrCreateAuthToken(projectRoot);
  const authTokenWeak = isWeakAuthToken(token);
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const parsedTrustProxy = parseTrustProxyMode(process.env.TRUST_PROXY);
  if (parsedTrustProxy.invalidRaw) {
    console.warn(
      `[config] Unrecognized TRUST_PROXY="${parsedTrustProxy.invalidRaw}"; falling back to "loopback" (valid: off, loopback, cloudflare)`
    );
  }
  const trustProxy = parsedTrustProxy.mode;
  const rawGlobalMax = Number(process.env.AUTH_GLOBAL_MAX_FAILURES);
  const authGlobalMaxFailures =
    Number.isFinite(rawGlobalMax) && rawGlobalMax >= 15 ? Math.floor(rawGlobalMax) : 60;
  const rawGlobalWinSec = Number(process.env.AUTH_GLOBAL_WINDOW_SEC);
  const authGlobalWindowMs =
    (Number.isFinite(rawGlobalWinSec) && rawGlobalWinSec >= 10 ? Math.floor(rawGlobalWinSec) : 60) * 1000;
  const rawSizeWait = process.env.SESSION_SIZE_WAIT_MS?.trim();
  const parsedSizeWait = rawSizeWait !== undefined && rawSizeWait !== '' ? Number(rawSizeWait) : Number.NaN;
  const sessionSizeWaitMs =
    Number.isFinite(parsedSizeWait) && parsedSizeWait >= 0 && parsedSizeWait <= 8000
      ? Math.floor(parsedSizeWait)
      : 500;
  const rawSizeRefreshWait = process.env.SESSION_SIZE_REFRESH_WAIT_MS?.trim();
  const parsedSizeRefreshWait =
    rawSizeRefreshWait !== undefined && rawSizeRefreshWait !== '' ? Number(rawSizeRefreshWait) : Number.NaN;
  const sessionSizeRefreshWaitMs =
    Number.isFinite(parsedSizeRefreshWait) && parsedSizeRefreshWait >= 0 && parsedSizeRefreshWait <= 8000
      ? Math.floor(parsedSizeRefreshWait)
      : 2000;
  const defaultBin = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const agyBin = process.env.AGY_BIN?.trim() || defaultBin;
  const agySettingsPath =
    process.env.AGY_SETTINGS_PATH?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  const rawApplyPerms = (process.env.APPLY_CLI_PERMISSIONS ?? 'true').trim().toLowerCase();
  const applyCliPermissions = rawApplyPerms !== 'false' && rawApplyPerms !== '0';
  const rawAllowAnyWs = (process.env.ALLOW_ANY_WORKSPACE ?? 'false').trim().toLowerCase();
  const allowAnyWorkspace = rawAllowAnyWs === 'true' || rawAllowAnyWs === '1';
  const extraWorkspaces = (process.env.EXTRA_WORKSPACES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const extraLogDirs = (process.env.EXTRA_LOG_DIRS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const processPerSession = process.env.AGY_ACP_PROCESS_PER_SESSION?.trim().toLowerCase() === 'true';
  const ttlSec = Number(process.env.QUOTA_CACHE_TTL_SEC);
  const quotaCacheTtlMs = (Number.isFinite(ttlSec) && ttlSec >= 60 ? ttlSec : 300) * 1000;
  const updateTtlSec = Number(process.env.UPDATE_CHECK_CACHE_TTL_SEC);
  const updateCheckCacheTtlMs = (Number.isFinite(updateTtlSec) && updateTtlSec >= 60 ? updateTtlSec : 1800) * 1000;
  const rawEnableSelfUpdate = (process.env.ENABLE_SELF_UPDATE ?? 'false').trim().toLowerCase();
  const enableSelfUpdate = rawEnableSelfUpdate === 'true' || rawEnableSelfUpdate === '1';
  const rawRestartMode = (process.env.SELF_UPDATE_RESTART_MODE ?? 'exit').trim().toLowerCase();
  let selfUpdateRestartMode: SelfUpdateRestartMode = 'exit';
  if (rawRestartMode === 'exit' || rawRestartMode === 'spawn') {
    selfUpdateRestartMode = rawRestartMode;
  } else if (rawRestartMode) {
    console.warn(
      `[config] Unrecognized SELF_UPDATE_RESTART_MODE="${rawRestartMode}"; falling back to "exit" (valid: exit, spawn)`
    );
  }
  const { childEnv, proxySummary } = resolveChildProxyEnv(process.env);

  return {
    host,
    port,
    authToken: token,
    authTokenGenerated: generated,
    authTokenWeak,
    authTokenFile: tokenFile,
    allowedOrigins,
    trustProxy,
    authGlobalMaxFailures,
    authGlobalWindowMs,
    sessionSizeWaitMs,
    sessionSizeRefreshWaitMs,
    agyBin,
    agySettingsPath,
    webuiSettingsPath: path.join(projectRoot, '.agy-webui.settings.json'),
    applyCliPermissions,
    allowAnyWorkspace,
    extraWorkspaces,
    extraLogDirs,
    processPerSession,
    quotaCacheTtlMs,
    updateCheckCacheTtlMs,
    enableSelfUpdate,
    selfUpdateRestartMode,
    projectRoot,
    runtimeRoot,
    childEnv,
    proxySummary,
  };
}

function ensureProxyScheme(raw: string, defaultScheme: 'http' | 'socks5' = 'http'): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return `${defaultScheme}://${trimmed}`;
}

/**
 * Parses Windows WinINET `ProxyServer` registry value into HTTP/HTTPS proxy URLs.
 * Supports both `"127.0.0.1:20808"` and `"http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891"`.
 */
export function parseWindowsProxyServer(raw: string): { httpProxy?: string; httpsProxy?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  if (!trimmed.includes('=')) {
    const url = ensureProxyScheme(trimmed, 'http');
    return { httpProxy: url, httpsProxy: url };
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  for (const part of trimmed.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (!val) continue;
    if (key === 'http') httpProxy = ensureProxyScheme(val, 'http');
    else if (key === 'https') httpsProxy = ensureProxyScheme(val, 'http');
    else if (key === 'socks' || key === 'socks5') socksProxy = ensureProxyScheme(val, 'socks5');
  }

  return {
    httpProxy: httpProxy || httpsProxy || socksProxy,
    httpsProxy: httpsProxy || httpProxy || socksProxy,
  };
}

function detectWindowsSystemProxy(): { httpProxy?: string; httpsProxy?: string } {
  if (process.platform !== 'win32') return {};
  try {
    const stdout = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true }
    );
    const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) return {};
    const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!serverMatch) return {};
    return parseWindowsProxyServer(serverMatch[1].trim());
  } catch {
    return {};
  }
}

export function resolveChildProxyEnv(baseEnv: NodeJS.ProcessEnv): {
  childEnv: NodeJS.ProcessEnv;
  proxySummary: string;
} {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const explicit = (baseEnv.AGY_PROXY || '').trim();

  if (explicit.toLowerCase() === 'direct' || explicit.toLowerCase() === 'none') {
    delete childEnv.HTTP_PROXY;
    delete childEnv.HTTPS_PROXY;
    delete childEnv.ALL_PROXY;
    delete childEnv.http_proxy;
    delete childEnv.https_proxy;
    delete childEnv.all_proxy;
    return { childEnv, proxySummary: 'direct (AGY_PROXY=direct)' };
  }

  if (explicit) {
    const url = ensureProxyScheme(explicit, 'http');
    childEnv.HTTP_PROXY = url;
    childEnv.HTTPS_PROXY = url;
    childEnv.NO_PROXY = childEnv.NO_PROXY || 'localhost,127.0.0.1,::1';
    return { childEnv, proxySummary: `${url} (from AGY_PROXY)` };
  }

  const existingHttp = baseEnv.HTTPS_PROXY || baseEnv.https_proxy || baseEnv.HTTP_PROXY || baseEnv.http_proxy || baseEnv.ALL_PROXY || baseEnv.all_proxy;
  if (existingHttp) {
    return { childEnv, proxySummary: `${existingHttp} (from environment)` };
  }

  // Go binaries (like agy.exe) do not read Windows WinINET system proxy automatically.
  const winProxy = detectWindowsSystemProxy();
  if (winProxy.httpsProxy || winProxy.httpProxy) {
    if (winProxy.httpProxy) childEnv.HTTP_PROXY = winProxy.httpProxy;
    if (winProxy.httpsProxy) childEnv.HTTPS_PROXY = winProxy.httpsProxy;
    childEnv.NO_PROXY = childEnv.NO_PROXY || 'localhost,127.0.0.1,::1';
    return {
      childEnv,
      proxySummary: `${winProxy.httpsProxy || winProxy.httpProxy} (auto-detected from Windows System Proxy)`,
    };
  }

  return { childEnv, proxySummary: 'none (direct)' };
}

export function readAgySettingsFile(settingsPath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(settingsPath)) return {};
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function writeAgySettingsFile(settingsPath: string, next: Record<string, unknown>): Promise<void> {
  const dir = path.dirname(settingsPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${settingsPath}.tmp.${process.pid}.${Date.now()}`;
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  await fs.promises.writeFile(tmpPath, serialized, 'utf8');
  try {
    await fs.promises.rename(tmpPath, settingsPath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    // Fallback for environments where atomic rename over an existing file fails
    await fs.promises.writeFile(settingsPath, serialized, 'utf8');
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EACCES') {
      throw err;
    }
  }
}

export const MIN_CONTEXT_LIMIT_TOKENS = 4096;
export const MAX_CONTEXT_LIMIT_TOKENS = 10_000_000;

export function normalizeModelContextKey(modelId?: string | null): string {
  if (!modelId || typeof modelId !== 'string') return '';
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  if (/gpt-oss/i.test(trimmed)) return trimmed.toLowerCase();
  return trimmed
    .replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '')
    .replace(/-(low|medium|high|xhigh|max)$/i, '')
    .trim()
    .toLowerCase();
}

export function sanitizeContextLimitNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const rounded = Math.round(num);
  if (rounded < MIN_CONTEXT_LIMIT_TOKENS || rounded > MAX_CONTEXT_LIMIT_TOKENS) return null;
  return rounded;
}

export function readWebuiSettingsFile(filePath?: string): WebuiContextSettings {
  const empty: WebuiContextSettings = { defaultContextLimit: null, modelContextLimits: {}, autoCompact: true };
  if (!filePath) return empty;
  try {
    if (!fs.existsSync(filePath)) return empty;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return empty;
    const defaultContextLimit = sanitizeContextLimitNumber(parsed.defaultContextLimit);
    const modelContextLimits: Record<string, number> = {};
    if (parsed.modelContextLimits && typeof parsed.modelContextLimits === 'object' && !Array.isArray(parsed.modelContextLimits)) {
      for (const [k, v] of Object.entries(parsed.modelContextLimits as Record<string, unknown>)) {
        const key = normalizeModelContextKey(k);
        const val = sanitizeContextLimitNumber(v);
        if (key && val !== null) {
          modelContextLimits[key] = val;
        }
      }
    }
    const autoCompact = typeof parsed.autoCompact === 'boolean' ? parsed.autoCompact : true;
    return { defaultContextLimit, modelContextLimits, autoCompact };
  } catch {
    return empty;
  }
}

export async function writeWebuiSettingsFile(filePath: string, next: WebuiContextSettings): Promise<void> {
  const cleaned: WebuiContextSettings = {
    defaultContextLimit: sanitizeContextLimitNumber(next.defaultContextLimit),
    modelContextLimits: {},
    autoCompact: typeof next.autoCompact === 'boolean' ? next.autoCompact : true,
  };
  for (const [k, v] of Object.entries(next.modelContextLimits || {})) {
    const key = normalizeModelContextKey(k);
    const val = sanitizeContextLimitNumber(v);
    if (key && val !== null) {
      cleaned.modelContextLimits[key] = val;
    }
  }
  await writeAgySettingsFile(filePath, cleaned as unknown as Record<string, unknown>);
}

export function resolveEffectiveContextLimit(
  webuiSettings: WebuiContextSettings,
  modelId?: string | null
): number | null {
  const key = normalizeModelContextKey(modelId);
  if (key && typeof webuiSettings.modelContextLimits[key] === 'number') {
    return webuiSettings.modelContextLimits[key];
  }
  return typeof webuiSettings.defaultContextLimit === 'number' && webuiSettings.defaultContextLimit > 0
    ? webuiSettings.defaultContextLimit
    : null;
}

export function applyContextLimitToUsage(
  rawUsage: ContextUsage | null,
  limitOverride: number | null
): ContextUsage | null {
  if (!rawUsage) return null;
  const used = Math.max(0, Number(rawUsage.used) || 0);
  const effectiveSize =
    limitOverride && limitOverride > 0 ? limitOverride : Math.max(0, Number(rawUsage.size) || 0);
  const percentage = effectiveSize > 0 ? Math.round((used / effectiveSize) * 1000) / 10 : 0;
  return {
    used,
    size: effectiveSize,
    percentage,
    ...(rawUsage.estimated ? { estimated: true } : {}),
  };
}

export function loadTrustedWorkspaces(config: ServerConfig): WorkspaceInfo[] {
  const settings = readAgySettingsFile(config.agySettingsPath);
  const rawFromSettings = Array.isArray(settings.trustedWorkspaces)
    ? settings.trustedWorkspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];

  const seen = new Set<string>();
  const workspaces: WorkspaceInfo[] = [];

  const pushEntry = (rawPath: string, source: WorkspaceInfo['source']) => {
    const nativePath = toNativePath(rawPath);
    const normalizedPath = normalizeWorkspacePath(nativePath);
    if (!normalizedPath || seen.has(normalizedPath)) return;
    seen.add(normalizedPath);
    const name = path.basename(nativePath) || nativePath;
    workspaces.push({
      id: crypto.createHash('sha1').update(normalizedPath).digest('hex').slice(0, 12),
      name,
      path: nativePath,
      normalizedPath,
      exists: fs.existsSync(nativePath),
      source,
    });
  };

  for (const p of rawFromSettings) pushEntry(p, 'settings');
  for (const p of config.extraWorkspaces) pushEntry(p, 'env');

  if (workspaces.length === 0) {
    pushEntry(config.projectRoot, 'fallback');
  }

  return workspaces;
}

export function getAccessibleUrls(host: string, port: number): string[] {
  if (host !== '0.0.0.0' && host !== '::') {
    return [`http://${host}:${port}`];
  }
  const urls = [`http://127.0.0.1:${port}`];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}
