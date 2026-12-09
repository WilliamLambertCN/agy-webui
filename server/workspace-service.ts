import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  FilePreviewResponse,
  GitStatusSummary,
  WorkspaceBrowseEntry,
  WorkspaceBrowseResponse,
  WorkspaceInfo,
  WorkspaceTreeEntry,
  WorkspaceTreeResponse,
} from '../shared/protocol.js';
import {
  loadTrustedWorkspaces,
  normalizeWorkspacePath,
  readAgySettingsFile,
  toNativePath,
  type ServerConfig,
} from './config.js';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  '.vscode',
  'coverage',
]);

function isRelativePathOutsideRoot(rel: string): boolean {
  if (!rel) return false;
  const norm = rel.replace(/\\/g, '/');
  return norm === '..' || norm.startsWith('../') || path.isAbsolute(rel);
}

export class WorkspaceError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class WorkspaceService {
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
  }

  allowsAnyWorkspace(): boolean {
    return Boolean(this.config.allowAnyWorkspace);
  }

  listTrusted(): WorkspaceInfo[] {
    return loadTrustedWorkspaces(this.config);
  }

  assertTrusted(rawPath: string): WorkspaceInfo {
    if (!rawPath || typeof rawPath !== 'string') {
      throw new WorkspaceError('Workspace path is required', 400);
    }
    const targetNorm = normalizeWorkspacePath(rawPath);
    const trusted = this.listTrusted();
    const match = trusted.find((w) => w.normalizedPath === targetNorm);
    if (match) {
      if (!match.exists) {
        throw new WorkspaceError(`Workspace directory does not exist on disk: ${match.path}`, 404);
      }
      return match;
    }
    if (!this.config.allowAnyWorkspace) {
      throw new WorkspaceError(
        `Workspace is not in trustedWorkspaces allowlist: ${toNativePath(rawPath)}`,
        403
      );
    }
    const nativePath = toNativePath(rawPath);
    let stat: fsSync.Stats;
    try {
      stat = fsSync.statSync(nativePath);
    } catch {
      throw new WorkspaceError(`Workspace directory does not exist on disk: ${nativePath}`, 404);
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`Workspace path is not a directory: ${nativePath}`, 400);
    }
    return {
      id: crypto.createHash('sha1').update(targetNorm).digest('hex').slice(0, 12),
      name: path.basename(nativePath) || nativePath,
      path: nativePath,
      normalizedPath: targetNorm,
      exists: true,
      source: 'any',
    };
  }

  isTrusted(rawPath: string): boolean {
    if (!rawPath) return false;
    if (this.config.allowAnyWorkspace) {
      const nativePath = toNativePath(rawPath);
      try {
        return fsSync.statSync(nativePath).isDirectory();
      } catch {
        return false;
      }
    }
    const targetNorm = normalizeWorkspacePath(rawPath);
    return this.listTrusted().some((w) => w.normalizedPath === targetNorm);
  }

  async browseDirectory(rawPath?: string): Promise<WorkspaceBrowseResponse> {
    const trimmed = rawPath?.trim() || '';
    if (!trimmed) {
      if (process.platform === 'win32') {
        const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
        const checks = await Promise.all(
          letters.map(async (letter): Promise<WorkspaceBrowseEntry | null> => {
            const drivePath = `${letter}:\\`;
            try {
              const st = await fs.stat(drivePath);
              if (st.isDirectory()) return { name: `${letter}:`, path: drivePath };
            } catch {
              // Drive not available
            }
            return null;
          })
        );
        return {
          currentPath: '',
          parentPath: null,
          entries: checks.filter((e): e is WorkspaceBrowseEntry => e !== null),
        };
      }
      return this.browseDirectory('/');
    }

    const nativePath = toNativePath(trimmed);
    let st: fsSync.Stats;
    try {
      st = await fs.stat(nativePath);
    } catch {
      throw new WorkspaceError(`目录不存在：${nativePath}`, 404);
    }
    if (!st.isDirectory()) {
      throw new WorkspaceError(`目标路径不是文件夹：${nativePath}`, 400);
    }

    const dirents = await fs.readdir(nativePath, { withFileTypes: true });
    const skipSystem = new Set(['$recycle.bin', 'system volume information']);
    const entries: WorkspaceBrowseEntry[] = [];
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (process.platform === 'win32' && skipSystem.has(d.name.toLowerCase())) continue;
      entries.push({
        name: d.name,
        path: path.join(nativePath, d.name),
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    const parent = path.dirname(nativePath);
    const parentPath =
      parent === nativePath
        ? process.platform === 'win32'
          ? ''
          : null
        : parent;

    return {
      currentPath: nativePath,
      parentPath,
      entries,
    };
  }

  async addTrustedWorkspace(rawPath: string): Promise<{ workspace: WorkspaceInfo; workspaces: WorkspaceInfo[] }> {
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new WorkspaceError('请输入有效的工作空间路径', 400);
    }
    const nativePath = toNativePath(rawPath);
    let st: fsSync.Stats;
    try {
      st = await fs.stat(nativePath);
    } catch {
      throw new WorkspaceError(`文件夹不存在：${nativePath}`, 404);
    }
    if (!st.isDirectory()) {
      throw new WorkspaceError(`目标路径不是文件夹：${nativePath}`, 400);
    }

    const targetNorm = normalizeWorkspacePath(nativePath);
    const settingsPath = this.config.agySettingsPath;
    const settings = readAgySettingsFile(settingsPath);
    const existing = Array.isArray(settings.trustedWorkspaces)
      ? settings.trustedWorkspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];

    const alreadyPresent = existing.some((p) => normalizeWorkspacePath(p) === targetNorm);
    if (!alreadyPresent) {
      settings.trustedWorkspaces = [...existing, nativePath];
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    }

    const workspaces = this.listTrusted();
    const workspace =
      workspaces.find((w) => w.normalizedPath === targetNorm) || {
        id: crypto.createHash('sha1').update(targetNorm).digest('hex').slice(0, 12),
        name: path.basename(nativePath) || nativePath,
        path: nativePath,
        normalizedPath: targetNorm,
        exists: true,
        source: 'settings',
      };
    return { workspace, workspaces };
  }

  async removeTrustedWorkspace(rawPath: string): Promise<WorkspaceInfo[]> {
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new WorkspaceError('Workspace path is required', 400);
    }
    const targetNorm = normalizeWorkspacePath(rawPath);
    const settingsPath = this.config.agySettingsPath;
    const settings = readAgySettingsFile(settingsPath);
    const existing = Array.isArray(settings.trustedWorkspaces)
      ? settings.trustedWorkspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const filtered = existing.filter((p) => normalizeWorkspacePath(p) !== targetNorm);
    if (filtered.length !== existing.length) {
      settings.trustedWorkspaces = filtered;
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    }
    return this.listTrusted();
  }

  private async getGitRepoPrefix(wsPath: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', '-C', wsPath, 'rev-parse', '--show-prefix'],
        { timeout: 5_000, maxBuffer: 256 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      return stdout.trim().replace(/\\/g, '/');
    } catch {
      return '';
    }
  }

  private async isSafeWorkspaceGitPath(
    wsPath: string,
    realWsPath: string,
    relPath: string
  ): Promise<boolean> {
    const cleaned = relPath.trim();
    if (!cleaned || isRelativePathOutsideRoot(cleaned)) return false;
    const absTarget = path.resolve(wsPath, cleaned);
    const relFromWs = path.relative(wsPath, absTarget);
    if (!relFromWs || isRelativePathOutsideRoot(relFromWs)) return false;
    if (isSensitiveFilePath(absTarget)) return false;
    try {
      const realTarget = await fs.realpath(absTarget);
      if (isSensitiveFilePath(realTarget)) return false;
      const relReal = path.relative(realWsPath, realTarget);
      if (!relReal || isRelativePathOutsideRoot(relReal)) return false;
    } catch {
      // File may be deleted in working tree (valid for git status/diff); lexical check already passed
    }
    return true;
  }

  async getGitStatus(rawWorkspacePath: string): Promise<GitStatusSummary> {
    const ws = this.assertTrusted(rawWorkspacePath);
    try {
      const [prefix, statusRes, realWsPath] = await Promise.all([
        this.getGitRepoPrefix(ws.path),
        execFileAsync(
          'git',
          [
            '-c',
            'core.quotepath=false',
            '-c',
            'status.relativePaths=false',
            '-c',
            'diff.renames=copies',
            '-C',
            ws.path,
            'status',
            '--porcelain=v1',
            '-z',
            '-b',
            '--',
            '.',
          ],
          { timeout: 8_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
        ),
        fs.realpath(ws.path).catch(() => ws.path),
      ]);
      const parsed = parseGitStatusPorcelainZ(statusRes.stdout, prefix);
      const safeFiles: Array<{ status: string; path: string }> = [];
      for (const entry of parsed.entries) {
        if (entry.paths.length === 0) continue;
        let allSafe = true;
        for (const p of entry.paths) {
          if (!(await this.isSafeWorkspaceGitPath(ws.path, realWsPath, p))) {
            allSafe = false;
            break;
          }
        }
        if (allSafe) {
          safeFiles.push({ status: entry.status, path: entry.displayPath });
        }
      }
      return {
        isRepo: true,
        branch: parsed.branch,
        dirty: safeFiles.length > 0,
        ahead: parsed.ahead,
        behind: parsed.behind,
        changedCount: safeFiles.length,
        files: safeFiles.slice(0, 200),
      };
    } catch {
      return {
        isRepo: false,
        branch: '',
        dirty: false,
        ahead: 0,
        behind: 0,
        changedCount: 0,
        files: [],
      };
    }
  }

  async getGitDiff(rawWorkspacePath: string, filePath?: string): Promise<{ diff: string; stagedDiff: string }> {
    const ws = this.assertTrusted(rawWorkspacePath);
    const realWsPath = await fs.realpath(ws.path).catch(() => ws.path);
    const maxLen = 180_000;

    let singleTarget: { relPosix: string; targetIsDirectory: boolean } | null = null;
    if (filePath && filePath.trim()) {
      const cleaned = filePath.trim();
      const absTarget = path.resolve(ws.path, cleaned);
      const rel = path.relative(ws.path, absTarget);
      if (isRelativePathOutsideRoot(rel)) {
        throw new WorkspaceError('File path escapes workspace boundary', 403);
      }
      const relPosix = rel.replace(/\\/g, '/');

      let targetIsDirectory = relPosix === '' || relPosix === '.';
      if (!targetIsDirectory) {
        if (isSensitiveFilePath(absTarget)) {
          throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(absTarget)}`, 403);
        }
        try {
          const realTarget = await fs.realpath(absTarget);
          if (isSensitiveFilePath(realTarget)) {
            throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(realTarget)}`, 403);
          }
          const relReal = path.relative(realWsPath, realTarget);
          if (isRelativePathOutsideRoot(relReal)) {
            throw new WorkspaceError('File path escapes workspace boundary', 403);
          }
          const st = await fs.stat(realTarget);
          if (st.isDirectory()) {
            targetIsDirectory = true;
          }
        } catch (err) {
          if (err instanceof WorkspaceError) throw err;
          // Deleted working-tree file or deleted directory; check enumerated entries below
        }
      }
      singleTarget = { relPosix, targetIsDirectory };
    }

    // Confirm workspace is inside a Git repository before running repo-wide diff enumeration
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', ws.path, 'rev-parse', '--is-inside-work-tree'],
        { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      if (stdout.trim() !== 'true') {
        return { diff: '', stagedDiff: '' };
      }
    } catch {
      return { diff: '', stagedDiff: '' };
    }

    const repoPrefix = await this.getGitRepoPrefix(ws.path);

    const runLiteralDiffForPaths = async (staged: boolean, safeRelPaths: string[]): Promise<string> => {
      if (safeRelPaths.length === 0) return '';
      const chunks: string[] = [];
      let totalLen = 0;
      const batchSize = 150;
      for (let i = 0; i < safeRelPaths.length; i += batchSize) {
        const batch = safeRelPaths.slice(i, i + batchSize);
        const args = [
          '-c',
          'core.quotepath=false',
          '-c',
          'diff.relative=false',
          '-c',
          'diff.renames=copies',
          '-C',
          ws.path,
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--relative',
        ];
        if (staged) args.push('--cached');
        args.push('--', ...batch.map((p) => `:(literal)${p.replace(/\\/g, '/')}`));
        const { stdout } = await execFileAsync('git', args, {
          timeout: 10_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        if (!stdout) continue;
        if (totalLen + stdout.length > maxLen) {
          const remain = Math.max(0, maxLen - totalLen);
          chunks.push(`${stdout.slice(0, remain)}\n\n... [diff truncated at ${maxLen} chars]`);
          return chunks.join('');
        }
        chunks.push(stdout);
        totalLen += stdout.length;
      }
      return chunks.join('');
    };

    interface EvaluatedDiffEntry {
      safe: boolean;
      wsPaths: string[];
      unsafeReason?: 'sensitive' | 'outside';
      unsafeReasonPath?: string;
    }

    // Enumerate repo-wide changes with explicit config overrides (`diff.relative=false`,
    // `diff.renames=copies`, `--no-ext-diff`, `--no-textconv`, `-M -C`) so repo-local `.git/config`
    // cannot skew repo-root path coordinates, run textconv drivers, or disable rename/copy source
    // detection (R08-01, R11-04, R12-06). Fail closed on timeout, maxBuffer overflow, or git error.
    const enumerateWorkspaceEntries = async (staged: boolean): Promise<EvaluatedDiffEntry[]> => {
      const args = [
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.relative=false',
        '-c',
        'diff.renames=copies',
        '-c',
        'diff.renameLimit=5000',
        '-C',
        ws.path,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '-M',
        '-C',
        '--name-status',
        '-z',
      ];
      if (staged) args.push('--cached');
      let stdout: string;
      try {
        const res = await execFileAsync('git', args, {
          timeout: 8_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        stdout = res.stdout;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new WorkspaceError(`读取 Git 变更列表失败（已拒绝输出未校验差异）：${reason}`, 500);
      }

      const rawEntries = parseGitDiffNameStatusZ(stdout);
      const evaluated: EvaluatedDiffEntry[] = [];
      for (const entry of rawEntries) {
        if (entry.paths.length === 0) continue;
        const mapped = entry.paths.map((repoRel) => ({
          repoRel,
          wsRel: stripGitRepoPrefix(repoRel, repoPrefix),
        }));
        const wsPaths = mapped
          .map((m) => m.wsRel)
          .filter((p): p is string => Boolean(p));
        // Ignore changes completely outside this trusted subdirectory
        if (wsPaths.length === 0) continue;

        let safe = true;
        let unsafeReason: 'sensitive' | 'outside' | undefined;
        let unsafeReasonPath: string | undefined;
        for (const m of mapped) {
          if (!m.wsRel) {
            // One side of a rename/copy came from outside the trusted workspace subdirectory
            safe = false;
            unsafeReason = isSensitiveFilePath(m.repoRel) ? 'sensitive' : 'outside';
            unsafeReasonPath = m.repoRel;
            break;
          }
          if (!(await this.isSafeWorkspaceGitPath(ws.path, realWsPath, m.wsRel))) {
            safe = false;
            unsafeReason = 'sensitive';
            unsafeReasonPath = m.wsRel;
            break;
          }
        }
        evaluated.push({ safe, wsPaths, unsafeReason, unsafeReasonPath });
      }
      return evaluated;
    };

    const [unstagedEntries, stagedEntries] = await Promise.all([
      enumerateWorkspaceEntries(false),
      enumerateWorkspaceEntries(true),
    ]);

    if (singleTarget) {
      const { relPosix, targetIsDirectory } = singleTarget;

      const dirPrefix = targetIsDirectory && relPosix && relPosix !== '.' ? `${relPosix}/` : '';
      const hasDescendantEntries =
        !targetIsDirectory &&
        [...unstagedEntries, ...stagedEntries].some((e) =>
          e.wsPaths.some((p) => p.startsWith(`${relPosix}/`))
        );

      // Directory targets (existing or deleted) reuse the per-file safe enumeration instead of
      // passing a directory pathspec directly to `git diff` (prevents matching sensitive children).
      if (targetIsDirectory || hasDescendantEntries) {
        const prefix = dirPrefix || (relPosix && relPosix !== '.' ? `${relPosix}/` : '');
        const collectScopedSafe = (entries: EvaluatedDiffEntry[]): string[] => {
          const safeSet = new Set<string>();
          for (const entry of entries) {
            if (!entry.safe) continue;
            if (prefix && !entry.wsPaths.some((p) => p.startsWith(prefix))) continue;
            for (const p of entry.wsPaths) {
              if (!prefix || p.startsWith(prefix)) safeSet.add(p);
            }
          }
          return Array.from(safeSet);
        };
        const [diff, stagedDiff] = await Promise.all([
          runLiteralDiffForPaths(false, collectScopedSafe(unstagedEntries)),
          runLiteralDiffForPaths(true, collectScopedSafe(stagedEntries)),
        ]);
        return { diff, stagedDiff };
      }

      // Single-file target: bind strictly to exact enumerated entries on each side
      const collectExactFilePaths = (entries: EvaluatedDiffEntry[]): string[] => {
        const matched = entries.filter((e) => e.wsPaths.includes(relPosix));
        for (const entry of matched) {
          if (!entry.safe) {
            const label = entry.unsafeReasonPath ? path.basename(entry.unsafeReasonPath) : path.basename(relPosix);
            const reasonMsg =
              entry.unsafeReason === 'outside'
                ? `出于安全保护，禁止查看越界来源文件差异：${label}`
                : `出于安全保护，禁止查看敏感文件差异：${label}`;
            throw new WorkspaceError(reasonMsg, 403);
          }
        }
        return matched.length > 0 ? [relPosix] : [];
      };

      const unstagedSingle = collectExactFilePaths(unstagedEntries);
      const stagedSingle = collectExactFilePaths(stagedEntries);
      const [diff, stagedDiff] = await Promise.all([
        runLiteralDiffForPaths(false, unstagedSingle),
        runLiteralDiffForPaths(true, stagedSingle),
      ]);
      return { diff, stagedDiff };
    }

    const collectAllSafe = (entries: EvaluatedDiffEntry[]): string[] => {
      const safeSet = new Set<string>();
      for (const entry of entries) {
        if (!entry.safe) continue;
        for (const p of entry.wsPaths) safeSet.add(p);
      }
      return Array.from(safeSet);
    };

    const [diff, stagedDiff] = await Promise.all([
      runLiteralDiffForPaths(false, collectAllSafe(unstagedEntries)),
      runLiteralDiffForPaths(true, collectAllSafe(stagedEntries)),
    ]);
    return { diff, stagedDiff };
  }

  async searchFiles(rawWorkspacePath: string, query: string, limit = 30): Promise<string[]> {
    const ws = this.assertTrusted(rawWorkspacePath);
    const q = query.trim().toLowerCase();
    let results: string[] = [];

    // Fast path for Git repos: respects .gitignore and avoids starving sibling subtrees
    const gitFiles = await this.listGitFiles(ws.path);
    if (gitFiles) {
      results = q ? gitFiles.filter((p) => p.toLowerCase().includes(q)) : gitFiles;
    } else {
      // Fallback: Breadth-First Search so shallow files across all sibling directories are indexed evenly
      let scanned = 0;
      const maxScan = 5000;
      const maxDepth = 7;
      const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
        { dir: ws.path, relPrefix: '', depth: 0 },
      ];

      while (queue.length > 0 && scanned < maxScan && results.length < limit * 6) {
        const current = queue.shift()!;
        if (current.depth > maxDepth) continue;
        let entries;
        try {
          entries = await fs.readdir(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (scanned >= maxScan) break;
          scanned += 1;
          const name = entry.name;
          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(name)) continue;
            if (current.depth + 1 <= maxDepth) {
              const nextRel = current.relPrefix ? `${current.relPrefix}/${name}` : name;
              queue.push({ dir: path.join(current.dir, name), relPrefix: nextRel, depth: current.depth + 1 });
            }
          } else if (entry.isFile()) {
            const relPath = current.relPrefix ? `${current.relPrefix}/${name}` : name;
            if (!q || relPath.toLowerCase().includes(q)) {
              results.push(relPath);
            }
          }
        }
      }
    }

    // Prefer basename/prefix matches over deep substring matches
    if (q) {
      results.sort((a, b) => {
        const aBase = path.basename(a).toLowerCase();
        const bBase = path.basename(b).toLowerCase();
        const aScore = aBase.startsWith(q) ? 0 : aBase.includes(q) ? 1 : 2;
        const bScore = bBase.startsWith(q) ? 0 : bBase.includes(q) ? 1 : 2;
        if (aScore !== bScore) return aScore - bScore;
        return a.length - b.length;
      });
    }

    return results.slice(0, limit);
  }

  async listDirectoryTree(rawWorkspacePath: string, rawRelPath = ''): Promise<WorkspaceTreeResponse> {
    const ws = this.assertTrusted(rawWorkspacePath);
    const cleanedRel = rawRelPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (cleanedRel && (isRelativePathOutsideRoot(cleanedRel) || path.isAbsolute(cleanedRel))) {
      throw new WorkspaceError('Invalid directory path', 400);
    }

    const realWs = await fs.realpath(ws.path);
    const targetDir = cleanedRel ? path.resolve(ws.path, cleanedRel) : ws.path;
    const relFromWs = path.relative(ws.path, targetDir);
    if (relFromWs && isRelativePathOutsideRoot(relFromWs)) {
      throw new WorkspaceError('Directory escapes workspace root', 403);
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(targetDir);
    } catch {
      throw new WorkspaceError(`目录不存在：${cleanedRel || ws.path}`, 404);
    }
    const realRel = path.relative(realWs, realTarget);
    if (realRel && isRelativePathOutsideRoot(realRel)) {
      throw new WorkspaceError('Directory symlink escapes workspace root', 403);
    }

    const st = await fs.stat(realTarget);
    if (!st.isDirectory()) {
      throw new WorkspaceError('目标路径不是目录', 400);
    }

    const dirents = await fs.readdir(realTarget, { withFileTypes: true });
    const entries: WorkspaceTreeEntry[] = [];
    for (const d of dirents) {
      const name = d.name;
      if (d.isDirectory()) {
        if (name === '.git' || name === 'node_modules') continue;
      }
      const entryRel = cleanedRel ? `${cleanedRel}/${name}` : name;
      const fullEntryPath = path.join(realTarget, name);
      if (isSensitiveFilePath(fullEntryPath)) continue;

      let isDirectory = d.isDirectory();
      let size: number | undefined;
      if (d.isSymbolicLink()) {
        try {
          const linkReal = await fs.realpath(fullEntryPath);
          const linkRel = path.relative(realWs, linkReal);
          if (linkRel && isRelativePathOutsideRoot(linkRel)) continue;
          const lst = await fs.stat(linkReal);
          isDirectory = lst.isDirectory();
          if (!isDirectory) size = lst.size;
        } catch {
          continue;
        }
      } else if (!isDirectory && d.isFile()) {
        try {
          const fst = await fs.stat(fullEntryPath);
          size = fst.size;
        } catch {
          // ignore stat errors
        }
      } else if (!isDirectory) {
        continue;
      }

      entries.push({
        name,
        relPath: entryRel,
        isDirectory,
        ...(size !== undefined ? { size } : {}),
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    return {
      cwd: ws.path,
      relPath: cleanedRel,
      entries: entries.slice(0, 500),
    };
  }

  private async listGitFiles(wsPath: string): Promise<string[] | null> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', '-C', wsPath, 'ls-files', '--cached', '--others', '--exclude-standard'],
        { timeout: 4_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
  }

  private async validateReadableTarget(
    rawFilePath: string,
    rawCwd?: string
  ): Promise<{ realTarget: string; allowed: { displayPath: string; workspaceName: string } }> {
    if (!rawFilePath || typeof rawFilePath !== 'string') {
      throw new WorkspaceError('File path is required', 400);
    }

    const trimmedRaw = rawFilePath.trim();
    if (!trimmedRaw) {
      throw new WorkspaceError('Invalid file path', 400);
    }

    // Resolve relative paths (e.g. tool call locations) against the active trusted workspace when provided
    const looksAbsolute =
      path.isAbsolute(trimmedRaw) ||
      (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(trimmedRaw));
    let nativeTarget: string;
    if (!looksAbsolute && rawCwd && rawCwd.trim()) {
      const ws = this.assertTrusted(rawCwd);
      nativeTarget = path.resolve(ws.path, trimmedRaw);
    } else {
      nativeTarget = toNativePath(trimmedRaw);
    }

    if (!nativeTarget) {
      throw new WorkspaceError('Invalid file path', 400);
    }

    // Check sensitive filename / path BEFORE realpath
    if (isSensitiveFilePath(nativeTarget)) {
      throw new WorkspaceError(`出于安全保护，禁止远程预览敏感文件：${path.basename(nativeTarget)}`, 403);
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(nativeTarget);
    } catch {
      throw new WorkspaceError(`文件不存在或无法访问：${nativeTarget}`, 404);
    }

    // Re-check AFTER realpath so symlinks (e.g. safe.txt -> .env) cannot bypass the sensitive-file block
    if (isSensitiveFilePath(realTarget)) {
      throw new WorkspaceError(`出于安全保护，禁止远程预览敏感文件：${path.basename(realTarget)}`, 403);
    }

    const preStat = await fs.stat(realTarget);
    if (!preStat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }

    const allowed = await this.resolveAllowedFileScope(realTarget);
    if (!allowed) {
      throw new WorkspaceError(
        '该文件不在 trustedWorkspaces 白名单、会话产物目录或允许的只读日志目录（仅 .log/.txt）内，已拒绝远程读取',
        403
      );
    }

    return { realTarget, allowed };
  }

  async resolveMediaFile(
    rawFilePath: string,
    rawCwd?: string
  ): Promise<{
    filePath: string;
    fileName: string;
    size: number;
    mimeType: string;
    kind: 'image' | 'video';
    displayPath: string;
    workspaceName: string;
  }> {
    const { realTarget, allowed } = await this.validateReadableTarget(rawFilePath, rawCwd);
    const ext = path.extname(realTarget).toLowerCase();
    const media = SAFE_WORKSPACE_MEDIA_MIMES[ext];
    if (!media) {
      throw new WorkspaceError('该文件格式暂不支持内联媒体预览', 415);
    }
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }
    return {
      filePath: realTarget,
      fileName: path.basename(realTarget),
      size: stat.size,
      mimeType: media.mimeType,
      kind: media.kind,
      displayPath: allowed.displayPath,
      workspaceName: allowed.workspaceName,
    };
  }

  async readFilePreview(rawFilePath: string, rawCwd?: string): Promise<FilePreviewResponse> {
    const { realTarget, allowed } = await this.validateReadableTarget(rawFilePath, rawCwd);

    const maxBytes = 512 * 1024;
    const handle = await fs.open(realTarget, 'r');
    let buf: Buffer;
    let truncated: boolean;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new WorkspaceError('目标路径不是普通文件', 400);
      }
      const probeCap = Math.min(Math.max(stat.size, 0), maxBytes + 1);
      const rawBuf = Buffer.alloc(probeCap);
      let totalRead = 0;
      while (totalRead < probeCap) {
        const { bytesRead } = await handle.read(rawBuf, totalRead, probeCap - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      truncated = totalRead > maxBytes;
      buf = rawBuf.subarray(0, Math.min(totalRead, maxBytes));
    } finally {
      await handle.close();
    }

    // Reject binary files containing NUL bytes
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      throw new WorkspaceError('二进制文件暂不支持文本预览', 415);
    }

    const content = buf.toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const ext = path.extname(realTarget).toLowerCase();

    return {
      path: realTarget,
      displayPath: allowed.displayPath,
      workspaceName: allowed.workspaceName,
      content,
      totalLines,
      truncated,
      isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
    };
  }

  private async resolveAllowedFileScope(
    realTarget: string
  ): Promise<{ displayPath: string; workspaceName: string } | null> {
    const trusted = this.listTrusted().filter((w) => w.exists);
    for (const ws of trusted) {
      let realWs: string;
      try {
        realWs = await fs.realpath(ws.path);
      } catch {
        continue;
      }
      const rel = path.relative(realWs, realTarget);
      if (rel && !isRelativePathOutsideRoot(rel)) {
        return {
          displayPath: rel.replace(/\\/g, '/'),
          workspaceName: ws.name,
        };
      }
    }

    // Also allow read-only artifacts & scratch files under ~/.gemini/antigravity(-cli)/brain/<uuid>/
    const brainRoots = [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    for (const brainRoot of brainRoots) {
      try {
        const realBrain = await fs.realpath(brainRoot);
        const rel = path.relative(realBrain, realTarget).replace(/\\/g, '/');
        if (rel && !isRelativePathOutsideRoot(rel)) {
          const parts = rel.split('/');
          const isUuidDir = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parts[0] || '');
          const isInternal = parts.includes('.system_generated');
          if (isUuidDir && !isInternal) {
            return {
              displayPath: parts.slice(1).join('/'),
              workspaceName: 'Artifact',
            };
          }
        }
      } catch {
        // brain dir may not exist
      }
    }

    // Allow read-only diagnostic logs under ~/.gemini/antigravity-cli/log/*.log and configured EXTRA_LOG_DIRS
    // (does NOT expose these directories as workspaces, and only permits .log / .txt preview).
    const logRoots: Array<{ root: string; workspaceName: string }> = [
      {
        root: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log'),
        workspaceName: 'CLI Log',
      },
      ...(this.config.extraLogDirs ?? [])
        .map((raw) => toNativePath(raw))
        .filter(Boolean)
        .map((dir) => ({
          root: dir,
          workspaceName: `Log (${path.basename(dir) || dir})`,
        })),
    ];

    const ext = path.extname(realTarget).toLowerCase();
    if (ext === '.log' || ext === '.txt') {
      for (const entry of logRoots) {
        try {
          const realLogRoot = await fs.realpath(entry.root);
          const rel = path.relative(realLogRoot, realTarget).replace(/\\/g, '/');
          if (rel && !isRelativePathOutsideRoot(rel)) {
            return {
              displayPath: rel,
              workspaceName: entry.workspaceName,
            };
          }
        } catch {
          // log dir may not exist
        }
      }
    }

    if (this.config.allowAnyWorkspace) {
      return {
        displayPath: realTarget.replace(/\\/g, '/'),
        workspaceName: path.basename(path.dirname(realTarget)) || 'Local File',
      };
    }

    return null;
  }
}

const SAFE_WORKSPACE_MEDIA_MIMES: Record<string, { mimeType: string; kind: 'image' | 'video' }> = {
  '.png': { mimeType: 'image/png', kind: 'image' },
  '.jpg': { mimeType: 'image/jpeg', kind: 'image' },
  '.jpeg': { mimeType: 'image/jpeg', kind: 'image' },
  '.webp': { mimeType: 'image/webp', kind: 'image' },
  '.gif': { mimeType: 'image/gif', kind: 'image' },
  '.avif': { mimeType: 'image/avif', kind: 'image' },
  '.mp4': { mimeType: 'video/mp4', kind: 'video' },
  '.m4v': { mimeType: 'video/mp4', kind: 'video' },
  '.webm': { mimeType: 'video/webm', kind: 'video' },
  '.mov': { mimeType: 'video/quicktime', kind: 'video' },
  '.ogv': { mimeType: 'video/ogg', kind: 'video' },
};

const SENSITIVE_EXACT_NAMES = new Set([
  'local.properties',
  '.agy-webui.token',
  '.agy-webui.epoch',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'htpasswd',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  'credentials',
  'credentials.json',
]);

const SENSITIVE_PATH_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube']);

export function isSensitiveFileName(baseLower: string): boolean {
  if (baseLower === '.env.example' || baseLower === '.env.sample' || baseLower === '.env.template') {
    return false;
  }
  if (baseLower === '.env' || baseLower.startsWith('.env.') || baseLower.endsWith('.env')) return true;
  if (SENSITIVE_EXACT_NAMES.has(baseLower)) return true;
  if (/(^|[-_.])(credentials|secrets?)\.json$/.test(baseLower)) return true;
  if (/^service[-_]?account.*\.json$/.test(baseLower)) return true;
  return /\.(pem|key|jks|keystore|p12|pfx|ppk|kdbx)$/.test(baseLower);
}

export function isSensitiveFilePath(fullPath: string): boolean {
  const normalized = fullPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts.slice(0, -1)) {
    if (SENSITIVE_PATH_SEGMENTS.has(part.toLowerCase())) return true;
  }
  const baseLower = (parts[parts.length - 1] || '').toLowerCase();
  return isSensitiveFileName(baseLower);
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function parseGitStatusPorcelain(stdout: string): GitStatusSummary {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const files: Array<{ status: string; path: string }> = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split('...')[0].replace(/^No commits yet on /, '').trim();
      branch = branchPart.split(' ')[0] || 'HEAD';
      continue;
    }
    if (line.length >= 4) {
      const rawStatus = line.slice(0, 2);
      const status = rawStatus.trim() || '?';
      let filePath = line.slice(3).trim();
      // Handle rename/copy format: "R  old/path -> new/path"
      if ((rawStatus.includes('R') || rawStatus.includes('C')) && filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop() || filePath;
      }
      files.push({ status, path: unquoteGitPath(filePath) });
    }
  }

  return {
    isRepo: true,
    branch,
    dirty: files.length > 0,
    ahead,
    behind,
    changedCount: files.length,
    files: files.slice(0, 200),
  };
}

