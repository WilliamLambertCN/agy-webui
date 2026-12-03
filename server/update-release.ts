import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SelfUpdateRestartMode } from '../shared/protocol.js';
import {
  BASE_BUILD_INFO_SCHEMA_VERSION,
  GIT_HEX_HASH_RE,
  readBaseBuildInfoSync,
  sameRealPath,
  writeJsonFileAtomic,
} from './update-fs.js';
import { UpdateError } from './update-remote.js';

export interface SelfUpdateRestartContext {
  jobId: string;
  restartToken: string;
  expectedBranch: string | null;
  prevHead: string | null;
  targetHead: string;
  releaseDirName: string;
  backupDirName?: string;
}

export const PENDING_UPDATE_MARKER_FILE = '.agy-update-pending.json';
export const ACTIVE_RELEASE_POINTER_FILE = '.agy-update-current.json';
export const RELEASES_DIR_NAME = '.agy-update-releases';
export const SELF_UPDATE_PROTOCOL_VERSION = 2;
const SAFE_BACKUP_DIR_RE = /^\.agy-update-bak-[a-zA-Z0-9_-]+$/;
export const SAFE_RELEASE_DIR_RE = /^rel-[a-zA-Z0-9_-]+$/;
const SAFE_READY_FILE_RE = /^\.agy-update-ready-[a-zA-Z0-9_-]+\.json$/;

export type PendingUpdateStorageMode = 'legacy' | 'release';
export type PendingUpdatePhase = 'swapping' | 'restarting' | 'rollback_failed';

export interface ActiveReleasePointer {
  releaseDirName: string;
  targetHead: string;
  version?: string;
  jobId?: string;
  branch?: string | null;
  upstream?: string | null;
  activatedAt?: string;
}

export interface ActiveReleasePointerInspection {
  exists: boolean;
  valid: boolean;
  pointer: ActiveReleasePointer | null;
  releaseDir: string | null;
  error?: string;
}

export interface PendingUpdateMarker {
  protocolVersion?: number;
  storageMode?: PendingUpdateStorageMode;
  phase?: PendingUpdatePhase;
  jobId: string;
  restartToken?: string;
  ownerPid?: number;
  fromBootId?: string;
  expectedBranch?: string | null;
  prevHead: string | null;
  targetHead: string;
  backupDirName?: string;
  releaseDirName?: string;
  prevRelease?: ActiveReleasePointer | null;
  hadDistBefore: boolean;
  hadNodeModulesBefore: boolean;
  restartMode: SelfUpdateRestartMode;
  createdAt: string;
  error?: string;
}

export interface PendingSelfUpdateMarkerInspection {
  exists: boolean;
  valid: boolean;
  protocolVersion: number;
  storageMode: PendingUpdateStorageMode;
  phase: PendingUpdatePhase | 'legacy';
  restartMode: SelfUpdateRestartMode | null;
  jobId: string | null;
  ownerPid: number | null;
  ownerAlive: boolean | null;
  fromBootId: string | null;
  backupDirName: string | null;
  releaseDirName: string | null;
  prevRelease: ActiveReleasePointer | null;
  backupExists: boolean;
  hadDistBefore: boolean;
  targetHead: string | null;
  prevHead: string | null;
  error?: string;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    return code === 'EPERM';
  }
}

function parseActiveReleasePointerObject(raw: unknown): ActiveReleasePointer | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const releaseDirName =
    typeof obj.releaseDirName === 'string' && SAFE_RELEASE_DIR_RE.test(obj.releaseDirName)
      ? obj.releaseDirName
      : null;
  const targetHead =
    typeof obj.targetHead === 'string' && GIT_HEX_HASH_RE.test(obj.targetHead) ? obj.targetHead : null;
  if (!releaseDirName || !targetHead) return null;
  return {
    releaseDirName,
    targetHead,
    ...(typeof obj.version === 'string' && obj.version.trim() ? { version: obj.version.trim() } : {}),
    ...(typeof obj.jobId === 'string' && obj.jobId.trim() ? { jobId: obj.jobId.trim() } : {}),
    ...(typeof obj.branch === 'string' || obj.branch === null ? { branch: obj.branch } : {}),
    ...(typeof obj.upstream === 'string' || obj.upstream === null ? { upstream: obj.upstream } : {}),
    ...(typeof obj.activatedAt === 'string' && obj.activatedAt.trim() ? { activatedAt: obj.activatedAt.trim() } : {}),
  };
}

export function resolveContainedReleaseDir(projectRoot: string, releaseDirName: string): string | null {
  if (!SAFE_RELEASE_DIR_RE.test(releaseDirName)) return null;
  const releasesBase = path.join(projectRoot, RELEASES_DIR_NAME);
  if (!fs.existsSync(releasesBase)) return null;
  const candidate = path.join(releasesBase, releaseDirName);
  if (!fs.existsSync(candidate)) return null;
  try {
    const realBase = fs.realpathSync(releasesBase);
    const realCandidate = fs.realpathSync(candidate);
    const basePrefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
    const normBase = process.platform === 'win32' ? basePrefix.toLowerCase() : basePrefix;
    const normCand = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
    if (!normCand.startsWith(normBase)) return null;
    if (!fs.statSync(realCandidate).isDirectory()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

export function validateReleaseDirectory(
  projectRoot: string,
  releaseDirName: string,
  expectedHead: string
): { ok: boolean; releaseDir: string | null; reason?: string } {
  if (!SAFE_RELEASE_DIR_RE.test(releaseDirName)) {
    return { ok: false, releaseDir: null, reason: 'invalid releaseDirName' };
  }
  if (!GIT_HEX_HASH_RE.test(expectedHead)) {
    return { ok: false, releaseDir: null, reason: 'invalid targetHead' };
  }
  const releaseDir = resolveContainedReleaseDir(projectRoot, releaseDirName);
  if (!releaseDir) {
    return { ok: false, releaseDir: null, reason: `release directory ${releaseDirName} missing` };
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(releaseDir, 'package.json'), 'utf8')) as { name?: unknown };
    if (pkg.name !== 'agy-webui') {
      return { ok: false, releaseDir, reason: 'invalid release package.json' };
    }
  } catch {
    return { ok: false, releaseDir, reason: 'missing release package.json' };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(releaseDir, 'release.json'), 'utf8')) as { head?: unknown };
    if (manifest.head !== expectedHead) {
      return { ok: false, releaseDir, reason: 'release.json head mismatch' };
    }
  } catch {
    return { ok: false, releaseDir, reason: 'missing or invalid release.json' };
  }
  if (!fs.existsSync(path.join(releaseDir, 'dist', 'client', 'index.html'))) {
    return { ok: false, releaseDir, reason: 'missing dist/client/index.html' };
  }
  const hasServerEntry =
    fs.existsSync(path.join(releaseDir, 'dist', 'server', 'server', 'app.js')) ||
    fs.existsSync(path.join(releaseDir, 'dist', 'server', 'server', 'index.js'));
  if (!hasServerEntry) {
    return { ok: false, releaseDir, reason: 'missing dist/server/server entry' };
  }
  return { ok: true, releaseDir };
}

