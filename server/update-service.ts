import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CliUpdateCheckInfo,
  PendingUpdateMarkerInfo,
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
import {
  BASE_BUILD_INFO_REL_PATH,
  BASE_BUILD_INFO_SCHEMA_VERSION,
  classifyNodeModulesSymlinkTarget,
  computeDistArtifactsManifestSync,
  GIT_HEX_HASH_RE,
  inspectNodeModulesSymlinkIsolation,
  moveDirSafe,
  readBaseBuildInfoSync,
  readGitHeadSync,
  removeDirectoryTreeSafelySync,
  sha256FileSync,
  unlinkAllSymlinksInTreeSync,
  verifyNoSymlinksRemainSync,
  writeJsonFileAtomic,
  type BaseBuildInfoInspection,
} from './update-fs.js';
import {
  ACTIVE_RELEASE_POINTER_FILE,
  buildDetachedSelfRestartHelperScript,
  cleanupCompletedSelfUpdateBackups,
  createPendingUpdateMarkerExclusive,
  describePendingUpdateBlockReason,
  inspectActiveReleasePointer,
  inspectPendingSelfUpdateMarker,
  isSameActivePointer,
  PENDING_UPDATE_MARKER_FILE,
  readActiveReleaseHeadSync,
  readActiveReleasePointer,
  RELEASES_DIR_NAME,
  removeOwnedPendingMarker,
  reportSelfUpdateListening,
  resolveContainedReleaseDir,
  resolveProcessReleaseIdentity,
  SAFE_RELEASE_DIR_RE,
  SELF_UPDATE_PROTOCOL_VERSION,
  spawnDetachedSelfRestart,
  updateOwnedPendingMarker,
  validateReleaseDirectory,
  type ActiveReleasePointer,
  type ActiveReleasePointerInspection,
  type CleanupBackupVerification,
  type PendingSelfUpdateMarkerInspection,
  type PendingUpdateMarker,
  type PendingUpdatePhase,
  type PendingUpdateStorageMode,
  type ProcessIdentityResolveOptions,
  type RunningReleaseIdentity,
  type SelfUpdateRestartContext,
} from './update-release.js';
import {
  buildNpmEnv,
  clampLogOutput,
  clampReleaseNotes,
  compareSemver,
  defaultCommandRunner,
  extractCommandErrorLogs,
  fetchGitHubHttpsText,
  normalizeSemverTag,
  parseGitStatusDirtyFiles,
  parseGitStatusDirtySummary,
  redactSensitiveUrls,
  resolveNpmCommand,
  stripAnsi,
  UpdateError,
  type CommandRunner,
  type CommandRunResult,
  type RemoteHttpFetcher,
  type RemoteHttpResponse,
} from './update-remote.js';

// Re-export split update helpers so existing callers keep a single stable import surface
export {
  ACTIVE_RELEASE_POINTER_FILE,
  BASE_BUILD_INFO_REL_PATH,
  BASE_BUILD_INFO_SCHEMA_VERSION,
  buildDetachedSelfRestartHelperScript,
  buildNpmEnv,
  clampLogOutput,
  classifyNodeModulesSymlinkTarget,
  cleanupCompletedSelfUpdateBackups,
  compareSemver,
  computeDistArtifactsManifestSync,
  fetchGitHubHttpsText,
  inspectActiveReleasePointer,
  inspectNodeModulesSymlinkIsolation,
  inspectPendingSelfUpdateMarker,
  normalizeSemverTag,
  parseGitStatusDirtyFiles,
  parseGitStatusDirtySummary,
  PENDING_UPDATE_MARKER_FILE,
  readActiveReleaseHeadSync,
  readActiveReleasePointer,
  readBaseBuildInfoSync,
  readGitHeadSync,
  redactSensitiveUrls,
  RELEASES_DIR_NAME,
  removeDirectoryTreeSafelySync,
  reportSelfUpdateListening,
  resolveNpmCommand,
  resolveProcessReleaseIdentity,
  SELF_UPDATE_PROTOCOL_VERSION,
  spawnDetachedSelfRestart,
  stripAnsi,
  unlinkAllSymlinksInTreeSync,
  UpdateError,
  verifyNoSymlinksRemainSync,
  type ActiveReleasePointer,
  type ActiveReleasePointerInspection,
  type BaseBuildInfoInspection,
  type CleanupBackupVerification,
  type CommandRunner,
  type CommandRunResult,
  type PendingSelfUpdateMarkerInspection,
  type PendingUpdateMarker,
  type PendingUpdatePhase,
  type PendingUpdateStorageMode,
  type ProcessIdentityResolveOptions,
  type RemoteHttpFetcher,
  type RemoteHttpResponse,
  type RunningReleaseIdentity,
  type SelfUpdateRestartContext,
};

const WEBUI_GITHUB_OWNER = 'kjqg-cn';
const WEBUI_GITHUB_REPO = 'agy-webui';
const WEBUI_GITHUB_RELEASES_URL = `https://github.com/${WEBUI_GITHUB_OWNER}/${WEBUI_GITHUB_REPO}/releases`;
const CLI_GITHUB_OWNER = 'google-antigravity';
const CLI_GITHUB_REPO = 'antigravity-cli';
const CLI_GITHUB_RELEASES_URL = `https://github.com/${CLI_GITHUB_OWNER}/${CLI_GITHUB_REPO}/releases`;
const UPDATE_CHECK_CACHE_TTL_MS = 30 * 60 * 1000;
const UPDATE_CHECK_ERROR_CACHE_TTL_MS = 15 * 1000;

export interface UpdateServiceOptions {
  runCommand?: CommandRunner;
  fetchRemote?: RemoteHttpFetcher;
  onRestart?: (mode: SelfUpdateRestartMode, context: SelfUpdateRestartContext) => void;
  restartDelayMs?: number;
  cacheTtlMs?: number;
  errorCacheTtlMs?: number;
  bootId?: string;
  runningWebuiVersion?: string;
  runningReleaseMode?: 'release' | 'base' | 'dev';
  runningReleaseDirName?: string;
  runningReleaseHead?: string;
  runningIdentityUnknown?: boolean;
  runningIdentityReason?: string;
}

export class UpdateService {
  private readonly config: ServerConfig;
  private readonly acp: AcpClient;
  private readonly cli: CliBridge;
  private readonly sessions: SessionManager;
  private readonly runCommand: CommandRunner;
  private readonly fetchRemote: RemoteHttpFetcher;
  private readonly onRestart?: (mode: SelfUpdateRestartMode, context: SelfUpdateRestartContext) => void;
  private readonly restartDelayMs: number;
  private readonly cacheTtlMs: number;
  private readonly errorCacheTtlMs: number;
  private readonly bootId: string;
  private readonly runningWebuiVersion?: string;
  private readonly runningReleaseMode: 'release' | 'base' | 'dev';
  private readonly runningReleaseDirName: string | null;
  private readonly runningReleaseHead?: string;
  private readonly runningIdentityUnknown: boolean;
  private readonly runningIdentityReason?: string;

