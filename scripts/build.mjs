import { execFileSync } from 'node:child_process';
import console from 'node:console';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const BUILD_INFO_SCHEMA_VERSION = 2;
const GIT_HEX_HASH_RE = /^[0-9a-f]{7,64}$/i;
const BUILD_INPUT_PATHS = [
  'client',
  'server',
  'shared',
  'public',
  'scripts',
  'package.json',
  'package-lock.json',
  'vite.config.ts',
  'tsconfig.json',
  'tsconfig.server.json',
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const distDir = path.join(projectRoot, 'dist');
const buildInfoPath = path.join(distDir, 'build-info.json');

function copyObserverHandler(sourceRoot, targetDist) {
  const name = 'subagent-observer-handler.mjs';
  fs.copyFileSync(path.join(sourceRoot, 'server', name), path.join(targetDist, 'server', 'server', name));
}

function invalidateBuildInfo() {
  try {
    fs.rmSync(buildInfoPath, { force: true });
  } catch {
    // ignore if missing
  }
}

function unlinkSymlinkOrJunctionSync(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined;
    // Windows NTFS directory junctions may require rmdirSync to remove ONLY the reparse point
    // without descending into its external target directory (R19-01).
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES')) {
      fs.rmdirSync(linkPath);
      return;
    }
    if (code !== 'ENOENT') throw err;
  }
}

/**
 * Strips every symlink / Windows NTFS junction inside `rootDir` using `lstatSync` (NEVER following
 * links). Throws immediately if any link or directory cannot be inspected or unlinked (R19-01).
 */
function unlinkAllSymlinksInTreeSync(rootDir) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return 0;
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    unlinkSymlinkOrJunctionSync(rootDir);
    return 1;
  }
  if (!rootStat.isDirectory()) return 0;

  let removed = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let isLink = entry.isSymbolicLink();
      let isDir = entry.isDirectory();
      if (!isLink && (isDir || !entry.isFile())) {
        const st = fs.lstatSync(fullPath);
        isLink = st.isSymbolicLink();
        isDir = !isLink && st.isDirectory();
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
 * Confirms no symlinks or Windows junctions remain anywhere inside `rootDir` before any external
 * tool (`git worktree remove --force`) is allowed to touch it (R19-01).
 */
function verifyNoSymlinksRemainSync(rootDir) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return { clean: true };
    return { clean: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (rootStat.isSymbolicLink()) {
    return { clean: false, remainingPath: rootDir, error: `root is a symlink/junction (${rootDir})` };
  }
  if (!rootStat.isDirectory()) return { clean: true };

  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
      return { clean: false, remainingPath: currentDir, error: err instanceof Error ? err.message : String(err) };
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch (err) {
        if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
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
 * Removes a directory tree post-order using `lstatSync` without EVER traversing symlinks or
 * Windows NTFS junctions (R19-01).
 */
function removeDirectoryTreeSafelySync(rootDir) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return;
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
      if (!(err && typeof err === 'object' && err.code === 'ENOENT')) throw err;
    }
    return;
  }

  const dirsToRemove = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    // Re-check lstat right before opening currentDir so a concurrent swap into a symlink/junction
    // can NEVER be traversed (R20-02).
    let curStat;
    try {
      curStat = fs.lstatSync(currentDir);
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
      throw err;
    }
    if (curStat.isSymbolicLink()) {
      unlinkSymlinkOrJunctionSync(currentDir);
      continue;
    }
    if (!curStat.isDirectory()) continue;

    dirsToRemove.push(currentDir);
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch (err) {
        if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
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
          const code = err && typeof err === 'object' ? err.code : undefined;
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
      if (!(err && typeof err === 'object' && err.code === 'ENOENT')) throw err;
    }
  }
}

function resolveToolBins(rootDir) {
  const req = createRequire(path.join(rootDir, 'package.json'));
  const vitePkgPath = req.resolve('vite/package.json');
  const vitePkg = JSON.parse(fs.readFileSync(vitePkgPath, 'utf8'));
  const viteBinRel = typeof vitePkg.bin === 'string' ? vitePkg.bin : vitePkg.bin?.vite;
  if (!viteBinRel) {
    throw new Error('Cannot resolve vite CLI binary from vite/package.json');
  }
  const viteBin = path.resolve(path.dirname(vitePkgPath), viteBinRel);

  const tsPkgPath = req.resolve('typescript/package.json');
  const tsPkg = JSON.parse(fs.readFileSync(tsPkgPath, 'utf8'));
  const tscBinRel = typeof tsPkg.bin === 'string' ? tsPkg.bin : tsPkg.bin?.tsc;
  if (!tscBinRel) {
    throw new Error('Cannot resolve tsc CLI binary from typescript/package.json');
  }
  const tscBin = path.resolve(path.dirname(tsPkgPath), tscBinRel);

  return { viteBin, tscBin };
}

