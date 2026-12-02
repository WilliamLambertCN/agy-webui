import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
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

const GITHUB_RELEASES_URL = 'https://github.com/kjqg-cn/agy-webui/releases';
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

export interface UpdateServiceOptions {
  runCommand?: CommandRunner;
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

function sha256FileSync(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Spawns a tiny detached Node helper for `SELF_UPDATE_RESTART_MODE=spawn` (unsupervised machines).
 * All parameters are passed via environment variables (zero string interpolation into code):
 * 1. Waits until `oldPid` fully exits so the listening port is freed.
 * 2. Waits 2.5s and probes the port: if an external daemon already respawned the server, exits cleanly.
 * 3. Only if the port is still closed, spawns the updated entry script with the original argv.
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
    "const net = require('node:net');",
    "const { spawn } = require('node:child_process');",
    'const oldPid = Number(process.env.AGY_RESTART_OLD_PID || 0);',
    'const port = Number(process.env.AGY_RESTART_PORT || 3080);',
    "const probeHost = process.env.AGY_RESTART_PROBE_HOST || '127.0.0.1';",
    "const entry = process.env.AGY_RESTART_ENTRY || '';",
    "const cwd = process.env.AGY_RESTART_CWD || process.cwd();",
    "const extraArgv = JSON.parse(process.env.AGY_RESTART_ARGV_JSON || '[]');",
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const isAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };',
    'const isPortOpen = () => new Promise((resolve) => {',
    '  const sock = net.createConnection({ host: probeHost, port });',
    '  const done = (v) => { sock.destroy(); resolve(v); };',
    '  sock.setTimeout(800, () => done(false));',
    "  sock.once('connect', () => done(true));",
    "  sock.once('error', () => done(false));",
    '});',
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
    '  process.exit(0);',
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

  private async inspectWebuiGitState(fetchRemote: boolean): Promise<WebuiUpdateCheckInfo> {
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
      releaseUrl: GITHUB_RELEASES_URL,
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

    return baseInfo;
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
      const [webui, cliVersion] = await Promise.all([
        this.inspectWebuiGitState(true),
        this.cliMaintenanceActive
          ? Promise.resolve(this.acp.getStatus().version || 'unknown')
          : this.getCurrentCliVersion(false),
      ]);
      const result: UpdateCheckResponse = {
        checkedAt: new Date().toISOString(),
        busy: this.sessions.hasAnyActiveWork(),
        updateInFlight: this.updateInFlight,
        webui,
        cli: {
          currentVersion: cliVersion,
          supportsCheckOnly: false,
          note: '官方 agy update 无只读检查参数，点击下方按钮即可直接检查并更新 CLI（更新期间会短暂重启 agy acp 释放文件锁）。',
        },
      };
      const ttl = webui.error ? Math.min(this.cacheTtlMs, this.errorCacheTtlMs) : this.cacheTtlMs;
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
   * Synchronously validates preconditions and launches an asynchronous CLI update job so
   * HTTP callers receive `202 Accepted` immediately (preventing Cloudflare 100s 524 timeouts).
   */
  startCliUpdate(): UpdateJobStatus {
    if (this.updateInFlight) {
      throw new UpdateError('已有更新任务正在执行，请稍候完成后再试', 409);
    }
    if (this.sessions.hasAnyActiveWork()) {
      throw new UpdateError('当前有正在运行的会话或待处理审批，请等待完成或中断后再更新 CLI', 409);
    }

    this.updateInFlight = true;
    this.cliMaintenanceActive = true;
    const jobId = crypto.randomBytes(6).toString('hex');
    const acpVer = this.acp.getStatus().version;
    const initialFromVersion = acpVer && acpVer !== 'unknown' ? acpVer : undefined;

    this.currentJob = {
      jobId,
      kind: 'cli',
      state: 'running',
      phase: '正在准备更新 Antigravity CLI...',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      bootId: this.bootId,
      fromVersion: initialFromVersion,
      output: '',
    };

    void this.runCliUpdateJob(jobId, initialFromVersion);
    return this.getUpdateStatus();
  }

  private async runCliUpdateJob(jobId: string, initialFromVersion?: string): Promise<void> {
    let fromVersion = initialFromVersion || 'unknown';
    let output = '';
    let updateFailedErr: unknown = null;
    let resumeWarning: string | undefined;

    try {
      if (fromVersion === 'unknown') {
        fromVersion = await this.getCurrentCliVersion(false).catch(() => 'unknown');
        if (this.currentJob.jobId === jobId) {
          this.currentJob = { ...this.currentJob, fromVersion };
        }
      }

      this.currentJob = { ...this.currentJob, phase: '正在暂停 agy acp 释放进程锁...' };
      await this.acp.stopForMaintenance();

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
      state = await this.inspectWebuiGitState(true);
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
    const distDir = path.join(projectRoot, 'dist');
    let distBackupRoot: string | null = null;
    let distBackupDir: string | null = null;
    let prevHead: string | null = null;
    let pulled = false;
    let npmInstallAttempted = false;
    let restartScheduled = false;

    const flushLogs = (phase?: string) => {
      if (this.currentJob.jobId !== jobId) return;
      this.currentJob = {
        ...this.currentJob,
        ...(phase ? { phase } : {}),
        output: clampLogOutput(logs.join('\n')),
      };
    };

    try {
      const headRes = await this.runCommand('git', ['rev-parse', 'HEAD'], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 8_000,
      });
      const parsedHead = headRes.stdout.trim();
      if (/^[0-9a-f]{7,64}$/i.test(parsedHead)) {
        prevHead = parsedHead;
      }

      if (fs.existsSync(distDir)) {
        distBackupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webui-dist-bak-'));
        distBackupDir = path.join(distBackupRoot, 'dist');
        fs.cpSync(distDir, distBackupDir, { recursive: true });
      }

      const lockPath = path.join(projectRoot, 'package-lock.json');
      const lockHashBefore = sha256FileSync(lockPath);

      flushLogs('正在拉取最新代码 (git pull --ff-only)...');
      const pullRes = await this.runCommand('git', ['pull', '--ff-only'], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 60_000,
      });
      pulled = true;
      logs.push('$ git pull --ff-only');
      if (pullRes.stdout.trim()) logs.push(pullRes.stdout.trim());
      if (pullRes.stderr.trim()) logs.push(pullRes.stderr.trim());
      flushLogs();

      const lockHashAfter = sha256FileSync(lockPath);
      const npmCmd = resolveNpmCommand();
      if (lockHashBefore !== lockHashAfter) {
        npmInstallAttempted = true;
        const npmArgs = lockHashAfter ? ['ci'] : ['install'];
        logs.push(`$ npm ${npmArgs.join(' ')}`);
        flushLogs(`检测到依赖变更，正在执行 npm ${npmArgs.join(' ')}...`);
        const installRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, ...npmArgs], {
          cwd: projectRoot,
          env: npmEnv,
          timeoutMs: 180_000,
        });
        if (installRes.stdout.trim()) logs.push(installRes.stdout.trim());
        if (installRes.stderr.trim()) logs.push(installRes.stderr.trim());
        flushLogs();
      }