  private cachedCheck: { value: UpdateCheckResponse; expiresAt: number } | null = null;
  private inFlightCheck: Promise<UpdateCheckResponse> | null = null;
  private readonly inFlightReleases = new Map<
    string,
    Promise<{
      version: string;
      releaseUrl: string;
      publishedAt: string | null;
      releaseNotes: string | null;
    }>
  >();
  private updateInFlight = false;
  private cliMaintenanceActive = false;
  private unrecoveredSwapError: string | null = null;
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
    const configuredTtlMs =
      typeof config.updateCheckCacheTtlMs === 'number' &&
      Number.isFinite(config.updateCheckCacheTtlMs) &&
      config.updateCheckCacheTtlMs >= 0
        ? config.updateCheckCacheTtlMs
        : UPDATE_CHECK_CACHE_TTL_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? configuredTtlMs;
    this.errorCacheTtlMs = options.errorCacheTtlMs ?? UPDATE_CHECK_ERROR_CACHE_TTL_MS;
    this.bootId = options.bootId ?? crypto.randomBytes(6).toString('hex');
    this.runningWebuiVersion = options.runningWebuiVersion;
    const validOptHead =
      options.runningReleaseHead && GIT_HEX_HASH_RE.test(options.runningReleaseHead)
        ? options.runningReleaseHead
        : undefined;
    const validOptDirName =
      options.runningReleaseDirName && SAFE_RELEASE_DIR_RE.test(options.runningReleaseDirName)
        ? options.runningReleaseDirName
        : null;
    if (options.runningReleaseMode === 'dev') {
      this.runningReleaseMode = 'dev';
      this.runningReleaseDirName = null;
      this.runningReleaseHead = undefined;
      this.runningIdentityUnknown = true;
      this.runningIdentityReason = options.runningIdentityReason || 'running from TypeScript source (dev mode)';
    } else if (validOptDirName && validOptHead) {
      this.runningReleaseMode = 'release';
      this.runningReleaseDirName = validOptDirName;
      this.runningReleaseHead = validOptHead;
      this.runningIdentityUnknown = Boolean(options.runningIdentityUnknown);
      this.runningIdentityReason = options.runningIdentityReason;
    } else if (options.runningReleaseMode === 'release') {
      this.runningReleaseMode = 'release';
      this.runningReleaseDirName = null;
      this.runningReleaseHead = undefined;
      this.runningIdentityUnknown = true;
      this.runningIdentityReason = options.runningIdentityReason || 'invalid isolated release runtime identity';
    } else {
      this.runningReleaseMode = 'base';
      this.runningReleaseDirName = null;
      if (validOptHead) {
        this.runningReleaseHead = validOptHead;
        this.runningIdentityUnknown = Boolean(options.runningIdentityUnknown);
        this.runningIdentityReason = options.runningIdentityReason;
      } else if (options.runningIdentityUnknown === true) {
        this.runningReleaseHead = undefined;
        this.runningIdentityUnknown = true;
        this.runningIdentityReason = options.runningIdentityReason || 'missing dist/build-info.json';
      } else {
        // Freeze base artifact identity from `dist/build-info.json` at startup/construction time (R17-01).
        const baseBuild = readBaseBuildInfoSync(this.config.runtimeRoot || this.config.projectRoot);
        if (baseBuild.valid && baseBuild.head) {
          this.runningReleaseHead = baseBuild.head;
          this.runningIdentityUnknown = false;
        } else {
          this.runningReleaseHead = undefined;
          this.runningIdentityUnknown = true;
          this.runningIdentityReason = baseBuild.reason || 'missing dist/build-info.json';
        }
      }
    }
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

  private describeProcessReleaseMismatch(projectRoot: string): string | null {
    if (this.runningIdentityUnknown || !this.runningReleaseHead) {
      const reason = this.runningIdentityReason ? `（${this.runningIdentityReason}）` : '';
      return `当前运行产物身份未知${reason}，已保留待处理备份并阻止自更新；请先在终端执行 npm run build 后通过生产入口启动服务。`;
    }
    const activeRelease = inspectActiveReleasePointer(projectRoot);
    if (activeRelease.exists && activeRelease.valid && activeRelease.pointer) {
      const ptr = activeRelease.pointer;
      const matches =
        this.runningReleaseMode === 'release' &&
        this.runningReleaseDirName === ptr.releaseDirName &&
        this.runningReleaseHead === ptr.targetHead;
      if (!matches) {
        const runningLabel =
          this.runningReleaseMode === 'release'
            ? `${this.runningReleaseDirName || 'release'}@${this.runningReleaseHead.slice(0, 7)}`
            : `基础构建@${this.runningReleaseHead.slice(0, 7)}`;
        return `当前运行进程（${runningLabel}）与磁盘激活发布版本（${ptr.releaseDirName}@${ptr.targetHead.slice(0, 7)}）不一致，为避免写出矛盾回滚记录已阻止更新，请先重启服务至最新激活版本后再试。`;
      }
      return null;
    }
    if (!activeRelease.exists && this.runningReleaseMode === 'release') {
      return `当前运行进程仍处于隔离发布目录（${this.runningReleaseDirName || 'unknown'}），但磁盘激活指针（${ACTIVE_RELEASE_POINTER_FILE}）已不存在（已切回基础检出），请先重启服务后再执行更新。`;
    }
    if (!activeRelease.exists && this.runningReleaseMode === 'base') {
      const diskBase = readBaseBuildInfoSync(projectRoot);
      if (!diskBase.valid || diskBase.head !== this.runningReleaseHead) {
        return `当前运行的基础构建（${this.runningReleaseHead.slice(0, 7)}）与磁盘基础产物（${diskBase.head ? diskBase.head.slice(0, 7) : diskBase.reason || 'unknown'}）不一致，请先重启服务或重新执行 npm run build 后再试。`;
      }
    }
    return null;
  }