function runNodeBin(binPath, args, cwd) {
  execFileSync(process.execPath, [binPath, ...args], {
    cwd,
    stdio: 'inherit',
    windowsHide: true,
  });
}

function readGitSnapshotState(rootDir) {
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (inside !== 'true') {
      return { isGitRepo: false, head: null, dirty: false };
    }
    const rawHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const head = GIT_HEX_HASH_RE.test(rawHead) ? rawHead : null;

    const trackedStatus = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    const existingInputPaths = BUILD_INPUT_PATHS.filter((rel) => fs.existsSync(path.join(rootDir, rel)));
    const inputStatus =
      existingInputPaths.length > 0
        ? execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', ...existingInputPaths], {
            cwd: rootDir,
            encoding: 'utf8',
            timeout: 5_000,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim()
        : '';

    return {
      isGitRepo: true,
      head,
      dirty: trackedStatus.length > 0 || inputStatus.length > 0,
    };
  } catch {
    return { isGitRepo: false, head: null, dirty: false };
  }
}

/**
 * Verifies that the detached snapshot worktree still matches `expectedHead` with zero tracked
 * modifications, staged diffs, or untracked input files (defends against local checkout hooks,
 * smudge filters, or build plugins mutating snapshot sources, R19-03).
 */
function verifyCleanSnapshotWorktree(worktreeDir, expectedHead, stageLabel) {
  const actualHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: worktreeDir,
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (actualHead !== expectedHead) {
    throw new Error(
      `Snapshot worktree HEAD mismatch ${stageLabel}: expected ${expectedHead.slice(0, 12)}, got ${actualHead.slice(0, 12) || 'unknown'}`
    );
  }
  const statusOut = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--ignored=no'], {
    cwd: worktreeDir,
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (statusOut.length > 0) {
    const preview = statusOut.split(/\r?\n/).slice(0, 5).join('; ');
    throw new Error(`Snapshot worktree inputs modified ${stageLabel} (${preview}); refusing to stamp clean commit identity.`);
  }
  try {
    execFileSync('git', ['diff', '--quiet', expectedHead], {
      cwd: worktreeDir,
      timeout: 5_000,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    throw new Error(`Snapshot worktree diff against ${expectedHead.slice(0, 12)} is non-empty ${stageLabel}; refusing to stamp clean commit identity.`);
  }
}

function computeDistArtifactsManifest(targetDistDir) {
  const files = {};
  const sections = ['client', 'server'];

  for (const section of sections) {
    const sectionRoot = path.join(targetDistDir, section);
    if (!fs.existsSync(sectionRoot)) {
      throw new Error(`Missing built directory dist/${section}`);
    }
    const rootStat = fs.lstatSync(sectionRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`Invalid dist/${section} directory`);
    }

    const stack = [sectionRoot];
    while (stack.length > 0) {
      const currentDir = stack.pop();
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink()) {
          throw new Error(`Unexpected symlink inside dist: ${path.relative(targetDistDir, fullPath)}`);
        }
        if (st.isDirectory()) {
          stack.push(fullPath);
        } else if (st.isFile()) {
          const relPosix = path.relative(targetDistDir, fullPath).split(path.sep).join('/');
          const digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
          files[relPosix] = digest;
        }
      }
    }
  }

  const sortedKeys = Object.keys(files).sort();
  if (!files['client/index.html']) {
    throw new Error('Missing built client/index.html in dist');
  }
  if (!files['server/server/app.js'] && !files['server/server/index.js']) {
    throw new Error('Missing built server entry in dist');
  }

  const orderedFiles = {};
  const manifestHash = crypto.createHash('sha256');
  for (const key of sortedKeys) {
    orderedFiles[key] = files[key];
    manifestHash.update(`${key}\0${files[key]}\n`, 'utf8');
  }

  return {
    fileCount: sortedKeys.length,
    artifactsSha256: manifestHash.digest('hex'),
    files: orderedFiles,
  };
}

function readPackageVersion(rootDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // fallback below
  }
  return '0.1.0';
}