function stripGitRepoPrefix(rawPath: string, repoPrefix: string): string | null {
  const norm = rawPath.replace(/\\/g, '/');
  if (!norm) return null;
  if (!repoPrefix) return norm;
  const cleanPrefix = repoPrefix.endsWith('/') ? repoPrefix : `${repoPrefix}/`;
  if (!norm.startsWith(cleanPrefix)) return null;
  const stripped = norm.slice(cleanPrefix.length);
  return stripped || null;
}

export function parseGitStatusPorcelainZ(
  stdout: string,
  repoPrefix = ''
): {
  branch: string;
  ahead: number;
  behind: number;
  entries: Array<{ status: string; displayPath: string; paths: string[] }>;
} {
  const tokens = stdout.split('\0');
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const entries: Array<{ status: string; displayPath: string; paths: string[] }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('## ')) {
      const header = token.slice(3).trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split('...')[0].replace(/^No commits yet on /, '').trim();
      branch = branchPart.split(' ')[0] || 'HEAD';
      continue;
    }
    if (token.length < 4) continue;
    const rawStatus = token.slice(0, 2);
    const status = rawStatus.trim() || '?';
    const rawPrimary = token.slice(3);
    const isRenameOrCopy = rawStatus[0] === 'R' || rawStatus[0] === 'C' || rawStatus[1] === 'R' || rawStatus[1] === 'C';
    const rawSecondary = isRenameOrCopy && i + 1 < tokens.length ? tokens[++i] : '';

    const primaryRel = stripGitRepoPrefix(rawPrimary, repoPrefix);
    if (!primaryRel) continue;

    if (isRenameOrCopy && rawSecondary) {
      const secondaryRel = stripGitRepoPrefix(rawSecondary, repoPrefix);
      if (!secondaryRel) {
        // Rename source came from outside the trusted subdirectory; exclude to prevent cross-boundary leakage
        continue;
      }
      entries.push({ status, displayPath: primaryRel, paths: [secondaryRel, primaryRel] });
    } else {
      entries.push({ status, displayPath: primaryRel, paths: [primaryRel] });
    }
  }

  return { branch, ahead, behind, entries };
}

export function parseGitDiffNameStatusZ(stdout: string): Array<{ status: string; paths: string[] }> {
  const tokens = stdout.split('\0');
  const entries: Array<{ status: string; paths: string[] }> = [];
  for (let i = 0; i < tokens.length; ) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++] || '';
      const newPath = tokens[i++] || '';
      if (oldPath || newPath) {
        entries.push({ status: statusToken, paths: [oldPath, newPath].filter(Boolean) });
      }
    } else {
      const filePath = tokens[i++] || '';
      if (filePath) {
        entries.push({ status: statusToken, paths: [filePath] });
      }
    }
  }
  return entries;
}
