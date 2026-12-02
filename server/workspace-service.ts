import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FilePreviewResponse, GitStatusSummary, WorkspaceInfo } from '../shared/protocol.js';
import { loadTrustedWorkspaces, normalizeWorkspacePath, toNativePath, type ServerConfig } from './config.js';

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
    if (!match) {
      throw new WorkspaceError(
        `Workspace is not in trustedWorkspaces allowlist: ${toNativePath(rawPath)}`,
        403
      );
    }
    if (!match.exists) {
      throw new WorkspaceError(`Workspace directory does not exist on disk: ${match.path}`, 404);
    }
    return match;
  }

  isTrusted(rawPath: string): boolean {
    if (!rawPath) return false;
    const targetNorm = normalizeWorkspacePath(rawPath);
    return this.listTrusted().some((w) => w.normalizedPath === targetNorm);
  }

  async getGitStatus(rawWorkspacePath: string): Promise<GitStatusSummary> {
    const ws = this.assertTrusted(rawWorkspacePath);
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', '-C', ws.path, 'status', '--porcelain=v1', '-b'],
        { timeout: 8_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      return parseGitStatusPorcelain(stdout);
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
    const extraArgs: string[] = [];
    if (filePath && filePath.trim()) {
      const cleaned = filePath.trim();
      const absTarget = path.resolve(ws.path, cleaned);
      const rel = path.relative(ws.path, absTarget);
      if (isRelativePathOutsideRoot(rel)) {
        throw new WorkspaceError('File path escapes workspace boundary', 403);
      }
      if (isSensitiveFilePath(absTarget)) {
        throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(absTarget)}`, 403);
      }
      try {
        const realTarget = await fs.realpath(absTarget);
        if (isSensitiveFilePath(realTarget)) {
          throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(realTarget)}`, 403);
        }
      } catch (err) {
        if (err instanceof WorkspaceError) throw err;
        // File may have been deleted from working tree (valid for `git diff`); lexical check already ran
      }
      extraArgs.push('--', rel);
    }

    const runDiff = async (staged: boolean): Promise<string> => {
      const args = ['-c', 'core.quotepath=false', '-C', ws.path, 'diff', '--no-color'];
      if (staged) args.push('--cached');
      args.push(...extraArgs);
      try {
        const { stdout } = await execFileAsync('git', args, {
          timeout: 10_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        const maxLen = 180_000;
        if (stdout.length > maxLen) {
          return `${stdout.slice(0, maxLen)}\n\n... [diff truncated at ${maxLen} chars]`;
        }
        return stdout;
      } catch {
        return '';
      }
    };

    const [diff, stagedDiff] = await Promise.all([runDiff(false), runDiff(true)]);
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

  async readFilePreview(rawFilePath: string, rawCwd?: string): Promise<FilePreviewResponse> {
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

    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }

    const allowed = await this.resolveAllowedFileScope(realTarget);
    if (!allowed) {
      throw new WorkspaceError(
        '该文件不在 trustedWorkspaces 白名单、会话产物目录或允许的只读日志目录（仅 .log/.txt）内，已拒绝远程读取',
        403
      );
    }

    const maxBytes = 512 * 1024;
    const handle = await fs.open(realTarget, 'r');
    let buf: Buffer;
    try {
      const readLen = Math.min(stat.size, maxBytes);
      buf = Buffer.alloc(readLen);
      if (readLen > 0) {
        await handle.read(buf, 0, readLen, 0);
      }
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
      truncated: stat.size > maxBytes,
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

    return null;
  }
}

const SENSITIVE_EXACT_NAMES = new Set([
  'local.properties',
  '.agy-webui.token',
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