  private async inspectWebuiGitState(
    fetchRemote: boolean,
    includeReleaseNotes = false
  ): Promise<WebuiUpdateCheckInfo> {
    const projectRoot = this.config.projectRoot;
    const runtimeRoot = this.config.runtimeRoot || projectRoot;
    const currentVersion = this.runningWebuiVersion || readPackageVersionFromDisk(runtimeRoot);
    const selfUpdateEnabled = Boolean(this.config.enableSelfUpdate);
    const restartMode = this.getRestartMode();
    const activeRelease = inspectActiveReleasePointer(projectRoot);
    // Always compare against THIS process's frozen booted artifact commit (BOTH release and base modes, R17-01).
    const frozenArtifactHead = !this.runningIdentityUnknown && this.runningReleaseHead ? this.runningReleaseHead : null;
    const compareBaseRef = frozenArtifactHead;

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
        compareBaseRef
          ? this.runCommand('git', ['rev-parse', '--short', compareBaseRef], {
              cwd: projectRoot,
              env: gitEnv,
              timeoutMs: 8_000,
            }).catch(() => ({ stdout: compareBaseRef.slice(0, 7), stderr: '' }))
          : Promise.resolve({ stdout: '', stderr: '' }),
        this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
      ]);
      baseInfo.branch = branchRes.stdout.trim() || null;
      baseInfo.currentCommit = commitRes.stdout.trim() || (compareBaseRef ? compareBaseRef.slice(0, 7) : null);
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

    // Validate remote name before starting parallel network I/O
    let remoteName: string | null = null;
    if (fetchRemote) {
      remoteName = upstream.split('/')[0] || 'origin';
      if (!/^[a-zA-Z0-9._-]+$/.test(remoteName) || remoteName.startsWith('-')) {
        return {
          ...baseInfo,
          error: `远端名称格式无效（${remoteName}），已阻止拉取远端元数据`,
        };
      }
    }

    // Start WebUI GitHub Release notes fetch in parallel with `git fetch` (and CLI release check)
    // so independent network RTTs overlap instead of serializing. Always attach `.catch(() => null)`
    // immediately so early returns on git errors can never produce an unhandled rejection.
    const webuiReleasePromise = includeReleaseNotes
      ? this.fetchLatestGitHubRelease(
          WEBUI_GITHUB_OWNER,
          WEBUI_GITHUB_REPO,
          WEBUI_GITHUB_RELEASES_URL
        ).catch(() => null)
      : null;

    if (fetchRemote && remoteName) {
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
        compareBaseRef
          ? this.runCommand('git', ['rev-list', '--left-right', '--count', `${compareBaseRef}...${upstream}`], {
              cwd: projectRoot,
              env: gitEnv,
              timeoutMs: 8_000,
            })
          : Promise.resolve({ stdout: '0\t0\n', stderr: '' }),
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
      baseInfo.hasUpdate = Boolean(compareBaseRef && baseInfo.behindCount > 0);
      const pendingBlock =
        describePendingUpdateBlockReason(projectRoot, this.unrecoveredSwapError) ??
        this.describeProcessReleaseMismatch(projectRoot);
      if (pendingBlock) {
        baseInfo.pendingWarning = pendingBlock;
      }
      const rawMarker = inspectPendingSelfUpdateMarker(projectRoot);
      if (rawMarker.exists) {
        const isUnrecoveredPhase = rawMarker.phase === 'swapping' || rawMarker.phase === 'rollback_failed';
        const isSamePreRestartBoot = Boolean(rawMarker.fromBootId && rawMarker.fromBootId === this.bootId);
        let currentHeadMatchesTarget = false;
        let canConfirmCleanup = false;
        if (rawMarker.storageMode === 'release') {
          const pointerMatches = Boolean(
            rawMarker.valid &&
              rawMarker.targetHead &&
              rawMarker.releaseDirName &&
              activeRelease.valid &&
              activeRelease.pointer?.releaseDirName === rawMarker.releaseDirName &&
              activeRelease.pointer?.targetHead === rawMarker.targetHead
          );
          // Process itself MUST have booted the exact target isolated release directory & commit (R16-01).
          const runningMatches =
            !this.runningIdentityUnknown &&
            this.runningReleaseMode === 'release' &&
            this.runningReleaseDirName === rawMarker.releaseDirName &&
            this.runningReleaseHead === rawMarker.targetHead;
          currentHeadMatchesTarget = pointerMatches && runningMatches;
          canConfirmCleanup =
            !this.unrecoveredSwapError &&
            rawMarker.valid &&
            !isUnrecoveredPhase &&
            !isSamePreRestartBoot &&
            currentHeadMatchesTarget;
        } else {
          let liveFullHead: string | null = null;
          try {
            const fullHeadRes = await this.runCommand('git', ['rev-parse', 'HEAD'], {
              cwd: projectRoot,
              env: gitEnv,
              timeoutMs: 8_000,
            });
            const trimmed = fullHeadRes.stdout.trim();
            liveFullHead = GIT_HEX_HASH_RE.test(trimmed) ? trimmed : null;
          } catch {
            liveFullHead = null;
          }
          const diskBase = readBaseBuildInfoSync(projectRoot);
          currentHeadMatchesTarget = Boolean(
            rawMarker.valid &&
              rawMarker.targetHead &&
              !this.runningIdentityUnknown &&
              this.runningReleaseMode === 'base' &&
              this.runningReleaseHead === rawMarker.targetHead &&
              diskBase.valid &&
              diskBase.head === rawMarker.targetHead &&
              liveFullHead === rawMarker.targetHead
          );
          const distClientExists =
            !rawMarker.hadDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'client', 'index.html'));
          const distServerExists = fs.existsSync(path.join(projectRoot, 'dist', 'server', 'server', 'index.js'));
          canConfirmCleanup =
            !this.unrecoveredSwapError &&
            rawMarker.valid &&
            !isUnrecoveredPhase &&
            !isSamePreRestartBoot &&
            currentHeadMatchesTarget &&
            baseInfo.workingTreeClean &&
            distClientExists &&
            distServerExists;
        }
        const pendingMarkerInfo: PendingUpdateMarkerInfo = {
          valid: rawMarker.valid,
          protocolVersion: rawMarker.protocolVersion,
          storageMode: rawMarker.storageMode,
          phase: rawMarker.phase,
          restartMode: rawMarker.restartMode,
          jobId: rawMarker.jobId,
          ownerPid: rawMarker.ownerPid,
          ownerAlive: rawMarker.ownerAlive,
          backupDirName: rawMarker.backupDirName,
          releaseDirName: rawMarker.releaseDirName,
          backupExists: rawMarker.backupExists,
          targetHead: rawMarker.targetHead,
          prevHead: rawMarker.prevHead,
          currentHeadMatchesTarget,
          canConfirmCleanup,
        };
        baseInfo.pendingMarker = pendingMarkerInfo;
      }
      baseInfo.canFastForward =
        baseInfo.behindCount > 0 && baseInfo.aheadCount === 0 && baseInfo.workingTreeClean && !pendingBlock;
    } catch (err) {
      return {
        ...baseInfo,
        error: `比对远端提交差异失败：${extractCommandErrorLogs(err)}`,
      };
    }

    const [pkgRes, logRes] = await Promise.all([
      this.runCommand('git', ['show', `${upstream}:package.json`], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 8_000,
      }).catch(() => null),
      compareBaseRef && baseInfo.behindCount > 0
        ? this.runCommand(
            'git',
            ['log', '--format=%h\t%s', `${compareBaseRef}..${upstream}`, '-n', '10'],
            { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }
          ).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (pkgRes) {
      try {
        const parsed = JSON.parse(pkgRes.stdout) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          baseInfo.latestVersion = parsed.version.trim();
        }
      } catch {
        // Optional metadata; commit counts still work
      }
    }

    if (logRes) {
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
    }

    if (webuiReleasePromise) {
      const release = await webuiReleasePromise;
      if (release) {
        baseInfo.releaseVersion = release.version;
        baseInfo.publishedAt = release.publishedAt;
        baseInfo.releaseNotes = release.releaseNotes;
        baseInfo.releaseUrl = release.releaseUrl;
      }
    }

    return baseInfo;
  }

  private fetchLatestGitHubRelease(
    owner: string,
    repo: string,
    fallbackReleasesUrl: string
  ): Promise<{
    version: string;
    releaseUrl: string;
    publishedAt: string | null;
    releaseNotes: string | null;
  }> {
    // Single-flight deduplication per owner/repo so retries after an early `git fetch` failure
    // reuse any still-pending Release request instead of stacking duplicate outbound fetches (R27-01).
    const key = `${owner}/${repo}`;
    const existing = this.inFlightReleases.get(key);
    if (existing) {
      return existing;
    }

    const task = (async () => {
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
    })().finally(() => {
      if (this.inFlightReleases.get(key) === task) {
        this.inFlightReleases.delete(key);
      }
    });

    this.inFlightReleases.set(key, task);
    return task;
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
        fromCache: true,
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
      const hasError = Boolean(webui.error || cli.error);
      const ttl = hasError ? Math.min(this.cacheTtlMs, this.errorCacheTtlMs) : this.cacheTtlMs;
      const result: UpdateCheckResponse = {
        checkedAt: new Date().toISOString(),
        fromCache: false,
        cacheTtlSec: Math.round(ttl / 1000),
        busy: this.sessions.hasAnyActiveWork(),
        updateInFlight: this.updateInFlight,
        webui,
        cli,
      };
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
   * Explicitly confirms and cleans up an unresolved legacy/restarting `.agy-update-pending.json`
   * marker & previous backup/release ONLY after live-verifying that:
   * - The marker is valid and contains a mandatory hex `targetHead` (R15-03),
   * - This process is NOT the pre-restart boot (`fromBootId !== this.bootId`),
   * - The marker is NOT an incomplete `swapping` or `rollback_failed` transaction (R14-01),
   * - Live active release pointer (for `release` mode) or clean Git `HEAD` + `dist/` (for `legacy` mode)
   *   strictly equals `marker.targetHead` (R14-03, R14-04, R15-03).
   */
  async confirmPendingWebuiCleanup(options?: {
    jobId?: string;
    backupDirName?: string;
  }): Promise<{ ok: true; cleaned: boolean; backupDirName?: string }> {
    if (!this.config.enableSelfUpdate) {
      throw new UpdateError('未启用 WebUI 自更新功能', 403);
    }
    if (this.updateInFlight) {
      throw new UpdateError('已有更新任务正在执行，请稍候完成后再试', 409);
    }
    if (this.unrecoveredSwapError) {
      throw new UpdateError(this.unrecoveredSwapError, 409);
    }

    this.updateInFlight = true;
    const projectRoot = this.config.projectRoot;
    const gitEnv = this.getGitEnv();
    try {
      const info = inspectPendingSelfUpdateMarker(projectRoot);
      if (!info.exists) {
        this.cachedCheck = null;
        return { ok: true, cleaned: false };
      }
      if (!info.valid || !info.targetHead || !info.jobId) {
        throw new UpdateError(
          `待处理标记（${PENDING_UPDATE_MARKER_FILE}）不完整或已损坏（${info.error || '缺少有效的 targetHead'}），无法自动确认清理，请在终端检查并手动处理。`,
          409
        );
      }
      if (info.phase === 'swapping' || info.phase === 'rollback_failed') {
        throw new UpdateError(
          `待处理标记处于未恢复状态（${info.phase}），无法通过一键确认跳过，请在终端检查并恢复。`,
          409
        );
      }
      if (info.fromBootId && info.fromBootId === this.bootId) {
        throw new UpdateError('当前进程仍为重启前的旧服务实例，无法确认新版启动成功。', 409);
      }
      if (options?.jobId && options.jobId !== info.jobId) {
        throw new UpdateError(`待处理任务标识已变更（当前 ${info.jobId}），请刷新后重试。`, 409);
      }
      if (options?.backupDirName && options.backupDirName !== info.backupDirName) {
        throw new UpdateError(`待处理备份目录已变更（当前 ${info.backupDirName || '无'}），请刷新后重试。`, 409);
      }

      if (this.runningIdentityUnknown || !this.runningReleaseHead) {
        throw new UpdateError(
          `当前运行产物身份未知（${this.runningIdentityReason || '缺少 dist/build-info.json 或运行于开发模式'}），已拒绝清理待处理备份。`,
          409
        );
      }

      if (info.storageMode === 'release') {
        if (
          this.runningReleaseMode !== 'release' ||
          this.runningReleaseDirName !== info.releaseDirName ||
          this.runningReleaseHead !== info.targetHead
        ) {
          throw new UpdateError(
            `当前运行进程未加载目标隔离发布目录（${info.releaseDirName || 'unknown'}@${info.targetHead.slice(0, 12)}），请先通过生产入口重启至新版本后再确认清理。`,
            409
          );
        }
        const activePtr = inspectActiveReleasePointer(projectRoot);
        if (
          !activePtr.valid ||
          !activePtr.pointer ||
          activePtr.pointer.releaseDirName !== info.releaseDirName ||
          activePtr.pointer.targetHead !== info.targetHead
        ) {
          throw new UpdateError(
            `当前激活发布版本（${activePtr.pointer?.targetHead?.slice(0, 12) || 'unknown'}）与目标提交（${info.targetHead.slice(0, 12)}）不一致，已拒绝清理待处理标记。`,
            409
          );
        }
        const recheck = inspectPendingSelfUpdateMarker(projectRoot);
        if (!recheck.exists || recheck.jobId !== info.jobId || !recheck.valid) {
          throw new UpdateError('待处理标记在核验期间发生变化，请刷新后重试。', 409);
        }
        const prevDirName = info.prevRelease?.releaseDirName;
        if (prevDirName && prevDirName !== info.releaseDirName) {
          const prevReleaseDir = resolveContainedReleaseDir(projectRoot, prevDirName);
          if (prevReleaseDir) {
            fs.rmSync(prevReleaseDir, { recursive: true, force: true });
          }
        }
        fs.rmSync(path.join(projectRoot, PENDING_UPDATE_MARKER_FILE), { force: true });
        this.cachedCheck = null;
        console.log(
          `[update] Operator confirmed running release (${info.releaseDirName}); cleaned up pending update state${prevDirName ? ` and previous release (${prevDirName})` : ''}.`
        );
        return { ok: true, cleaned: true, backupDirName: prevDirName || undefined };
      }

      if (!info.backupDirName) {
        throw new UpdateError(`待处理标记（${PENDING_UPDATE_MARKER_FILE}）缺少有效的备份目录，已拒绝自动清理。`, 409);
      }
      if (this.runningReleaseMode !== 'base' || this.runningReleaseHead !== info.targetHead) {
        throw new UpdateError(
          `当前运行的基础构建提交（${this.runningReleaseHead.slice(0, 12)}）与目标提交（${info.targetHead.slice(0, 12)}）不一致，已拒绝清理备份（${info.backupDirName}）。`,
          409
        );
      }
      const diskBase = readBaseBuildInfoSync(projectRoot);
      if (!diskBase.valid || diskBase.head !== info.targetHead) {
        throw new UpdateError(
          `当前磁盘基础产物清单（${BASE_BUILD_INFO_REL_PATH}：${diskBase.head ? diskBase.head.slice(0, 12) : diskBase.reason || 'unknown'}）与目标提交（${info.targetHead.slice(0, 12)}）不一致，已拒绝清理备份（${info.backupDirName}）。`,
          409
        );
      }

      const [headRes, statusRes] = await Promise.all([
        this.runCommand('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }),
        this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        }),
      ]);
      const liveHead = headRes.stdout.trim();
      const dirtyFiles = parseGitStatusDirtySummary(statusRes.stdout).files;
      if (!GIT_HEX_HASH_RE.test(liveHead) || liveHead !== info.targetHead) {
        throw new UpdateError(
          `当前 Git HEAD（${liveHead.slice(0, 12) || 'unknown'}）与目标提交（${info.targetHead.slice(0, 12)}）不一致，已拒绝清理备份（${info.backupDirName}）。`,
          409
        );
      }
      if (dirtyFiles.length > 0) {
        throw new UpdateError(
          `检测到本地跟踪文件有未提交改动（${dirtyFiles.slice(0, 5).join(', ')}），已拒绝自动清理备份（${info.backupDirName}）。`,
          409
        );
      }
      const distClientExists =
        !info.hadDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'client', 'index.html'));
      const distServerExists = fs.existsSync(path.join(projectRoot, 'dist', 'server', 'server', 'index.js'));
      if (!distClientExists || !distServerExists) {
        throw new UpdateError('当前运行目录缺少完整的 dist 构建产物，已拒绝清理旧备份。', 409);
      }
      const recheck = inspectPendingSelfUpdateMarker(projectRoot);
      if (!recheck.exists || recheck.jobId !== info.jobId || !recheck.valid) {
        throw new UpdateError('待处理标记在核验期间发生变化，请刷新后重试。', 409);
      }

      const backupDir = path.join(projectRoot, info.backupDirName);
      if (fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
      fs.rmSync(path.join(projectRoot, PENDING_UPDATE_MARKER_FILE), { force: true });
      this.cachedCheck = null;
      console.log(`[update] Operator confirmed running build; cleaned up pending update backup (${info.backupDirName}).`);
      return { ok: true, cleaned: true, backupDirName: info.backupDirName };
    } finally {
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
      const pendingBlock =
        describePendingUpdateBlockReason(this.config.projectRoot, this.unrecoveredSwapError) ??
        this.describeProcessReleaseMismatch(this.config.projectRoot);
      if (pendingBlock) {
        throw new UpdateError(pendingBlock, 409);
      }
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
    const activeRuntimeRoot = this.config.runtimeRoot || projectRoot;
    const gitEnv = this.getGitEnv();
    const npmEnv = buildNpmEnv(this.config.childEnv);
    const logs: string[] = [];
    const stagingDir = path.join(projectRoot, `.agy-update-stage-${jobId}`);
    const noHooksDir = path.join(projectRoot, `.agy-update-nohooks-${jobId}`);
    const stagedNodeModulesDir = path.join(stagingDir, 'node_modules');
    const releasesBaseDir = path.join(projectRoot, RELEASES_DIR_NAME);
    const releaseDirName = `rel-${jobId}`;
    const releaseDir = path.join(releasesBaseDir, releaseDirName);
    const pointerPath = path.join(projectRoot, ACTIVE_RELEASE_POINTER_FILE);

    const activeNodeModulesDir = fs.existsSync(path.join(activeRuntimeRoot, 'node_modules'))
      ? path.join(activeRuntimeRoot, 'node_modules')
      : path.join(projectRoot, 'node_modules');
    const hadDistBefore = fs.existsSync(path.join(activeRuntimeRoot, 'dist', 'client', 'index.html'));
    const hadServerDistBefore = fs.existsSync(path.join(activeRuntimeRoot, 'dist', 'server', 'server', 'index.js'));
    const hadNodeModulesBefore = fs.existsSync(activeNodeModulesDir);

    const initialActivePointer = inspectActiveReleasePointer(projectRoot);
    const prevRelease: ActiveReleasePointer | null = initialActivePointer.valid ? initialActivePointer.pointer : null;

    let repoHeadAtStart: string | null = null;
    let prevHead: string | null = null;
    let targetHead: string | null = null;
    const expectedBranch: string | null = state.branch && state.branch !== 'HEAD' ? state.branch : null;
    let worktreeAdded = false;
    let ownedPendingMarker = false;
    let pointerSwitched = false;
    let npmInstallAttempted = false;
    let restartScheduled = false;
    let restartContext: SelfUpdateRestartContext | null = null;
    let preserveForManualRecovery = false;
    let preserveReleaseUntilBoot = false;
    let releaseCommitted = false;
    let finalJobState: UpdateJobStatus | null = null;
    const restartToken = crypto.randomBytes(16).toString('hex');

    const flushLogs = (phase?: string) => {
      if (this.currentJob.jobId !== jobId) return;
      this.currentJob = {
        ...this.currentJob,
        ...(phase ? { phase } : {}),
        output: clampLogOutput(logs.join('\n')),
      };
    };

    try {
      if (initialActivePointer.exists && !initialActivePointer.valid) {
        throw new UpdateError(
          `当前发布指针（${ACTIVE_RELEASE_POINTER_FILE}）已损坏（${initialActivePointer.error || 'invalid'}），已中止更新。`,
          409
        );
      }
      const initialMismatch = this.describeProcessReleaseMismatch(projectRoot);
      if (initialMismatch) {
        throw new UpdateError(initialMismatch, 409);
      }

      const upstreamRef = state.upstream || 'origin/main';
      const [headRes, targetRes] = await Promise.all([
        this.runCommand('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }),
        this.runCommand('git', ['rev-parse', upstreamRef], { cwd: projectRoot, env: gitEnv, timeoutMs: 8_000 }),
      ]);
      const parsedRepoHead = headRes.stdout.trim();
      const parsedTargetHead = targetRes.stdout.trim();
      if (GIT_HEX_HASH_RE.test(parsedRepoHead)) {
        repoHeadAtStart = parsedRepoHead;
      }
      // Derive rollback prevHead & prevRelease strictly from the same validated artifact state (R16-02 / R17-01).
      if (prevRelease) {
        prevHead = prevRelease.targetHead;
      } else {
        const diskBase = readBaseBuildInfoSync(projectRoot);
        if (!diskBase.valid || !diskBase.head || !this.runningReleaseHead || diskBase.head !== this.runningReleaseHead) {
          throw new UpdateError(
            `当前基础产物清单（${BASE_BUILD_INFO_REL_PATH}）缺失或与运行中进程不一致，已中止切换。`,
            409
          );
        }
        prevHead = diskBase.head;
      }
      if (!GIT_HEX_HASH_RE.test(parsedTargetHead)) {
        throw new Error(`无法解析远端目标提交哈希（${upstreamRef}）`);
      }
      targetHead = parsedTargetHead;

      // Stage 1: Build, package, and self-check inside an isolated git worktree + immutable release
      // directory under `.agy-update-releases/rel-<jobId>`. Local Git hooks are disabled via an
      // empty `core.hooksPath` so checkout hooks can NEVER mutate target commit inputs (R15-02, R20-01).
      flushLogs('正在创建隔离构建工作区 (git worktree)...');
      fs.mkdirSync(noHooksDir, { recursive: true });
      logs.push(`$ git worktree add --detach ${path.basename(stagingDir)} ${targetHead.slice(0, 12)}`);
      await this.runCommand('git', ['-c', `core.hooksPath=${noHooksDir}`, 'worktree', 'add', '--detach', stagingDir, targetHead], {
        cwd: projectRoot,
        env: gitEnv,
        timeoutMs: 30_000,
      });
      worktreeAdded = true;

      const pinnedTargetHead = targetHead;
      const verifyRealStagingSnapshot = async (stageLabel: string) => {
        if (!fs.existsSync(path.join(stagingDir, '.git'))) return;
        const [stHeadRes, stStatusRes] = await Promise.all([
          this.runCommand('git', ['rev-parse', 'HEAD'], { cwd: stagingDir, env: gitEnv, timeoutMs: 8_000 }),
          this.runCommand('git', ['status', '--porcelain', '--untracked-files=no'], {
            cwd: stagingDir,
            env: gitEnv,
            timeoutMs: 8_000,
          }),
        ]);
        const stHead = stHeadRes.stdout.trim();
        if (stHead !== pinnedTargetHead) {
          throw new UpdateError(
            `隔离工作区提交在${stageLabel}与目标提交不一致（${stHead.slice(0, 12) || 'unknown'} !== ${pinnedTargetHead.slice(0, 12)}），已中止发布。`,
            409
          );
        }
        const stDirty = parseGitStatusDirtySummary(stStatusRes.stdout);
        if (stDirty.files.length > 0) {
          throw new UpdateError(
            `隔离工作区源码在${stageLabel}发生未预期修改（${stDirty.files.slice(0, 5).join(', ')}），已中止发布以防产物偏离目标提交。`,
            409
          );
        }
        try {
          await this.runCommand('git', ['diff', '--quiet', pinnedTargetHead], {
            cwd: stagingDir,
            env: gitEnv,
            timeoutMs: 8_000,
          });
        } catch {
          throw new UpdateError(
            `隔离工作区在${stageLabel}存在偏离目标提交（${pinnedTargetHead.slice(0, 12)}）的差异，已中止发布。`,
            409
          );
        }
      };

      await verifyRealStagingSnapshot('检出后');

      const activeLockHash =
        sha256FileSync(path.join(activeRuntimeRoot, 'package-lock.json')) ??
        sha256FileSync(path.join(projectRoot, 'package-lock.json'));
      const stagedLockHash = sha256FileSync(path.join(stagingDir, 'package-lock.json'));
      const lockChanged = activeLockHash !== stagedLockHash;
      const npmCmd = resolveNpmCommand();

      let needFreshInstall = lockChanged;
      if (!needFreshInstall && hadNodeModulesBefore && !fs.existsSync(stagedNodeModulesDir)) {
        // Verify no absolute/escaping/dangling symlinks or junctions exist inside `activeNodeModulesDir`
        // before verbatim copy so build writes can NEVER escape back into the running directory (R16-03 / R17-02).
        const nmIsolation = inspectNodeModulesSymlinkIsolation(activeNodeModulesDir);
        if (nmIsolation.safe) {
          flushLogs('依赖未变更，正在复制独立依赖副本到隔离构建目录...');
          fs.cpSync(activeNodeModulesDir, stagedNodeModulesDir, {
            recursive: true,
            verbatimSymlinks: true,
          });
          const postCopyIsolation = inspectNodeModulesSymlinkIsolation(stagedNodeModulesDir);
          if (!postCopyIsolation.safe) {
            logs.push(
              `[staging] 复制后的依赖目录未通过符号链接隔离校验（${postCopyIsolation.reason}），回退为独立安装。`
            );
            removeDirectoryTreeSafelySync(stagedNodeModulesDir);
            needFreshInstall = true;
          }
        } else {
          logs.push(
            `[staging] 检测到运行目录 node_modules 包含外部或绝对符号链接（${nmIsolation.reason}），自动回退为隔离目录独立安装。`
          );
          needFreshInstall = true;
        }
      }

      if (needFreshInstall) {
        npmInstallAttempted = true;
        const npmArgs = stagedLockHash ? ['ci'] : ['install'];
        logs.push(`$ npm ${npmArgs.join(' ')} (staging)`);
        flushLogs(
          lockChanged
            ? `检测到依赖变更，正在隔离目录执行 npm ${npmArgs.join(' ')}...`
            : `为确保依赖目录完全隔离，正在隔离目录执行 npm ${npmArgs.join(' ')}...`
        );
        const installRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, ...npmArgs], {
          cwd: stagingDir,
          env: npmEnv,
          timeoutMs: 180_000,
        });
        if (installRes.stdout.trim()) logs.push(installRes.stdout.trim());
        if (installRes.stderr.trim()) logs.push(installRes.stderr.trim());
        flushLogs();
      }

      // Mandatory post-install symlink boundary verification BEFORE running build so even `npm ci` / `npm install`
      // local file/link entries pointing outside staging can NEVER be traversed by build or cleanup (R18-02).
      const hasStagedNmBeforeBuild = (() => {
        try {
          fs.lstatSync(stagedNodeModulesDir);
          return true;
        } catch {
          return false;
        }
      })();
      if (hasStagedNmBeforeBuild) {
        const preBuildIsolation = inspectNodeModulesSymlinkIsolation(stagedNodeModulesDir);
        if (!preBuildIsolation.safe) {
          throw new UpdateError(
            `隔离构建目录的 node_modules 未通过符号链接边界校验（${preBuildIsolation.reason}），已中止构建以保护运行目录。`,
            409
          );
        }
      }

      logs.push('$ npm run build (staging)');
      flushLogs('正在隔离目录构建前端与服务端 (npm run build)...');
      const buildRes = await this.runCommand(npmCmd.command, [...npmCmd.prefixArgs, 'run', 'build'], {
        cwd: stagingDir,
        env: {
          ...npmEnv,
          AGY_BUILD_REQUIRE_CLEAN: '1',
        },
        timeoutMs: 180_000,
      });
      if (buildRes.stdout.trim()) logs.push(buildRes.stdout.trim());
      if (buildRes.stderr.trim()) logs.push(buildRes.stderr.trim());
      flushLogs();

      await verifyRealStagingSnapshot('构建后');

      // Re-verify symlink boundaries after build before packaging node_modules into the immutable release (R18-02).
      const hasStagedNmAfterBuild = (() => {
        try {
          fs.lstatSync(stagedNodeModulesDir);
          return true;
        } catch {
          return false;
        }
      })();
      if (hasStagedNmAfterBuild) {
        const prePackageIsolation = inspectNodeModulesSymlinkIsolation(stagedNodeModulesDir);
        if (!prePackageIsolation.safe) {
          throw new UpdateError(
            `构建完成后隔离目录的 node_modules 出现越界符号链接（${prePackageIsolation.reason}），已中止打包。`,
            409
          );
        }
      }

      const stagedDistDir = path.join(stagingDir, 'dist');
      const stagedClientIndex = path.join(stagedDistDir, 'client', 'index.html');
      const stagedServerIndex = path.join(stagedDistDir, 'server', 'server', 'index.js');
      const stagedServerApp = path.join(stagedDistDir, 'server', 'server', 'app.js');
      if (!fs.existsSync(stagedClientIndex)) {
        throw new Error('隔离构建产物缺少 dist/client/index.html，已中止切换');
      }
      if (hadServerDistBefore && !fs.existsSync(stagedServerIndex) && !fs.existsSync(stagedServerApp)) {
        throw new Error('隔离构建产物缺少 dist/server/server/index.js，已中止切换');
      }

      // Verify candidate build manifest & SHA-256 digests strictly prove a clean build of `targetHead` (R20-01).
      const stagedBuildInfo = readBaseBuildInfoSync(stagingDir);
      if (!stagedBuildInfo.valid || stagedBuildInfo.dirty || stagedBuildInfo.head !== targetHead) {
        throw new UpdateError(
          `隔离构建产物清单（${BASE_BUILD_INFO_REL_PATH}）未通过干净提交校验（${stagedBuildInfo.reason || `head=${stagedBuildInfo.head?.slice(0, 12) || 'null'} !== ${targetHead.slice(0, 12)}`}），已拒绝打包与切换。`,
          409
        );
      }

      flushLogs(`正在封装独立发布目录 (${RELEASES_DIR_NAME}/${releaseDirName})...`);
      fs.mkdirSync(releaseDir, { recursive: true });
      const stagedPkgPath = path.join(stagingDir, 'package.json');
      if (!fs.existsSync(stagedPkgPath)) {
        throw new Error('隔离构建目录缺少 package.json，已中止封装');
      }
      fs.copyFileSync(stagedPkgPath, path.join(releaseDir, 'package.json'));
      const stagedLockPath = path.join(stagingDir, 'package-lock.json');
      if (fs.existsSync(stagedLockPath)) {
        fs.copyFileSync(stagedLockPath, path.join(releaseDir, 'package-lock.json'));
      }
      moveDirSafe(stagedDistDir, path.join(releaseDir, 'dist'));
      if (fs.existsSync(stagedNodeModulesDir)) {
        moveDirSafe(stagedNodeModulesDir, path.join(releaseDir, 'node_modules'));
      }

      const packagedBuildInfo = readBaseBuildInfoSync(releaseDir);
      if (!packagedBuildInfo.valid || packagedBuildInfo.dirty || packagedBuildInfo.head !== targetHead) {
        throw new UpdateError(
          `封装后的发布产物清单（${BASE_BUILD_INFO_REL_PATH}）未通过完整性校验（${packagedBuildInfo.reason || 'head mismatch'}），已中止切换。`,
          409
        );
      }

      const toVersion = readPackageVersionFromDisk(releaseDir);
      writeJsonFileAtomic(path.join(releaseDir, 'release.json'), {
        head: targetHead,
        version: toVersion,
        jobId,
        branch: expectedBranch,
        upstream: upstreamRef,
        builtAt: new Date().toISOString(),
      });

      const releaseServerApp = path.join(releaseDir, 'dist', 'server', 'server', 'app.js');
      const releaseServerIndex = path.join(releaseDir, 'dist', 'server', 'server', 'index.js');
      const releaseCheckTarget = fs.existsSync(releaseServerApp)
        ? releaseServerApp
        : fs.existsSync(releaseServerIndex)
          ? releaseServerIndex
          : null;

      if (releaseCheckTarget) {
        if (fs.existsSync(releaseServerIndex)) {
          logs.push(`$ node --check ${releaseDirName}/dist/server/server/index.js`);
          flushLogs('正在校验新版本服务端入口语法...');
          await this.runCommand(process.execPath, ['--check', releaseServerIndex], {
            cwd: releaseDir,
            env: npmEnv,
            timeoutMs: 15_000,
          });
        }
        if (fs.existsSync(releaseServerApp)) {
          logs.push(`$ node --check ${releaseDirName}/dist/server/server/app.js`);
          await this.runCommand(process.execPath, ['--check', releaseServerApp], {
            cwd: releaseDir,
            env: npmEnv,
            timeoutMs: 15_000,
          });
        }
        logs.push(`$ node ${releaseDirName}/dist/server/server/${path.basename(releaseCheckTarget)} --self-check`);
        flushLogs('正在独立发布目录执行新版本启动自检 (--self-check)...');
        const selfCheckRes = await this.runCommand(process.execPath, [releaseCheckTarget, '--self-check'], {
          cwd: releaseDir,
          env: {
            ...npmEnv,
            AUTH_TOKEN: npmEnv.AUTH_TOKEN || 'self-check-ephemeral-token-1234',
            AGY_WEBUI_DATA_ROOT: projectRoot,
            AGY_WEBUI_RUNTIME_ROOT: releaseDir,
            AGY_WEBUI_RELEASE_ACTIVE: '1',
            AGY_WEBUI_RELEASE_HEAD: targetHead,
            AGY_WEBUI_RELEASE_DIR_NAME: releaseDirName,
          },
          timeoutMs: 15_000,
        });
        if (!selfCheckRes.stdout.includes('AGY_SELF_CHECK_OK')) {
          throw new Error(
            `隔离启动自检未返回就绪标记：${clampLogOutput(selfCheckRes.stdout || selfCheckRes.stderr || 'empty output')}`
          );
        }
      }

      // Pre-swap guards: verify no active work and no unexpected repo changes appeared mid-build
      if (this.sessions.hasAnyActiveWork()) {
        throw new UpdateError(
          '隔离构建已完成，但检测到活跃会话或待处理审批，已中止切换（原有运行版本未受影响），请待空闲后重试。',
          409
        );
      }
      if (!expectedBranch || !prevHead || !repoHeadAtStart) {
        throw new UpdateError('无法确定当前本地 Git 分支或起始提交，已中止切换。', 409);
      }
      const expectedRef = `refs/heads/${expectedBranch}`;
      const [statusAfterBuild, headAfterBuild, symRefAfterBuild] = await Promise.all([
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
        this.runCommand('git', ['symbolic-ref', '-q', 'HEAD'], {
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
      const currentSymRefAfterBuild = symRefAfterBuild.stdout.trim();
      if (currentSymRefAfterBuild !== expectedRef) {
        const displayBranch = currentSymRefAfterBuild.replace(/^refs\/heads\//, '') || 'HEAD';
        throw new UpdateError(
          `构建期间本地 Git 分支已变更为 ${displayBranch}（预期 ${expectedBranch}），已中止切换以防偏离当前分支。`,
          409
        );
      }
      if (headAfterBuild.stdout.trim() !== repoHeadAtStart) {
        throw new UpdateError('构建期间本地 Git HEAD 已变更，已中止切换以防偏离当前状态。', 409);
      }

      // Verify strict fast-forward ancestry before activating the isolated release
      try {
        await this.runCommand('git', ['merge-base', '--is-ancestor', prevHead, targetHead], {
          cwd: projectRoot,
          env: gitEnv,
          timeoutMs: 8_000,
        });
      } catch {
        throw new UpdateError('目标提交不再是当前版本的严格快进后代，已中止切换。', 409);
      }

      const toCommit = state.latestCommit || targetHead.slice(0, 7);

      // Stage 2 (100% synchronous, ZERO Git mutations, ZERO `.git/HEAD.lock`):
      // 1. Acquire repo-wide exclusive transaction marker via `O_CREAT | O_EXCL` (`wx`) (R15-01).
      // 2. CAS-verify `.agy-update-current.json` still matches the pre-build active release pointer.
      // 3. Atomically switch `.agy-update-current.json` to `rel-<jobId>`.
      // 4. Transition ONLY our owned transaction marker to `restarting` (or commit & remove).
      flushLogs('隔离构建校验通过，正在原子切换激活发布指针...');
      const swappingMarker: PendingUpdateMarker = {
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'swapping',
        jobId,
        restartToken,
        ownerPid: process.pid,
        fromBootId: this.bootId,
        expectedBranch,
        prevHead,
        targetHead,
        releaseDirName,
        prevRelease,
        hadDistBefore,
        hadNodeModulesBefore,
        restartMode,
        createdAt: new Date().toISOString(),
      };
      createPendingUpdateMarkerExclusive(projectRoot, swappingMarker);
      ownedPendingMarker = true;

      const pointerNow = inspectActiveReleasePointer(projectRoot);
      const stage2Mismatch = this.describeProcessReleaseMismatch(projectRoot);
      if (stage2Mismatch) {
        throw new UpdateError(stage2Mismatch, 409);
      }
      if (!isSameActivePointer(pointerNow, initialActivePointer)) {
        throw new UpdateError('切换前检测到当前激活发布指针已被其他更新任务变更，已中止本次切换。', 409);
      }
      // Verify rollback target directory & commit pair consistency BEFORE activating the candidate (R16-02).
      if (prevRelease) {
        const prevValid =
          prevRelease.targetHead === prevHead &&
          validateReleaseDirectory(projectRoot, prevRelease.releaseDirName, prevRelease.targetHead).ok;
        if (!prevValid) {
          throw new UpdateError('回滚目标发布目录与提交不一致或已损坏，已中止切换。', 409);
        }
      } else {
        const baseRollback = readBaseBuildInfoSync(projectRoot);
        const baseRollbackIntact =
          Boolean(prevHead && GIT_HEX_HASH_RE.test(prevHead)) &&
          baseRollback.valid &&
          baseRollback.head === prevHead &&
          (!hadDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'client', 'index.html'))) &&
          (!hadServerDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'server', 'server', 'index.js')));
        if (!baseRollbackIntact) {
          throw new UpdateError('基础检出回滚目标产物或构建清单不完整，已中止切换。', 409);
        }
      }

      // Re-verify candidate artifact manifest AFTER --self-check and immediately before pointer switch (R21-02).
      const candidateBuildInfoBeforeSwitch = readBaseBuildInfoSync(releaseDir);
      if (
        !candidateBuildInfoBeforeSwitch.valid ||
        candidateBuildInfoBeforeSwitch.dirty ||
        candidateBuildInfoBeforeSwitch.head !== targetHead
      ) {
        throw new UpdateError(
          `候选发布产物清单（${BASE_BUILD_INFO_REL_PATH}）在切换前复核失败（${candidateBuildInfoBeforeSwitch.reason || 'head mismatch'}），已中止切换。`,
          409
        );
      }
      const candidateReleaseValid = validateReleaseDirectory(projectRoot, releaseDirName, targetHead);
      if (!candidateReleaseValid.ok) {
        throw new UpdateError(
          `候选发布目录在切换前复核失败（${candidateReleaseValid.reason || 'invalid release'}），已中止切换。`,
          409
        );
      }

      const nextPointer: ActiveReleasePointer = {
        releaseDirName,
        targetHead,
        version: toVersion,
        jobId,
        branch: expectedBranch,
        upstream: upstreamRef,
        activatedAt: new Date().toISOString(),
      };
      writeJsonFileAtomic(pointerPath, nextPointer);
      pointerSwitched = true;

      const verifiedAfterSwitch = inspectActiveReleasePointer(projectRoot);
      if (
        !verifiedAfterSwitch.valid ||
        verifiedAfterSwitch.pointer?.releaseDirName !== releaseDirName ||
        verifiedAfterSwitch.pointer?.targetHead !== targetHead
      ) {
        throw new Error(
          `发布指针切换后完整性校验未通过：${verifiedAfterSwitch.error || 'pointer mismatch'}`
        );
      }
      logs.push(`[release] Activated ${RELEASES_DIR_NAME}/${releaseDirName} (${targetHead.slice(0, 12)})`);

      this.cachedCheck = null;
      if (this.onRestart) {
        const restartingMarker: PendingUpdateMarker = {
          ...swappingMarker,
          phase: 'restarting',
          createdAt: new Date().toISOString(),
        };
        updateOwnedPendingMarker(projectRoot, jobId, restartToken, restartingMarker);
        preserveReleaseUntilBoot = true;
        restartScheduled = true;
        restartContext = {
          jobId,
          restartToken,
          expectedBranch,
          prevHead,
          targetHead,
          releaseDirName,
          backupDirName: prevRelease?.releaseDirName,
        };
        finalJobState = {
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
      } else {
        removeOwnedPendingMarker(projectRoot, jobId, restartToken);
        ownedPendingMarker = false;
        releaseCommitted = true;
        if (prevRelease?.releaseDirName && prevRelease.releaseDirName !== releaseDirName) {
          const oldReleaseDir = resolveContainedReleaseDir(projectRoot, prevRelease.releaseDirName);
          if (oldReleaseDir) {
            try {
              removeDirectoryTreeSafelySync(oldReleaseDir);
            } catch {
              // Best-effort old release pruning
            }
          }
        }
        finalJobState = {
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
      flushLogs('正在清理隔离构建工作区...');
    } catch (err) {
      const detail = err instanceof UpdateError ? err.message : extractCommandErrorLogs(err);
      if (detail) logs.push(detail);

      let rolledBack = !pointerSwitched;
      if (pointerSwitched) {
        flushLogs('发布切换异常，正在安全回退激活发布指针...');
        let pointerRestored = false;
        try {
          const curPtrRaw = fs.existsSync(pointerPath)
            ? (JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as Partial<ActiveReleasePointer>)
            : null;
          const stillOwnedPointer = Boolean(
            curPtrRaw && curPtrRaw.releaseDirName === releaseDirName && curPtrRaw.targetHead === targetHead
          );
          if (!stillOwnedPointer) {
            logs.push('[rollback aborted] 激活发布指针已不再归属当前任务，已停止自动回退以避免覆盖其他任务。');
          } else if (prevRelease) {
            writeJsonFileAtomic(pointerPath, prevRelease);
            const verifiedPrev = inspectActiveReleasePointer(projectRoot);
            pointerRestored = Boolean(
              verifiedPrev.valid &&
                verifiedPrev.pointer?.releaseDirName === prevRelease.releaseDirName &&
                verifiedPrev.pointer?.targetHead === prevRelease.targetHead
            );
          } else {
            fs.rmSync(pointerPath, { force: true });
            const baseClientIntact =
              !hadDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'client', 'index.html'));
            const baseServerIntact =
              !hadServerDistBefore || fs.existsSync(path.join(projectRoot, 'dist', 'server', 'server', 'index.js'));
            pointerRestored = !fs.existsSync(pointerPath) && baseClientIntact && baseServerIntact;
          }
        } catch (rbErr) {
          pointerRestored = false;
          logs.push(`[rollback pointer failed] ${extractCommandErrorLogs(rbErr)}`);
        }

        rolledBack = pointerRestored;
        if (rolledBack) {
          logs.push('[rollback] 已完整恢复旧版本激活指针并校验运行产物完好（主仓库 Git 未受影响）。');
        } else {
          preserveForManualRecovery = true;
          this.unrecoveredSwapError = `上次 WebUI 发布指针切换未完成且自动回滚失败（发布目录 ${RELEASES_DIR_NAME}/${releaseDirName} 已保留），请在终端核对 ${ACTIVE_RELEASE_POINTER_FILE} 与 ${PENDING_UPDATE_MARKER_FILE} 后再重试。`;
          if (ownedPendingMarker && targetHead) {
            try {
              updateOwnedPendingMarker(projectRoot, jobId, restartToken, {
                protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
                storageMode: 'release',
                phase: 'rollback_failed',
                jobId,
                restartToken,
                ownerPid: process.pid,
                fromBootId: this.bootId,
                expectedBranch,
                prevHead,
                targetHead,
                releaseDirName,
                prevRelease,
                hadDistBefore,
                hadNodeModulesBefore,
                restartMode,
                createdAt: new Date().toISOString(),
                error: detail || (err instanceof Error ? err.message : String(err)),
              });
            } catch {
              // Pre-written `phase: 'swapping'` marker remains on disk as fail-closed fallback
            }
          }
          logs.push(`[rollback incomplete] 已保留 ${RELEASES_DIR_NAME}/${releaseDirName} 与 ${PENDING_UPDATE_MARKER_FILE} 待人工检查。`);
        }
      } else {
        logs.push('[staging] 更新已中止，运行中的旧版本、主仓库 Git 与本地文件均未受影响。');
      }

      const summaryReason = detail || (err instanceof Error ? err.message : String(err));
      const npmHint = npmInstallAttempted ? '；如依赖安装中途中断，可稍后重试或在终端手动执行 npm ci' : '';
      const errorMessage = !pointerSwitched
        ? `WebUI 隔离构建未通过（运行中的旧版本、依赖与本地文件均未受影响${npmHint}）：${summaryReason}`
        : rolledBack
          ? `WebUI 发布切换失败，已完整回退至更新前版本并校验旧产物完好（可稍后重试${npmHint}）：${summaryReason}`
          : `WebUI 更新失败且发布指针回滚未通过完整性校验，请在终端检查 ${ACTIVE_RELEASE_POINTER_FILE} 与 ${RELEASES_DIR_NAME}/ 状态：${summaryReason}`;

      this.cachedCheck = null;
      finalJobState = {
        ...this.currentJob,
        state: 'failed',
        phase: !pointerSwitched ? '隔离构建失败（旧版本未受影响）' : rolledBack ? '更新失败（已完整回退）' : '更新失败（需人工检查）',
        finishedAt: new Date().toISOString(),
        updated: false,
        restarting: false,
        rolledBack,
        output: clampLogOutput(logs.join('\n')),
        error: errorMessage,
      };
      flushLogs('正在清理隔离构建工作区...');
    } finally {
      // Remove the entire staging worktree strictly via our own lstatSync-guarded no-traversal
      // remover (NEVER handing a mutable directory to `git worktree remove --force`), then prune
      // only Git's stale worktree registration metadata via `git worktree prune` (R18-02 / R19-01 / R20-02).
      let stagingCleanupWarning: string | null = null;
      let cleanupError: string | null = null;
      try {
        removeDirectoryTreeSafelySync(stagedNodeModulesDir);
      } catch (cleanupErr) {
        cleanupError = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      }
      if (!cleanupError) {
        try {
          unlinkAllSymlinksInTreeSync(stagingDir);
        } catch (cleanupErr) {
          cleanupError = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        }
      }
      const verifyLinks = verifyNoSymlinksRemainSync(stagingDir);

      if (cleanupError || !verifyLinks.clean) {
        const reason = cleanupError || verifyLinks.error || 'unknown symlink check failure';
        stagingCleanupWarning = `未能确认隔离构建目录内的符号链接已完全拆除（${reason}），已跳过工作树清理并保留临时目录供人工排查：${stagingDir}`;
        logs.push(`[staging cleanup blocked] ${stagingCleanupWarning}`);
        console.error(`[update] ${stagingCleanupWarning}`);
      } else {
        let stagingRemoved = false;
        try {
          removeDirectoryTreeSafelySync(stagingDir);
          try {
            fs.lstatSync(stagingDir);
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
              stagingRemoved = true;
            }
          }
        } catch (cleanupErr) {
          const reason = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          stagingCleanupWarning = `隔离构建目录清理未完全完成（${reason}），临时目录保留在：${stagingDir}`;
          logs.push(`[staging cleanup warning] ${stagingCleanupWarning}`);
          console.error(`[update] ${stagingCleanupWarning}`);
        }
        if (worktreeAdded && stagingRemoved) {
          try {
            await this.runCommand('git', ['worktree', 'prune'], {
              cwd: projectRoot,
              env: gitEnv,
              timeoutMs: 15_000,
            });
          } catch {
            // Best-effort metadata prune only (never deletes working tree files)
          }
        }
      }
      try {
        removeDirectoryTreeSafelySync(noHooksDir);
      } catch {
        // Best-effort cleanup of empty hooks directory
      }
      if (!releaseCommitted && !preserveReleaseUntilBoot && !preserveForManualRecovery) {
        try {
          removeDirectoryTreeSafelySync(releaseDir);
        } catch {
          // Best-effort cleanup of ONLY our own failed/aborted release directory
        }
        if (ownedPendingMarker) {
          try {
            removeOwnedPendingMarker(projectRoot, jobId, restartToken);
          } catch {
            // Best-effort cleanup of ONLY our own owned WAL marker
          }
        }
      }
      if (finalJobState && stagingCleanupWarning) {
        finalJobState = {
          ...finalJobState,
          warning: finalJobState.warning ? `${finalJobState.warning}；${stagingCleanupWarning}` : stagingCleanupWarning,
          output: clampLogOutput(logs.join('\n')),
        };
      }
      // Release updateInFlight BEFORE publishing terminal failed/succeeded state so immediate retries never race 409 (R11-07)
      if (!restartScheduled) {
        this.updateInFlight = false;
      }
      if (finalJobState) {
        this.currentJob = finalJobState;
      }
      if (restartScheduled && restartContext && this.onRestart) {
        const restartFn = this.onRestart;
        const ctx = restartContext;
        setTimeout(() => restartFn(restartMode, ctx), this.restartDelayMs).unref();
      }
    }
  }
}
