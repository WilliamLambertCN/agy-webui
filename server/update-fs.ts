import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BASE_BUILD_INFO_REL_PATH = path.join('dist', 'build-info.json');
export const GIT_HEX_HASH_RE = /^[0-9a-f]{7,64}$/i;

export interface BaseBuildInfoInspection {
  exists: boolean;
  valid: boolean;
  head: string | null;
  version: string | null;
  dirty: boolean;
  reason?: string;
}

export function moveDirSafe(src: string, dest: string): void {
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

export function sha256FileSync(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export function writeJsonFileAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function sameRealPath(a: string, b: string): boolean {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/**
 * Classifies a symlink inside `node_modules/` to ensure copying with `verbatimSymlinks: true`
 * can NEVER leave a symlink pointing outside the copied `node_modules` tree or back into the
 * running version's directory (R17-02).
 */
export function classifyNodeModulesSymlinkTarget(
  linkPath: string,
  rawTarget: string,
  rootRealPath: string,
  resolvedTargetRealPath: string | null,
  platform: NodeJS.Platform = process.platform
): { safe: boolean; reason?: string } {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return { safe: false, reason: 'empty symlink target' };
  }
  // Reject ANY absolute symlink target (POSIX `/...`, Windows drive `C:\...`, or UNC `\\...`)
  // because verbatim copy would still point back into the running directory or external filesystem.
  if (pathMod.isAbsolute(trimmed) || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]|^\\\\/.test(trimmed)) {
    return { safe: false, reason: `absolute symlink target (${trimmed})` };
  }

  const norm = (p: string) => {
    const resolved = pathMod.resolve(p);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const normRoot = norm(rootRealPath);
  const sep = platform === 'win32' ? '\\' : '/';
  const normPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;

  const lexicalTarget = norm(pathMod.resolve(pathMod.dirname(linkPath), trimmed));
  if (lexicalTarget !== normRoot && !lexicalTarget.startsWith(normPrefix)) {
    return { safe: false, reason: `relative symlink escapes node_modules (${trimmed})` };
  }

  if (!resolvedTargetRealPath) {
    return { safe: false, reason: `dangling or unresolved symlink (${trimmed})` };
  }
  const normRealTarget = norm(resolvedTargetRealPath);
  if (normRealTarget !== normRoot && !normRealTarget.startsWith(normPrefix)) {
    return { safe: false, reason: `resolved symlink escapes node_modules (${trimmed})` };
  }
  return { safe: true };
}

/**
 * Walks `nodeModulesDir` and verifies that every symlink inside it is a non-dangling relative
 * symlink resolving strictly within `nodeModulesDir`. Returns `{ safe: false, reason }` if any
 * absolute symlink, Windows junction, escaping relative symlink, or broken symlink is detected
 * so self-update falls back to an independent `npm ci` / `npm install` in staging (R17-02).
 */
export function inspectNodeModulesSymlinkIsolation(nodeModulesDir: string): {
  safe: boolean;
  reason?: string;
} {
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(nodeModulesDir);
  } catch (err) {
    return { safe: false, reason: `cannot stat node_modules: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return { safe: false, reason: 'node_modules root is a symlink/junction' };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(nodeModulesDir);
  } catch (err) {
    return { safe: false, reason: `cannot resolve node_modules realpath: ${err instanceof Error ? err.message : String(err)}` };
  }

  const stack: string[] = [realRoot];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    const visitKey = process.platform === 'win32' ? currentDir.toLowerCase() : currentDir;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      return {
        safe: false,
        reason: `unreadable directory ${path.relative(realRoot, currentDir) || '.'}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let isLink = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      if (!isLink && (isDir || (!entry.isFile() && !entry.isBlockDevice() && !entry.isCharacterDevice() && !entry.isFIFO() && !entry.isSocket()))) {
        try {
          const st = fs.lstatSync(fullPath);
          isLink = st.isSymbolicLink();
          isDir = !isLink && st.isDirectory();
        } catch (err) {
          return {
            safe: false,
            reason: `unreadable entry ${path.relative(realRoot, fullPath)}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      if (isLink) {
        let rawTarget: string;
        try {
          rawTarget = fs.readlinkSync(fullPath);
        } catch (err) {
          return {
            safe: false,
            reason: `unreadable symlink ${path.relative(realRoot, fullPath)}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        let realTarget: string | null;
        try {
          realTarget = fs.realpathSync(fullPath);
        } catch {
          realTarget = null;
        }
        const check = classifyNodeModulesSymlinkTarget(fullPath, rawTarget, realRoot, realTarget);
        if (!check.safe) {
          return {
            safe: false,
            reason: `${path.relative(realRoot, fullPath)}: ${check.reason}`,
          };
        }
      } else if (isDir) {
        stack.push(fullPath);
      }
    }
  }
  return { safe: true };
}

export const BASE_BUILD_INFO_SCHEMA_VERSION = 2;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function unlinkSymlinkOrJunctionSync(linkPath: string): void {
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // Windows NTFS directory junctions may require rmdirSync to remove the reparse point itself
    // without descending into its external target directory (R18-02 / R19-01).
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES')) {
      fs.rmdirSync(linkPath);
      return;
    }
    if (code !== 'ENOENT') throw err;
  }
}

/**
 * Verifies using `lstatSync` (NEVER following links) that zero symlinks or Windows NTFS junctions
 * remain anywhere inside `rootDir`. Used as a mandatory gate before `git worktree remove --force`
 * so a failed unlink can NEVER fall through to Git's recursive removal (R19-01).
 */
export function verifyNoSymlinksRemainSync(rootDir: string): {
  clean: boolean;
  remainingPath?: string;
  error?: string;
} {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { clean: true };
    return { clean: false, remainingPath: rootDir, error: err instanceof Error ? err.message : String(err) };
  }
  if (rootStat.isSymbolicLink()) {
    return { clean: false, remainingPath: rootDir, error: `root is a symlink/junction (${rootDir})` };
  }
  if (!rootStat.isDirectory()) return { clean: true };

  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      return { clean: false, remainingPath: currentDir, error: err instanceof Error ? err.message : String(err) };
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { clean: false, remainingPath: fullPath, error: err instanceof Error ? err.message : String(err) };
      }
      if (st.isSymbolicLink()) {
        return { clean: false, remainingPath: fullPath, error: `symlink/junction remains (${fullPath})` };
      }
      if (st.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return { clean: true };
}