/**
 * Atomically publishes `stageDistDir` into `finalDistDir` while keeping any prior `finalDistDir`
 * in a dedicated backup directory OUTSIDE `stageDir` until either publish succeeds OR rollback
 * restores `finalDistDir`. If both publish and rollback rename fail, the backup directory is
 * preserved intact and its exact path is reported for manual recovery (R19-02).
 */
function publishDistAtomically(stageDistDir, finalDistDir, backupDistDir) {
  const hadExistingDist = fs.existsSync(finalDistDir);
  if (hadExistingDist) {
    fs.renameSync(finalDistDir, backupDistDir);
  }
  try {
    fs.renameSync(stageDistDir, finalDistDir);
  } catch (publishErr) {
    const publishMsg = publishErr instanceof Error ? publishErr.message : String(publishErr);
    if (!hadExistingDist) {
      const noPrevErr = new Error(`Failed to publish new dist (${publishMsg}).`);
      noPrevErr.distRestored = false;
      throw noPrevErr;
    }

    const backupExists = fs.existsSync(backupDistDir);
    const finalExists = fs.existsSync(finalDistDir);
    if (backupExists && finalExists) {
      // Another writer recreated `dist` between move-aside and publish rename: never overwrite it,
      // never claim restored, and preserve + report the exact backup path (R20-03).
      const occupiedErr = new Error(
        `Failed to publish new dist (${publishMsg}); target dist was recreated by another writer so automatic restore was skipped. Preserved previous dist backup at ${backupDistDir}; please inspect current ${finalDistDir} manually.`
      );
      occupiedErr.backupPreservedPath = backupDistDir;
      occupiedErr.distRestored = false;
      throw occupiedErr;
    }
    if (backupExists && !finalExists) {
      try {
        fs.renameSync(backupDistDir, finalDistDir);
      } catch (restoreErr) {
        const restoreMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        const combined = new Error(
          `Failed to publish new dist (${publishMsg}) AND failed to restore previous dist (${restoreMsg}); preserved previous dist backup at ${backupDistDir}`
        );
        combined.backupPreservedPath = backupDistDir;
        combined.distRestored = false;
        throw combined;
      }
      const restoredErr = new Error(`Failed to publish new dist (${publishMsg}); restored previous dist.`);
      restoredErr.distRestored = true;
      throw restoredErr;
    }
    const missingBackupErr = new Error(
      `Failed to publish new dist (${publishMsg}); previous dist backup (${backupDistDir}) is missing so restore could not be confirmed.`
    );
    missingBackupErr.distRestored = false;
    throw missingBackupErr;
  }

  if (hadExistingDist && fs.existsSync(backupDistDir)) {
    try {
      removeDirectoryTreeSafelySync(backupDistDir);
    } catch (cleanupErr) {
      console.error(
        `[build] Published new dist successfully, but failed to remove previous dist backup (${backupDistDir}): ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`
      );
    }
  }
}

const mode = process.argv[2] || 'all';
const { viteBin, tscBin } = resolveToolBins(projectRoot);

if (mode === 'client') {
  invalidateBuildInfo();
  runNodeBin(viteBin, ['build'], projectRoot);
  process.exit(0);
}

if (mode === 'server') {
  invalidateBuildInfo();
  runNodeBin(tscBin, ['-p', 'tsconfig.server.json'], projectRoot);
  copyObserverHandler(projectRoot, distDir);
  process.exit(0);
}

if (mode !== 'all') {
  console.error(`[build] Unsupported build mode: ${mode}`);
  process.exit(1);
}

const gitState = readGitSnapshotState(projectRoot);
const requireCleanSnapshot = process.env.AGY_BUILD_REQUIRE_CLEAN === '1';
const stageId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const stageDir = path.join(projectRoot, `.agy-build-stage-${stageId}`);
const noHooksDir = path.join(stageDir, 'no-hooks');
const stageSrcDir = path.join(stageDir, 'src');
const stageDistDir = path.join(stageDir, 'dist');
// Keep backup OUTSIDE `stageDir` so staging cleanup can NEVER delete the last copy of old dist (R19-02).
const backupDistDir = path.join(projectRoot, `.agy-build-backup-${stageId}`);
let worktreeAdded = false;
let preservedBackupPath = null;
let distRestored = false;