      logs.push('$ npm run build');
      flushLogs('正在构建前端与服务端 (npm run build)...');
      const buildRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, 'run', 'build'], {
        cwd: projectRoot,
        env: npmEnv,
        timeoutMs: 180_000,
      });
      if (buildRes.stdout.trim()) logs.push(buildRes.stdout.trim());
      if (buildRes.stderr.trim()) logs.push(buildRes.stderr.trim());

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

      // Secondary defense-in-depth busy check right before triggering restart
      if (this.sessions.hasAnyActiveWork()) {
        this.cachedCheck = null;
        this.currentJob = {
          ...this.currentJob,
          state: 'failed',
          phase: '构建完成但已取消自动重启',
          finishedAt: new Date().toISOString(),
          updated: true,
          restarting: false,
          toVersion,
          toCommit,
          output: clampLogOutput(logs.join('\n')),
          error: '代码拉取与构建已完成，但检测到活跃会话或待处理审批，已取消自动重启，请待空闲后手动重启服务。',
        };
        return;
      }

      this.cachedCheck = null;
      if (this.onRestart) {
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

      let rolledBack = false;
      if (pulled && prevHead) {
        flushLogs('构建失败，正在自动回退至更新前版本...');
        try {
          logs.push(`$ git reset --hard ${prevHead} (rollback)`);
          await this.runCommand('git', ['reset', '--hard', prevHead], {
            cwd: projectRoot,
            env: gitEnv,
            timeoutMs: 15_000,
          });
          if (distBackupDir && fs.existsSync(distBackupDir)) {
            fs.rmSync(distDir, { recursive: true, force: true });
            fs.cpSync(distBackupDir, distDir, { recursive: true });
          }
          rolledBack = true;
          logs.push('[rollback] 已回退源码至更新前提交并恢复 dist 构建产物，可稍后重试更新。');
        } catch (rbErr) {
          logs.push(`[rollback failed] ${extractCommandErrorLogs(rbErr)}`);
        }
      }

      const summaryReason = detail || (err instanceof Error ? err.message : String(err));
      const npmHint = npmInstallAttempted ? '；如依赖安装中途中断，可再次重试或在终端手动执行 npm ci' : '';
      const errorMessage = rolledBack
        ? `WebUI 自动更新失败，已自动回退至更新前版本（旧服务仍正常运行，可稍后重试${npmHint}）：${summaryReason}`
        : pulled
          ? `WebUI 自动更新失败且自动回滚未完全成功，请在终端检查仓库与 dist 状态后手动执行 npm run build：${summaryReason}`
          : `WebUI 拉取更新失败（旧服务未受影响）：${summaryReason}`;

      this.cachedCheck = null;
      this.currentJob = {
        ...this.currentJob,
        state: 'failed',
        phase: rolledBack ? '更新失败（已自动回退）' : '更新失败',
        finishedAt: new Date().toISOString(),
        updated: false,
        restarting: false,
        rolledBack,
        output: clampLogOutput(logs.join('\n')),
        error: errorMessage,
      };
    } finally {
      if (distBackupRoot) {
        try {
          fs.rmSync(distBackupRoot, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
      if (!restartScheduled) {
        this.updateInFlight = false;
      }
    }
  }
}