export function inspectActiveReleasePointer(projectRoot: string): ActiveReleasePointerInspection {
  const pointerPath = path.join(projectRoot, ACTIVE_RELEASE_POINTER_FILE);
  if (!fs.existsSync(pointerPath)) {
    return { exists: false, valid: false, pointer: null, releaseDir: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as unknown;
    const pointer = parseActiveReleasePointerObject(raw);
    if (!pointer) {
      return {
        exists: true,
        valid: false,
        pointer: null,
        releaseDir: null,
        error: 'missing or invalid releaseDirName/targetHead',
      };
    }
    const check = validateReleaseDirectory(projectRoot, pointer.releaseDirName, pointer.targetHead);
    if (!check.ok) {
      return {
        exists: true,
        valid: false,
        pointer,
        releaseDir: check.releaseDir,
        error: check.reason,
      };
    }
    return { exists: true, valid: true, pointer, releaseDir: check.releaseDir };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      pointer: null,
      releaseDir: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readActiveReleasePointer(projectRoot: string): ActiveReleasePointer | null {
  const inspected = inspectActiveReleasePointer(projectRoot);
  return inspected.valid ? inspected.pointer : null;
}

/**
 * Atomically creates `.agy-update-pending.json` with `O_CREAT | O_EXCL` (`wx`) so two concurrent
 * `UpdateService` instances or OS processes sharing a checkout can NEVER overwrite each other's
 * transaction marker (R15-01).
 */
export function createPendingUpdateMarkerExclusive(projectRoot: string, marker: PendingUpdateMarker): void {
  const markerPath = path.join(projectRoot, PENDING_UPDATE_MARKER_FILE);
  const payload = `${JSON.stringify(marker, null, 2)}\n`;
  let fd: number;
  try {
    fd = fs.openSync(markerPath, 'wx');
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'EEXIST') {
      throw new UpdateError(
        `检测到另一更新任务已创建待处理标记（${PENDING_UPDATE_MARKER_FILE}），已中止本次切换以防并发覆盖。`,
        409
      );
    }
    throw err;
  }
  try {
    fs.writeFileSync(fd, payload, 'utf8');
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(fd);
}

export function readOwnedPendingMarker(
  projectRoot: string,
  jobId: string,
  restartToken: string
): PendingUpdateMarker | null {
  const markerPath = path.join(projectRoot, PENDING_UPDATE_MARKER_FILE);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<PendingUpdateMarker>;
    if (parsed.jobId === jobId && parsed.restartToken === restartToken) {
      return parsed as PendingUpdateMarker;
    }
  } catch {
    // Non-matching or unreadable marker is not owned by this job
  }
  return null;
}

export function updateOwnedPendingMarker(
  projectRoot: string,
  jobId: string,
  restartToken: string,
  nextMarker: PendingUpdateMarker
): void {
  if (!readOwnedPendingMarker(projectRoot, jobId, restartToken)) {
    throw new UpdateError('待处理事务标记所有权校验失败，已拒绝覆盖其他更新任务的记录。', 409);
  }
  writeJsonFileAtomic(path.join(projectRoot, PENDING_UPDATE_MARKER_FILE), nextMarker);
}

export function removeOwnedPendingMarker(projectRoot: string, jobId: string, restartToken: string): boolean {
  if (!readOwnedPendingMarker(projectRoot, jobId, restartToken)) {
    return false;
  }
  fs.rmSync(path.join(projectRoot, PENDING_UPDATE_MARKER_FILE), { force: true });
  return true;
}

export function isSameActivePointer(
  a: ActiveReleasePointerInspection,
  b: ActiveReleasePointerInspection
): boolean {
  if (a.exists !== b.exists || a.valid !== b.valid) return false;
  if (!a.pointer && !b.pointer) return true;
  if (!a.pointer || !b.pointer) return false;
  return a.pointer.releaseDirName === b.pointer.releaseDirName && a.pointer.targetHead === b.pointer.targetHead;
}

/**
 * Inspects `.agy-update-pending.json` on disk so startup readiness reporting, pre-update
 * admission gates, and manual confirmation share ONE mandatory validity contract:
 * - Always requires a non-empty `jobId` AND a valid hex `targetHead` (R15-03).
 * - Distinguishes `storageMode: 'release'` (isolated releases under `.agy-update-releases/`) from
 *   legacy v0/v1 in-place `.agy-update-bak-*` markers.
 * - Reports `ownerPid` and live process liveness (`ownerAlive`) for crash diagnostics (R15-04).
 */
export function inspectPendingSelfUpdateMarker(projectRoot: string): PendingSelfUpdateMarkerInspection {
  const markerPath = path.join(projectRoot, PENDING_UPDATE_MARKER_FILE);
  if (!fs.existsSync(markerPath)) {
    return {
      exists: false,
      valid: false,
      protocolVersion: 0,
      storageMode: 'legacy',
      phase: 'legacy',
      restartMode: null,
      jobId: null,
      ownerPid: null,
      ownerAlive: null,
      fromBootId: null,
      backupDirName: null,
      releaseDirName: null,
      prevRelease: null,
      backupExists: false,
      hadDistBefore: true,
      targetHead: null,
      prevHead: null,
    };
  }
  try {
    const raw = fs.readFileSync(markerPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PendingUpdateMarker>;
    const hasRestartToken = typeof parsed.restartToken === 'string' && parsed.restartToken.length > 0;
    const protocolVersion =
      typeof parsed.protocolVersion === 'number' && Number.isFinite(parsed.protocolVersion)
        ? Math.floor(parsed.protocolVersion)
        : hasRestartToken
          ? 1
          : 0;
    const storageMode: PendingUpdateStorageMode = parsed.storageMode === 'release' ? 'release' : 'legacy';
    const phase: PendingUpdatePhase | 'legacy' =
      parsed.phase === 'swapping' || parsed.phase === 'restarting' || parsed.phase === 'rollback_failed'
        ? parsed.phase
        : 'legacy';
    const jobId = typeof parsed.jobId === 'string' && parsed.jobId.trim() ? parsed.jobId.trim() : null;
    const targetHead =
      typeof parsed.targetHead === 'string' && GIT_HEX_HASH_RE.test(parsed.targetHead) ? parsed.targetHead : null;
    const prevHead =
      typeof parsed.prevHead === 'string' && GIT_HEX_HASH_RE.test(parsed.prevHead) ? parsed.prevHead : null;
    const ownerPid =
      typeof parsed.ownerPid === 'number' && Number.isInteger(parsed.ownerPid) && parsed.ownerPid > 0
        ? parsed.ownerPid
        : null;
    const ownerAlive = ownerPid !== null ? isProcessAlive(ownerPid) : null;

    if (storageMode === 'release') {
      const releaseDirName =
        typeof parsed.releaseDirName === 'string' && SAFE_RELEASE_DIR_RE.test(parsed.releaseDirName)
          ? parsed.releaseDirName
          : null;
      let prevRelease: ActiveReleasePointer | null = null;
      let prevReleaseValid = true;
      if (parsed.prevRelease !== undefined && parsed.prevRelease !== null) {
        prevRelease = parseActiveReleasePointerObject(parsed.prevRelease);
        prevReleaseValid = prevRelease !== null;
      }
      const backupDirName = prevRelease?.releaseDirName ?? null;
      const backupExists = Boolean(backupDirName && resolveContainedReleaseDir(projectRoot, backupDirName));
      const valid = Boolean(jobId && targetHead && releaseDirName && prevReleaseValid);
      let diagnosticError = typeof parsed.error === 'string' ? parsed.error : undefined;
      if (!valid && !diagnosticError) {
        if (!jobId) diagnosticError = 'missing or invalid jobId';
        else if (!targetHead) diagnosticError = 'missing or invalid targetHead';
        else if (!releaseDirName) diagnosticError = 'missing or invalid releaseDirName';
        else if (!prevReleaseValid) diagnosticError = 'invalid prevRelease';
      }
      return {
        exists: true,
        valid,
        protocolVersion,
        storageMode,
        phase,
        restartMode: parsed.restartMode === 'spawn' || parsed.restartMode === 'exit' ? parsed.restartMode : null,
        jobId,
        ownerPid,
        ownerAlive,
        fromBootId: typeof parsed.fromBootId === 'string' && parsed.fromBootId ? parsed.fromBootId : null,
        backupDirName,
        releaseDirName,
        prevRelease,
        backupExists,
        hadDistBefore: parsed.hadDistBefore !== false,
        targetHead,
        prevHead,
        error: diagnosticError,
      };
    }

    const backupDirName =
      typeof parsed.backupDirName === 'string' && SAFE_BACKUP_DIR_RE.test(parsed.backupDirName)
        ? parsed.backupDirName
        : null;
    const backupExists = Boolean(backupDirName && fs.existsSync(path.join(projectRoot, backupDirName)));
    const valid = Boolean(jobId && targetHead && backupDirName);
    let diagnosticError = typeof parsed.error === 'string' ? parsed.error : undefined;
    if (!valid && !diagnosticError) {
      if (!jobId) diagnosticError = 'missing or invalid jobId';
      else if (!targetHead) diagnosticError = 'missing or invalid targetHead';
      else if (!backupDirName) diagnosticError = 'missing or invalid backupDirName';
    }
    return {
      exists: true,
      valid,
      protocolVersion,
      storageMode,
      phase,
      restartMode: parsed.restartMode === 'spawn' || parsed.restartMode === 'exit' ? parsed.restartMode : null,
      jobId,
      ownerPid,
      ownerAlive,
      fromBootId: typeof parsed.fromBootId === 'string' && parsed.fromBootId ? parsed.fromBootId : null,
      backupDirName,
      releaseDirName: null,
      prevRelease: null,
      backupExists,
      hadDistBefore: parsed.hadDistBefore !== false,
      targetHead,
      prevHead,
      error: diagnosticError,
    };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      protocolVersion: 0,
      storageMode: 'legacy',
      phase: 'legacy',
      restartMode: null,
      jobId: null,
      ownerPid: null,
      ownerAlive: null,
      fromBootId: null,
      backupDirName: null,
      releaseDirName: null,
      prevRelease: null,
      backupExists: false,
      hadDistBefore: true,
      targetHead: null,
      prevHead: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function describePendingUpdateBlockReason(projectRoot: string, unrecoveredSwapError: string | null): string | null {
  if (unrecoveredSwapError) {
    return unrecoveredSwapError;
  }
  const activeRelease = inspectActiveReleasePointer(projectRoot);
  if (activeRelease.exists && !activeRelease.valid) {
    return `检测到损坏或不完整的发布指针（${ACTIVE_RELEASE_POINTER_FILE}${activeRelease.error ? `：${activeRelease.error}` : ''}），已阻止新更新；请在终端检查 ${ACTIVE_RELEASE_POINTER_FILE} 与 ${RELEASES_DIR_NAME}/ 后重试。`;
  }
  const info = inspectPendingSelfUpdateMarker(projectRoot);
  if (!info.exists) return null;
  if (!info.valid) {
    return `检测到损坏或不完整的自更新待处理标记（${PENDING_UPDATE_MARKER_FILE}${info.error ? `：${info.error}` : ''}），为避免误删备份或覆盖事务已阻止新更新，请在终端检查并手动清理后重试。`;
  }
  const dirNote =
    info.storageMode === 'release'
      ? `，隔离发布目录 ${info.releaseDirName || 'unknown'}${info.backupDirName ? `，旧版本 ${info.backupDirName}${info.backupExists ? '（仍存在于磁盘）' : '（已不存在）'}` : ''}`
      : info.backupDirName
        ? `，备份目录 ${info.backupDirName}${info.backupExists ? '（仍存在于磁盘）' : '（已不存在）'}`
        : '';
  if (info.phase === 'swapping' || info.phase === 'rollback_failed') {
    const stageLabel = info.phase === 'swapping' ? '切换中断（swapping）' : '回滚未完成（rollback_failed）';
    const ownerNote =
      info.ownerPid !== null
        ? `，进程 PID=${info.ownerPid}${info.ownerAlive ? '（仍在运行）' : '（已退出）'}`
        : '';
    const gitHint =
      info.storageMode === 'release'
        ? `（主仓库 Git 未被修改，无需清理 Git 锁；请核对 ${ACTIVE_RELEASE_POINTER_FILE} 与 ${RELEASES_DIR_NAME}/ 后清理 ${PENDING_UPDATE_MARKER_FILE}）`
        : `；请在终端核对 Git 与 dist 状态并手动恢复或清理 ${PENDING_UPDATE_MARKER_FILE} 后再重试`;
    return `检测到上次自更新处于未恢复状态（${stageLabel}，任务 ${info.jobId || 'unknown'}${ownerNote}${dirNote}），已阻止新更新${gitHint}。`;
  }
  const protoLabel = info.protocolVersion === 0 ? '旧版无回执协议（v0）' : `协调协议 v${info.protocolVersion}`;
  return `检测到上次自更新遗留的待处理标记（${PENDING_UPDATE_MARKER_FILE}，${protoLabel}，任务 ${info.jobId || 'unknown'}${dirNote}），为避免覆盖唯一备份索引已阻止新更新；若当前新版运行正常，可在下方确认清理该备份或手动删除上述标记与旧目录。`;
}

export interface CleanupBackupVerification {
  currentBootId?: string;
  currentHead?: string | null;
  runningMode?: 'release' | 'base' | 'dev';
  runningReleaseDirName?: string | null;
  expectedJobId?: string;
  expectedRestartToken?: string;
  skipAutoCleanup?: boolean;
  /**
   * Required when cleaning a `restartMode: 'spawn'` pending marker.
   * Only the detached restart coordinator (or an explicit coordinator test) may commit
   * backup deletion after verifying candidate PID, ready receipt, and listening port (R12-01).
   */
  allowSpawnCleanup?: boolean;
}

export interface RunningReleaseIdentity {
  mode: 'release' | 'base' | 'dev';
  releaseDirName: string | null;
  runtimeRoot: string;
  head: string | null;
  identityUnknown: boolean;
  unknownReason?: string;
}

export interface ProcessIdentityResolveOptions {
  loadedModuleRoot?: string;
  isDevSource?: boolean;
  identity?: RunningReleaseIdentity;
}

function normalizeIdentityOptions(
  input?: string | ProcessIdentityResolveOptions
): ProcessIdentityResolveOptions {
  if (typeof input === 'string') return { loadedModuleRoot: input };
  return input ?? {};
}

/**
 * Resolves the booted artifact identity of THIS running process (strictly separated from BOTH
 * `.agy-update-current.json` AND live checkout `git rev-parse HEAD`, R16-01 / R17-01):
 * - TypeScript source execution (`tsx` dev mode): always reports `mode: 'dev'`, `head: null`,
 *   `identityUnknown: true` so dev runs NEVER auto-clean or confirm production backups.
 * - Delegated isolated release (`AGY_WEBUI_RELEASE_ACTIVE=1`): validates `releaseDirName`,
 *   `targetHead`, `release.json`, `AGY_WEBUI_RUNTIME_ROOT`, and `loadedModuleRoot` realpaths.
 * - Compiled base checkout: reads ONLY `dist/build-info.json` stamped at build time (NEVER
 *   live `git rev-parse HEAD`); untraceable builds report `head: null`, `identityUnknown: true`.
 */
export function resolveProcessReleaseIdentity(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: string | ProcessIdentityResolveOptions
): RunningReleaseIdentity {
  const opts = normalizeIdentityOptions(options);
  if (opts.identity) {
    return opts.identity;
  }
  if (opts.isDevSource) {
    return {
      mode: 'dev',
      releaseDirName: null,
      runtimeRoot: path.resolve(opts.loadedModuleRoot || projectRoot),
      head: null,
      identityUnknown: true,
      unknownReason: 'running from TypeScript source (dev mode)',
    };
  }
  if (env.AGY_WEBUI_RELEASE_ACTIVE === '1') {
    const envDirName = env.AGY_WEBUI_RELEASE_DIR_NAME?.trim() || '';
    const envHead = env.AGY_WEBUI_RELEASE_HEAD?.trim() || '';
    const envRuntimeRoot = env.AGY_WEBUI_RUNTIME_ROOT?.trim() || '';
    if (!SAFE_RELEASE_DIR_RE.test(envDirName) || !GIT_HEX_HASH_RE.test(envHead) || !envRuntimeRoot) {
      return {
        mode: 'release',
        releaseDirName: null,
        runtimeRoot: '',
        head: null,
        identityUnknown: true,
        unknownReason: 'missing or invalid AGY_WEBUI_RELEASE_* environment',
      };
    }
    const check = validateReleaseDirectory(projectRoot, envDirName, envHead);
    if (!check.ok || !check.releaseDir) {
      return {
        mode: 'release',
        releaseDirName: null,
        runtimeRoot: '',
        head: null,
        identityUnknown: true,
        unknownReason: check.reason || 'invalid release directory',
      };
    }
    if (!sameRealPath(envRuntimeRoot, check.releaseDir)) {
      return {
        mode: 'release',
        releaseDirName: null,
        runtimeRoot: '',
        head: null,
        identityUnknown: true,
        unknownReason: 'AGY_WEBUI_RUNTIME_ROOT mismatch',
      };
    }
    if (opts.loadedModuleRoot && !sameRealPath(opts.loadedModuleRoot, check.releaseDir)) {
      return {
        mode: 'release',
        releaseDirName: null,
        runtimeRoot: '',
        head: null,
        identityUnknown: true,
        unknownReason: 'loaded module root does not match active release directory',
      };
    }
    return {
      mode: 'release',
      releaseDirName: envDirName,
      runtimeRoot: check.releaseDir,
      head: envHead,
      identityUnknown: false,
    };
  }
  const baseRoot = path.resolve(opts.loadedModuleRoot || projectRoot);
  const baseBuild = readBaseBuildInfoSync(baseRoot);
  if (baseBuild.valid && baseBuild.head) {
    return {
      mode: 'base',
      releaseDirName: null,
      runtimeRoot: baseRoot,
      head: baseBuild.head,
      identityUnknown: false,
    };
  }
  return {
    mode: 'base',
    releaseDirName: null,
    runtimeRoot: baseRoot,
    head: null,
    identityUnknown: true,
    unknownReason: baseBuild.reason || 'missing dist/build-info.json',
  };
}

/**
 * Returns the artifact commit HEAD booted by THIS running process (from validated isolated
 * `release.json` or base `dist/build-info.json` — NEVER inferred from `.agy-update-current.json`
 * or live checkout `git rev-parse HEAD`, R16-01 / R17-01).
 */
export function readActiveReleaseHeadSync(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: string | ProcessIdentityResolveOptions
): string | null {
  return resolveProcessReleaseIdentity(projectRoot, env, options).head;
}

/**
 * Reports readiness from a newly booted server process (inside `server.listen`).
 * Uses the process's frozen booted artifact identity (`release.json` or `dist/build-info.json`,
 * NEVER source `git rev-parse HEAD` or disk pointer `.agy-update-current.json`, R16-01 / R17-01).
 */
export function reportSelfUpdateListening(
  projectRoot: string,
  bootId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: string | ProcessIdentityResolveOptions
): {
  cleaned: boolean;
  backupDirName?: string;
  readyReported?: boolean;
  readyError?: string;
} {
  const identity = resolveProcessReleaseIdentity(projectRoot, env, options);
  const currentHead = identity.head;
  const readyFileRaw = env.AGY_SELF_UPDATE_READY_FILE?.trim();
  const restartToken = env.AGY_SELF_UPDATE_TOKEN?.trim();
  const jobId = env.AGY_SELF_UPDATE_JOB_ID?.trim();
  const skipAutoCleanup = env.AGY_SELF_UPDATE_SKIP_AUTO_CLEANUP === '1';

  if (readyFileRaw) {
    const readyName = path.basename(readyFileRaw);
    if (!restartToken || !jobId || !SAFE_READY_FILE_RE.test(readyName)) {
      const readyError = 'Invalid self-update ready receipt parameters; preserving rollback backup.';
      console.error(`[update] ${readyError}`);
      return { cleaned: false, readyReported: false, readyError };
    }
    const targetPath = path.join(projectRoot, readyName);
    const tmpPath = `${targetPath}.${process.pid}.tmp`;
    const payload = {
      jobId,
      restartToken,
      targetHead: currentHead,
      releaseMode: identity.mode,
      releaseDirName: identity.releaseDirName,
      pid: process.pid,
      bootId,
      listening: true,
      protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
      timestamp: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');
      fs.renameSync(tmpPath, targetPath);
      return { cleaned: false, readyReported: true };
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      const readyError = err instanceof Error ? err.message : String(err);
      console.error(
        `[update] Failed to persist self-update ready receipt (${readyName}); preserving rollback backup: ${readyError}`
      );
      return { cleaned: false, readyReported: false, readyError };
    }
  }

  return cleanupCompletedSelfUpdateBackups(projectRoot, {
    currentBootId: bootId,
    currentHead,
    runningMode: identity.mode,
    runningReleaseDirName: identity.releaseDirName,
    expectedJobId: jobId || undefined,
    expectedRestartToken: restartToken || undefined,
    skipAutoCleanup,
  });
}

/**
 * Cleans up the preserved self-update backup / previous release directory & pending marker ONLY
 * when the marker is complete (mandatory valid `targetHead`, R15-03), not an unrecovered
 * `swapping`/`rollback_failed` transaction (R14-01), and THIS running process proves via its
 * booted artifact manifest (`release.json` or `dist/build-info.json`) that it loaded the exact
 * target release / build (R08-04, R11-03, R16-01, R17-01).
 */
export function cleanupCompletedSelfUpdateBackups(
  projectRoot: string,
  verification?: CleanupBackupVerification
): {
  cleaned: boolean;
  backupDirName?: string;
} {
  if (verification?.skipAutoCleanup) {
    return { cleaned: false };
  }
  const info = inspectPendingSelfUpdateMarker(projectRoot);
  if (!info.exists || !info.valid || !info.targetHead || !info.jobId) {
    return { cleaned: false };
  }
  if (info.phase === 'swapping' || info.phase === 'rollback_failed') {
    return { cleaned: false };
  }
  if (info.fromBootId && verification?.currentBootId && verification.currentBootId === info.fromBootId) {
    return { cleaned: false };
  }

  const needsProcessIdentity =
    verification?.currentHead === undefined ||
    verification?.runningMode === undefined ||
    verification?.runningReleaseDirName === undefined;
  const processIdentity = needsProcessIdentity ? resolveProcessReleaseIdentity(projectRoot) : null;
  const actualHead =
    verification && verification.currentHead !== undefined
      ? verification.currentHead
      : (processIdentity?.head ?? null);
  const runningMode = verification?.runningMode ?? processIdentity?.mode ?? 'base';
  const runningReleaseDirName =
    verification && verification.runningReleaseDirName !== undefined
      ? verification.runningReleaseDirName
      : (processIdentity?.releaseDirName ?? null);
  if (!actualHead || actualHead !== info.targetHead) {
    return { cleaned: false };
  }

  const markerPath = path.join(projectRoot, PENDING_UPDATE_MARKER_FILE);
  let rawRestartToken = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { restartToken?: unknown };
    if (typeof parsed.restartToken === 'string') rawRestartToken = parsed.restartToken;
  } catch {
    return { cleaned: false };
  }

  if (info.restartMode === 'spawn') {
    if (
      !verification?.allowSpawnCleanup ||
      !rawRestartToken ||
      verification?.expectedJobId !== info.jobId ||
      verification?.expectedRestartToken !== rawRestartToken
    ) {
      return { cleaned: false };
    }
  }

  if (info.storageMode === 'release') {
    // Process MUST have actually booted the exact target isolated release directory (R16-01).
    if (runningMode !== 'release' || !runningReleaseDirName || runningReleaseDirName !== info.releaseDirName) {
      return { cleaned: false };
    }
    const activePtr = inspectActiveReleasePointer(projectRoot);
    if (
      !activePtr.valid ||
      !activePtr.pointer ||
      activePtr.pointer.releaseDirName !== info.releaseDirName ||
      activePtr.pointer.targetHead !== info.targetHead
    ) {
      return { cleaned: false };
    }
    const prevDirName = info.prevRelease?.releaseDirName;
    if (prevDirName && prevDirName !== info.releaseDirName) {
      const prevReleaseDir = resolveContainedReleaseDir(projectRoot, prevDirName);
      if (prevReleaseDir) {
        try {
          fs.rmSync(prevReleaseDir, { recursive: true, force: true });
        } catch {
          return { cleaned: false };
        }
      }
    }
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {
      // Best-effort marker cleanup
    }
    console.log(
      `[update] New server process is listening on release ${info.releaseDirName}; cleaned up pending update state${prevDirName ? ` (removed previous release ${prevDirName})` : ''}.`
    );
    return { cleaned: true, backupDirName: prevDirName || undefined };
  }

  // Legacy in-place backup: MUST be running a compiled base build whose `dist/build-info.json`
  // matches `info.targetHead` (never `dev` source mode, never untraceable/stale `dist/`, R17-01).
  if (runningMode !== 'base' || !info.backupDirName) {
    return { cleaned: false };
  }
  const baseBuild = readBaseBuildInfoSync(projectRoot);
  if (!baseBuild.valid || baseBuild.head !== info.targetHead) {
    return { cleaned: false };
  }
  const backupDir = path.join(projectRoot, info.backupDirName);
  try {
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch {
    return { cleaned: false };
  }
  try {
    fs.rmSync(markerPath, { force: true });
  } catch {
    // Best-effort marker cleanup
  }
  console.log(`[update] New server process is listening; cleaned up previous update backup (${info.backupDirName}).`);
  return { cleaned: true, backupDirName: info.backupDirName };
}

/**
 * Builds the detached restart coordinator script used by `SELF_UPDATE_RESTART_MODE=spawn`.
 * Operates strictly on `.agy-update-current.json` and `.agy-update-releases/` (never touches
 * the repository's Git working tree, refs, index, or `.git/HEAD.lock`).
 * Exported so automated tests can execute the exact production helper against isolated workspaces.
 */
export function buildDetachedSelfRestartHelperScript(): string {
  return [
    "const crypto = require('node:crypto');",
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
    "const jobId = process.env.AGY_RESTART_JOB_ID || '';",
    "const restartToken = process.env.AGY_RESTART_TOKEN || '';",
    "const targetHead = process.env.AGY_RESTART_TARGET_HEAD || '';",
    'const waitOldMs = Math.max(200, Number(process.env.AGY_RESTART_WAIT_OLD_MS || 15000));',
    'const preSpawnDelayMs = Math.max(0, Number(process.env.AGY_RESTART_PRE_SPAWN_DELAY_MS || 2500));',
    'const readyTimeoutMs = Math.max(500, Number(process.env.AGY_RESTART_READY_TIMEOUT_MS || 15000));',
    `const pendingFile = path.join(cwd, '${PENDING_UPDATE_MARKER_FILE}');`,
    `const pointerFile = path.join(cwd, '${ACTIVE_RELEASE_POINTER_FILE}');`,
    `const releasesBase = path.join(cwd, '${RELEASES_DIR_NAME}');`,
    'const hexHashRe = /^[0-9a-f]{7,64}$/i;',
    'const safeReleaseRe = /^rel-[a-zA-Z0-9_-]+$/;',
    'const safeBackupRe = /^\\.agy-update-bak-[a-zA-Z0-9_-]+$/;',
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const isAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };',
    'const isPortOpen = () => new Promise((resolve) => {',
    '  const sock = net.createConnection({ host: probeHost, port });',
    '  const done = (v) => { sock.destroy(); resolve(v); };',
    '  sock.setTimeout(800, () => done(false));',
    "  sock.once('connect', () => done(true));",
    "  sock.once('error', () => done(false));",
    '});',
    'const writeJsonAtomic = (filePath, payload) => {',
    "  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;",
    '  try {',
    "    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\\n`, 'utf8');",
    '    fs.renameSync(tmpPath, filePath);',
    '  } catch (err) {',
    '    try { fs.rmSync(tmpPath, { force: true }); } catch {}',
    '    throw err;',
    '  }',
    '};',
    'const resolveContainedReleaseDir = (name) => {',
    '  if (typeof name !== \'string\' || !safeReleaseRe.test(name)) return null;',
    '  if (!fs.existsSync(releasesBase)) return null;',
    '  const candidate = path.join(releasesBase, name);',
    '  if (!fs.existsSync(candidate)) return null;',
    '  try {',
    '    const realBase = fs.realpathSync(releasesBase);',
    '    const realCand = fs.realpathSync(candidate);',
    '    const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;',
    "    const nb = process.platform === 'win32' ? prefix.toLowerCase() : prefix;",
    "    const nc = process.platform === 'win32' ? realCand.toLowerCase() : realCand;",
    '    if (!nc.startsWith(nb) || !fs.statSync(realCand).isDirectory()) return null;',
    '    return realCand;',
    '  } catch { return null; }',
    '};',
    'const validateReleaseDir = (name, expectedHead) => {',
    '  if (!hexHashRe.test(expectedHead)) return null;',
    '  const dir = resolveContainedReleaseDir(name);',
    '  if (!dir) return null;',
    '  try {',
    "    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));",
    "    if (!pkg || pkg.name !== 'agy-webui') return null;",
    "    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));",
    '    if (!manifest || manifest.head !== expectedHead) return null;',
    '  } catch { return null; }',
    "  if (!fs.existsSync(path.join(dir, 'dist', 'client', 'index.html'))) return null;",
    "  const hasServer = fs.existsSync(path.join(dir, 'dist', 'server', 'server', 'app.js')) || fs.existsSync(path.join(dir, 'dist', 'server', 'server', 'index.js'));",
    '  return hasServer ? dir : null;',
    '};',
    'const readValidPointer = () => {',
    '  if (!fs.existsSync(pointerFile)) return null;',
    '  try {',
    "    const ptr = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));",
    "    if (!ptr || typeof ptr.releaseDirName !== 'string' || typeof ptr.targetHead !== 'string') return null;",
    '    if (!validateReleaseDir(ptr.releaseDirName, ptr.targetHead)) return null;',
    '    return ptr;',
    '  } catch { return null; }',
    '};',
    "const readGitHead = () => { try { const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 8000, windowsHide: true }).trim(); return hexHashRe.test(out) ? out : null; } catch { return null; } };",
    "const sha256Re = /^[0-9a-f]{64}$/i;",
    'const readBaseBuildHead = () => {',
    '  try {',
    "    const distDir = path.join(cwd, 'dist');",
    "    const raw = JSON.parse(fs.readFileSync(path.join(distDir, 'build-info.json'), 'utf8'));",
    `    if (!raw || raw.schemaVersion !== ${BASE_BUILD_INFO_SCHEMA_VERSION} || raw.dirty !== false) return null;`,
    "    if (typeof raw.head !== 'string' || !hexHashRe.test(raw.head)) return null;",
    "    if (typeof raw.artifactsSha256 !== 'string' || !sha256Re.test(raw.artifactsSha256)) return null;",
    "    if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) return null;",
    '    const expectedKeys = Object.keys(raw.files).sort();',
    '    if (raw.fileCount !== expectedKeys.length || expectedKeys.length < 2) return null;',
    '    const actualFiles = {};',
    "    for (const sec of ['client', 'server']) {",
    '      const secRoot = path.join(distDir, sec);',
    '      if (!fs.existsSync(secRoot)) return null;',
    '      const rStat = fs.lstatSync(secRoot);',
    '      if (rStat.isSymbolicLink() || !rStat.isDirectory()) return null;',
    '      const stack = [secRoot];',
    '      while (stack.length > 0) {',
    '        const cur = stack.pop();',
    '        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {',
    '          const fp = path.join(cur, ent.name);',
    '          const st = fs.lstatSync(fp);',
    '          if (st.isSymbolicLink()) return null;',
    '          if (st.isDirectory()) stack.push(fp);',
    '          else if (st.isFile()) {',
    "            const rel = path.relative(distDir, fp).split(path.sep).join('/');",
    "            actualFiles[rel] = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');",
    '          }',
    '        }',
    '      }',
    '    }',
    "    if (!actualFiles['client/index.html'] || (!actualFiles['server/server/app.js'] && !actualFiles['server/server/index.js'])) return null;",
    '    const actualKeys = Object.keys(actualFiles).sort();',
    '    if (actualKeys.length !== expectedKeys.length) return null;',
    "    const digest = crypto.createHash('sha256');",
    '    for (const k of expectedKeys) {',
    '      const exp = raw.files[k];',
    "      if (typeof exp !== 'string' || actualFiles[k] !== exp.toLowerCase()) return null;",
    "      digest.update(`${k}\\0${actualFiles[k]}\\n`, 'utf8');",
    '    }',
    "    if (digest.digest('hex') !== raw.artifactsSha256.toLowerCase()) return null;",
    '    return raw.head;',
    '  } catch { return null; }',
    '};',
    'const waitForVerifiedReady = async (child, expectedToken, expectedHead, readyFile, expectedReleaseDirName) => {',
    '  if (!hexHashRe.test(expectedHead)) return false;',
    '  const readyDeadline = Date.now() + readyTimeoutMs;',
    '  while (Date.now() < readyDeadline) {',
    '    if (!child.pid || !isAlive(child.pid)) return false;',
    '    if (fs.existsSync(readyFile)) {',
    '      try {',
    "        const rec = JSON.parse(fs.readFileSync(readyFile, 'utf8'));",
    '        const tokenOk = rec && rec.listening === true && rec.jobId === jobId && rec.restartToken === expectedToken && rec.pid === child.pid;',
    '        const headOk = rec && rec.targetHead === expectedHead;',
    '        const releaseOk = expectedReleaseDirName',
    "          ? (rec && rec.releaseMode === 'release' && rec.releaseDirName === expectedReleaseDirName)",
    "          : (rec && rec.releaseMode !== 'release' && rec.releaseMode !== 'dev');",
    '        if (tokenOk && headOk && releaseOk && (await isPortOpen()) && isAlive(child.pid)) {',
    '          return true;',
    '        }',
    '      } catch {}',
    '    }',
    '    await sleep(200);',
    '  }',
    '  return false;',
    '};',
    'const rollbackPending = () => {',
    '  if (!fs.existsSync(pendingFile)) return null;',
    '  let marker;',
    "  try { marker = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return null; }",
    '  if (!marker || marker.jobId !== jobId || marker.restartToken !== restartToken) return null;',
    "  if (marker.phase === 'swapping' || marker.phase === 'rollback_failed') return null;",
    "  if (marker.storageMode !== 'release') return null;",
    "  const relName = typeof marker.releaseDirName === 'string' ? marker.releaseDirName : '';",
    '  if (!safeReleaseRe.test(relName)) return null;',
    "  const prevHead = typeof marker.prevHead === 'string' ? marker.prevHead : '';",
    "  const expectedHead = typeof marker.targetHead === 'string' ? marker.targetHead : '';",
    '  if (!hexHashRe.test(prevHead) || !hexHashRe.test(expectedHead)) return null;',
    '  // Verify pointer ownership before rollback so another concurrent release cannot be overwritten (R15-01)',
    '  let curPtr;',
    "  try { curPtr = JSON.parse(fs.readFileSync(pointerFile, 'utf8')); } catch { return null; }",
    '  if (!curPtr || curPtr.releaseDirName !== relName || curPtr.targetHead !== expectedHead) return null;',
    '  const prevRel = marker.prevRelease || null;',
    '  if (prevRel) {',
    "    if (typeof prevRel.releaseDirName !== 'string' || typeof prevRel.targetHead !== 'string') return null;",
    '    if (prevRel.targetHead !== prevHead) return null;',
    '    if (!validateReleaseDir(prevRel.releaseDirName, prevRel.targetHead)) return null;',
    '    try { writeJsonAtomic(pointerFile, prevRel); } catch { return null; }',
    '  } else {',
    '    const baseHead = readBaseBuildHead();',
    '    if (!baseHead || baseHead !== prevHead || !fs.existsSync(entry)) return null;',
    '    try { fs.rmSync(pointerFile, { force: true }); } catch { return null; }',
    '    if (fs.existsSync(pointerFile)) return null;',
    '  }',
    '  return { prevHead, failedReleaseName: relName, prevReleaseName: prevRel ? prevRel.releaseDirName : null };',
    '};',
    'const commitPendingCleanup = () => {',
    '  if (!fs.existsSync(pendingFile)) return;',
    '  let marker;',
    "  try { marker = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return; }",
    '  if (!marker || marker.jobId !== jobId || marker.restartToken !== restartToken) return;',
    "  if (marker.phase === 'swapping' || marker.phase === 'rollback_failed') return;",
    "  const expectedHead = typeof marker.targetHead === 'string' ? marker.targetHead : '';",
    '  if (!hexHashRe.test(expectedHead)) return;',
    "  if (marker.storageMode === 'release') {",
    "    const relName = typeof marker.releaseDirName === 'string' ? marker.releaseDirName : '';",
    '    if (!safeReleaseRe.test(relName)) return;',
    '    const curPtr = readValidPointer();',
    '    if (!curPtr || curPtr.releaseDirName !== relName || curPtr.targetHead !== expectedHead) return;',
    '    const prevRel = marker.prevRelease || null;',
    "    if (prevRel && typeof prevRel.releaseDirName === 'string' && prevRel.releaseDirName !== relName) {",
    '      const prevDir = resolveContainedReleaseDir(prevRel.releaseDirName);',
    '      if (prevDir) {',
    '        try { fs.rmSync(prevDir, { recursive: true, force: true }); } catch { return; }',
    '      }',
    '    }',
    '    try { fs.rmSync(pendingFile, { force: true }); } catch {}',
    '    return;',
    '  }',
    '  if (readBaseBuildHead() !== expectedHead || readGitHead() !== expectedHead) return;',
    "  const bakName = typeof marker.backupDirName === 'string' ? marker.backupDirName : '';",
    '  if (!safeBackupRe.test(bakName)) return;',
    '  const bakRoot = path.join(cwd, bakName);',
    '  try {',
    '    if (fs.existsSync(bakRoot)) fs.rmSync(bakRoot, { recursive: true, force: true });',
    '  } catch {',
    '    return;',
    '  }',
    '  try { fs.rmSync(pendingFile, { force: true }); } catch {}',
    '};',
    '(async () => {',
    '  const deadline = Date.now() + waitOldMs;',
    '  while (Date.now() < deadline && isAlive(oldPid)) await sleep(200);',
    '  if (preSpawnDelayMs > 0) await sleep(preSpawnDelayMs);',
    '  // Only assume an external daemon already launched the verified new version if pendingFile was already cleared',
    '  if (!fs.existsSync(pendingFile) && (await isPortOpen())) process.exit(0);',
    '  if (!entry || !jobId || !restartToken || !hexHashRe.test(targetHead)) process.exit(1);',
    '  const cleanEnv = { ...process.env };',
    '  for (const k of Object.keys(cleanEnv)) {',
    "    if (k.startsWith('AGY_RESTART_') || k.startsWith('AGY_SELF_UPDATE_') || k.startsWith('AGY_WEBUI_RELEASE_') || k === 'AGY_WEBUI_DATA_ROOT' || k === 'AGY_WEBUI_RUNTIME_ROOT') delete cleanEnv[k];",
    '  }',
    "  const readyFile = path.join(cwd, `.agy-update-ready-${jobId}.json`);",
    '  try { fs.rmSync(readyFile, { force: true }); } catch {}',
    '  const childEnv = {',
    '    ...cleanEnv,',
    '    AGY_SELF_UPDATE_JOB_ID: jobId,',
    '    AGY_SELF_UPDATE_TOKEN: restartToken,',
    '    AGY_SELF_UPDATE_TARGET_HEAD: targetHead,',
    '    AGY_SELF_UPDATE_READY_FILE: readyFile,',
    `    AGY_SELF_UPDATE_PROTOCOL_VERSION: '${SELF_UPDATE_PROTOCOL_VERSION}',`,
    '  };',
    '  let expectedCandidateRelease = null;',
    '  if (fs.existsSync(pendingFile)) {',
    '    try {',
    "      const m = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));",
    "      if (m && m.jobId === jobId && m.restartToken === restartToken && m.storageMode === 'release' && typeof m.releaseDirName === 'string' && safeReleaseRe.test(m.releaseDirName)) {",
    '        expectedCandidateRelease = m.releaseDirName;',
    '      }',
    '    } catch {}',
    '  }',
    "  const child = spawn(process.execPath, [entry, ...extraArgv], { cwd, env: childEnv, detached: true, stdio: 'ignore', windowsHide: true });",
    '  child.unref();',
    '  const ready = await waitForVerifiedReady(child, restartToken, targetHead, readyFile, expectedCandidateRelease);',
    '  try { fs.rmSync(readyFile, { force: true }); } catch {}',
    '  if (ready) {',
    '    commitPendingCleanup();',
    '    process.exit(0);',
    '  }',
    '  if (child.pid && isAlive(child.pid)) {',
    '    try { process.kill(child.pid); } catch {}',
    '    await sleep(500);',
    '  }',
    '  const rolled = rollbackPending();',
    '  if (rolled) {',
    "    const rollbackToken = crypto.randomBytes(16).toString('hex');",
    "    const rbReadyFile = path.join(cwd, `.agy-update-ready-rb-${jobId}.json`);",
    '    try { fs.rmSync(rbReadyFile, { force: true }); } catch {}',
    '    const rbEnv = {',
    '      ...cleanEnv,',
    '      AGY_SELF_UPDATE_JOB_ID: jobId,',
    '      AGY_SELF_UPDATE_TOKEN: rollbackToken,',
    '      AGY_SELF_UPDATE_TARGET_HEAD: rolled.prevHead,',
    '      AGY_SELF_UPDATE_READY_FILE: rbReadyFile,',
    `      AGY_SELF_UPDATE_PROTOCOL_VERSION: '${SELF_UPDATE_PROTOCOL_VERSION}',`,
    "      AGY_SELF_UPDATE_SKIP_AUTO_CLEANUP: '1',",
    '    };',
    "    const recovered = spawn(process.execPath, [entry, ...extraArgv], { cwd, env: rbEnv, detached: true, stdio: 'ignore', windowsHide: true });",
    '    recovered.unref();',
    '    const recoveredReady = await waitForVerifiedReady(recovered, rollbackToken, rolled.prevHead, rbReadyFile, rolled.prevReleaseName);',
    '    try { fs.rmSync(rbReadyFile, { force: true }); } catch {}',
    '    if (recoveredReady) {',
    '      if (rolled.failedReleaseName && rolled.failedReleaseName !== rolled.prevReleaseName) {',
    '        const failedDir = resolveContainedReleaseDir(rolled.failedReleaseName);',
    '        if (failedDir) { try { fs.rmSync(failedDir, { recursive: true, force: true }); } catch {} }',
    '      }',
    '      try { fs.rmSync(pendingFile, { force: true }); } catch {}',
    '    }',
    '  }',
    '  process.exit(1);',
    '})().catch(() => process.exit(1));',
  ].join('\n');
}

/**
 * Spawns a tiny detached Node helper for `SELF_UPDATE_RESTART_MODE=spawn` (unsupervised machines).
 * All parameters are passed via environment variables (zero string interpolation into code):
 * 1. Waits until `oldPid` fully exits so the listening port is freed.
 * 2. Spawns the stable launcher entry script with an unforgeable per-job `restartToken` + ready receipt path.
 * 3. Verifies live candidate PID + matching ready receipt (`jobId`/`restartToken`/`pid`/`targetHead`) + open port (R11-03).
 * 4. On boot failure, atomically rolls back `.agy-update-current.json` to `prevRelease` (without touching Git),
 *    boots the previous release, and deletes the failed release & marker ONLY after the recovered server proves ready (R11-02, R15-02).
 */
export function spawnDetachedSelfRestart(options: {
  oldPid: number;
  port: number;
  host: string;
  entryScript: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  jobId: string;
  restartToken: string;
  targetHead: string;
}): void {
  const probeHost =
    !options.host || options.host === '0.0.0.0'
      ? '127.0.0.1'
      : options.host === '::'
        ? '::1'
        : options.host;
  const helperScript = buildDetachedSelfRestartHelperScript();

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
      AGY_RESTART_JOB_ID: options.jobId,
      AGY_RESTART_TOKEN: options.restartToken,
      AGY_RESTART_TARGET_HEAD: options.targetHead,
    },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}