try {
  if (requireCleanSnapshot && (!gitState.isGitRepo || !gitState.head || gitState.dirty)) {
    throw new Error(
      'Release build requires a clean Git commit snapshot (AGY_BUILD_REQUIRE_CLEAN=1), but working tree is dirty or not a Git repo.'
    );
  }

  fs.mkdirSync(stageDistDir, { recursive: true });
  fs.mkdirSync(noHooksDir, { recursive: true });

  // Clean Git repositories compile strictly from a detached worktree pinned to `gitState.head`
  // with local Git hooks disabled (`core.hooksPath` -> empty dir) and verify snapshot cleanliness
  // both before and after compilation (R18-01 / R19-03).
  let buildRoot = projectRoot;
  if (gitState.isGitRepo && gitState.head && !gitState.dirty) {
    execFileSync(
      'git',
      ['-c', `core.hooksPath=${noHooksDir}`, 'worktree', 'add', '--detach', stageSrcDir, gitState.head],
      {
        cwd: projectRoot,
        stdio: 'pipe',
        timeout: 30_000,
        windowsHide: true,
      }
    );
    worktreeAdded = true;
    buildRoot = stageSrcDir;
    verifyCleanSnapshotWorktree(stageSrcDir, gitState.head, 'before build');
  }

  runNodeBin(viteBin, ['build', '--outDir', path.join(stageDistDir, 'client'), '--emptyOutDir'], buildRoot);
  runNodeBin(tscBin, ['-p', 'tsconfig.server.json', '--outDir', path.join(stageDistDir, 'server')], buildRoot);
  copyObserverHandler(buildRoot, stageDistDir);

  if (worktreeAdded && gitState.head) {
    verifyCleanSnapshotWorktree(stageSrcDir, gitState.head, 'after build');
  }

  const manifest = computeDistArtifactsManifest(stageDistDir);
  const version = readPackageVersion(buildRoot);
  const infoPayload = {
    schemaVersion: BUILD_INFO_SCHEMA_VERSION,
    head: gitState.head,
    version,
    dirty: gitState.dirty,
    builtAt: new Date().toISOString(),
    fileCount: manifest.fileCount,
    artifactsSha256: manifest.artifactsSha256,
    files: manifest.files,
  };
  fs.writeFileSync(path.join(stageDistDir, 'build-info.json'), `${JSON.stringify(infoPayload, null, 2)}\n`, 'utf8');

  publishDistAtomically(stageDistDir, distDir, backupDistDir);
} catch (err) {
  if (err && typeof err === 'object' && typeof err.backupPreservedPath === 'string') {
    preservedBackupPath = err.backupPreservedPath;
  }
  if (err && typeof err === 'object' && err.distRestored === true) {
    distRestored = true;
  }
  // Invalidate stale dist/build-info.json on compilation/pre-publish failures (never touch another
  // writer's dist or a cleanly restored previous dist).
  if (!preservedBackupPath && !distRestored) {
    invalidateBuildInfo();
  }
  console.error(`[build] Atomic build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // Delete the entire staging directory & worktree content strictly via our own lstatSync-guarded
  // no-traversal remover (NEVER handing a mutable directory to `git worktree remove --force`),
  // then prune only Git's stale worktree metadata via `git worktree prune` (R19-01 / R20-02).
  let cleanupError = null;
  try {
    unlinkAllSymlinksInTreeSync(stageDir);
    const verifyLinks = verifyNoSymlinksRemainSync(stageDir);
    if (!verifyLinks.clean) {
      cleanupError = verifyLinks.error || 'symlink/junction remains in staging directory';
    } else {
      removeDirectoryTreeSafelySync(stageDir);
    }
  } catch (err) {
    cleanupError = err instanceof Error ? err.message : String(err);
  }

  if (cleanupError) {
    console.error(
      `[build] Failed to safely remove staging directory without traversing links (${cleanupError}); preserved staging directory for manual inspection: ${stageDir}`
    );
    process.exitCode = 1;
  } else if (worktreeAdded) {
    let stageSrcStillExists = false;
    try {
      fs.lstatSync(stageSrcDir);
      stageSrcStillExists = true;
    } catch (err) {
      if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
        stageSrcStillExists = true;
      }
    }
    if (!stageSrcStillExists) {
      try {
        execFileSync('git', ['worktree', 'prune'], {
          cwd: projectRoot,
          stdio: 'ignore',
          timeout: 10_000,
          windowsHide: true,
        });
      } catch {
        // Best-effort metadata prune only (never deletes working tree files)
      }
    }
  }
}