/**
 * Walks `rootDir` using `lstatSync` (NEVER following symlinks or Windows junctions) and removes
 * every symlink/junction reparse point in place so subsequent tools like `git worktree remove`
 * can NEVER traverse out of `rootDir` and delete external files (R18-02).
 */
export function unlinkAllSymlinksInTreeSync(rootDir: string): number {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    unlinkSymlinkOrJunctionSync(rootDir);
    return 1;
  }
  if (!rootStat.isDirectory()) return 0;

  let removed = 0;
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let isLink = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      if (!isLink && (isDir || !entry.isFile())) {
        try {
          const st = fs.lstatSync(fullPath);
          isLink = st.isSymbolicLink();
          isDir = !isLink && st.isDirectory();
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          throw err;
        }
      }
      if (isLink) {
        unlinkSymlinkOrJunctionSync(fullPath);
        removed += 1;
      } else if (isDir) {
        stack.push(fullPath);
      }
    }
  }
  return removed;
}

/**
 * Removes a directory tree without EVER traversing symlinks or Windows NTFS junctions (R18-02).
 */
export function removeDirectoryTreeSafelySync(rootDir: string): void {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    unlinkSymlinkOrJunctionSync(rootDir);
    return;
  }
  if (!rootStat.isDirectory()) {
    try {
      fs.unlinkSync(rootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    return;
  }

  const dirsToRemove: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    // Re-verify lstat right before opening currentDir so a concurrent swap into a symlink/junction
    // can NEVER be traversed (R20-02).
    let curStat: fs.Stats;
    try {
      curStat = fs.lstatSync(currentDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    if (curStat.isSymbolicLink()) {
      unlinkSymlinkOrJunctionSync(currentDir);
      continue;
    }
    if (!curStat.isDirectory()) continue;

    dirsToRemove.push(currentDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw err;
      }
      if (st.isSymbolicLink()) {
        unlinkSymlinkOrJunctionSync(fullPath);
      } else if (st.isDirectory()) {
        stack.push(fullPath);
      } else {
        try {
          fs.unlinkSync(fullPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
            try {
              fs.chmodSync(fullPath, 0o666);
              fs.unlinkSync(fullPath);
              continue;
            } catch {
              // fall through to throw original error
            }
          }
          if (code !== 'ENOENT') throw err;
        }
      }
    }
  }

  for (let i = dirsToRemove.length - 1; i >= 0; i--) {
    try {
      fs.rmdirSync(dirsToRemove[i]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Computes a deterministic cryptographic manifest of every regular file under `dist/client` and
 * `dist/server`, rejecting any symlinks inside `dist/` (R18-01).
 */
export function computeDistArtifactsManifestSync(distDir: string): {
  valid: boolean;
  fileCount: number;
  artifactsSha256: string | null;
  files: Record<string, string>;
  reason?: string;
} {
  const files: Record<string, string> = {};
  for (const section of ['client', 'server'] as const) {
    const sectionRoot = path.join(distDir, section);
    if (!fs.existsSync(sectionRoot)) {
      return { valid: false, fileCount: 0, artifactsSha256: null, files: {}, reason: `missing dist/${section}` };
    }
    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(sectionRoot);
    } catch (err) {
      return {
        valid: false,
        fileCount: 0,
        artifactsSha256: null,
        files: {},
        reason: `unreadable dist/${section}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { valid: false, fileCount: 0, artifactsSha256: null, files: {}, reason: `invalid dist/${section} directory` };
    }

    const stack: string[] = [sectionRoot];
    while (stack.length > 0) {
      const currentDir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch (err) {
        return {
          valid: false,
          fileCount: 0,
          artifactsSha256: null,
          files: {},
          reason: `unreadable dist directory: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
        } catch (err) {
          return {
            valid: false,
            fileCount: 0,
            artifactsSha256: null,
            files: {},
            reason: `unreadable dist entry: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (st.isSymbolicLink()) {
          return {
            valid: false,
            fileCount: 0,
            artifactsSha256: null,
            files: {},
            reason: `unexpected symlink in dist (${path.relative(distDir, fullPath)})`,
          };
        }
        if (st.isDirectory()) {
          stack.push(fullPath);
        } else if (st.isFile()) {
          const relPosix = path.relative(distDir, fullPath).split(path.sep).join('/');
          files[relPosix] = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
        }
      }
    }
  }

  const sortedKeys = Object.keys(files).sort();
  if (!files['client/index.html']) {
    return { valid: false, fileCount: 0, artifactsSha256: null, files: {}, reason: 'missing dist/client/index.html' };
  }
  if (!files['server/server/app.js'] && !files['server/server/index.js']) {
    return { valid: false, fileCount: 0, artifactsSha256: null, files: {}, reason: 'missing dist/server entry' };
  }

  const orderedFiles: Record<string, string> = {};
  const manifestHash = crypto.createHash('sha256');
  for (const key of sortedKeys) {
    orderedFiles[key] = files[key];
    manifestHash.update(`${key}\0${files[key]}\n`, 'utf8');
  }
  return {
    valid: true,
    fileCount: sortedKeys.length,
    artifactsSha256: manifestHash.digest('hex'),
    files: orderedFiles,
  };
}

/**
 * Reads and cryptographically verifies the build-stamped artifact manifest (`dist/build-info.json`)
 * emitted by atomic `npm run build`. Verifies every file under `dist/client` and `dist/server`
 * matches its recorded SHA-256 digest (rejecting partial rebuilds, stale manifests, or dirty builds)
 * and NEVER falls back to live `git rev-parse HEAD` (R17-01 / R18-01).
 */
export function readBaseBuildInfoSync(baseRoot: string): BaseBuildInfoInspection {
  const infoPath = path.join(baseRoot, BASE_BUILD_INFO_REL_PATH);
  if (!fs.existsSync(infoPath)) {
    return {
      exists: false,
      valid: false,
      head: null,
      version: null,
      dirty: false,
      reason: 'missing dist/build-info.json',
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8')) as {
      schemaVersion?: unknown;
      head?: unknown;
      version?: unknown;
      dirty?: unknown;
      fileCount?: unknown;
      artifactsSha256?: unknown;
      files?: unknown;
    };
    const head = typeof parsed.head === 'string' && GIT_HEX_HASH_RE.test(parsed.head) ? parsed.head : null;
    const version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
    const dirty = parsed.dirty === true;
    if (!head) {
      return { exists: true, valid: false, head: null, version, dirty, reason: 'missing or invalid head in dist/build-info.json' };
    }
    if (parsed.dirty !== false) {
      return { exists: true, valid: false, head: null, version, dirty: true, reason: 'dist built from dirty working tree' };
    }
    if (parsed.schemaVersion !== BASE_BUILD_INFO_SCHEMA_VERSION) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'legacy or unsupported dist/build-info.json schema' };
    }
    if (typeof parsed.artifactsSha256 !== 'string' || !SHA256_HEX_RE.test(parsed.artifactsSha256)) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'missing or invalid artifactsSha256 in dist/build-info.json' };
    }
    if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'missing files manifest in dist/build-info.json' };
    }
    const expectedFiles = parsed.files as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedFiles).sort();
    if (parsed.fileCount !== expectedKeys.length || expectedKeys.length < 2) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'invalid fileCount in dist/build-info.json' };
    }
    for (const key of expectedKeys) {
      const val = expectedFiles[key];
      if ((!key.startsWith('client/') && !key.startsWith('server/')) || typeof val !== 'string' || !SHA256_HEX_RE.test(val)) {
        return { exists: true, valid: false, head: null, version, dirty: false, reason: `invalid manifest entry (${key})` };
      }
    }

    const liveManifest = computeDistArtifactsManifestSync(path.join(baseRoot, 'dist'));
    if (!liveManifest.valid || !liveManifest.artifactsSha256) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: liveManifest.reason || 'incomplete base dist artifacts' };
    }
    if (liveManifest.fileCount !== expectedKeys.length) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'dist artifact file set mismatch' };
    }
    for (const key of expectedKeys) {
      if (liveManifest.files[key] !== String(expectedFiles[key]).toLowerCase()) {
        return { exists: true, valid: false, head: null, version, dirty: false, reason: `dist artifact digest mismatch (${key})` };
      }
    }
    if (liveManifest.artifactsSha256 !== parsed.artifactsSha256.toLowerCase()) {
      return { exists: true, valid: false, head: null, version, dirty: false, reason: 'dist artifactsSha256 mismatch' };
    }
    return { exists: true, valid: true, head, version, dirty: false };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      head: null,
      version: null,
      dirty: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readGitHeadSync(projectRoot: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return GIT_HEX_HASH_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}
