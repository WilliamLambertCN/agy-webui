import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ACTIVE_RELEASE_POINTER_FILE = '.agy-update-current.json';
const RELEASES_DIR_NAME = '.agy-update-releases';
const SAFE_RELEASE_DIR_RE = /^rel-[a-zA-Z0-9_-]+$/;
const GIT_HEX_HASH_RE = /^[0-9a-f]{7,64}$/i;

function isAgyWebuiRoot(dir: string): boolean {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    return parsed.name === 'agy-webui';
  } catch {
    return false;
  }
}

function findCheckoutRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (isAgyWebuiRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir, '..');
}

function resolveContainedReleaseDir(repoRoot: string, releaseDirName: string): string | null {
  const releasesBase = path.join(repoRoot, RELEASES_DIR_NAME);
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

async function bootstrap(): Promise<void> {
  const entryFile = fileURLToPath(import.meta.url);
  const entryDir = path.dirname(entryFile);

  // Dev mode (`tsx watch server/index.ts`) or already delegated to an isolated release: boot local app directly.
  if (entryFile.endsWith('.ts') || process.env.AGY_WEBUI_RELEASE_ACTIVE === '1') {
    await import('./app.js');
    return;
  }

  const repoRoot = findCheckoutRoot(entryDir);
  const pointerPath = path.join(repoRoot, ACTIVE_RELEASE_POINTER_FILE);
  if (!fs.existsSync(pointerPath)) {
    await import('./app.js');
    return;
  }

  function failClosed(reason: string): never {
    console.error(`[boot] Active release pointer (${ACTIVE_RELEASE_POINTER_FILE}) invalid: ${reason}`);
    process.exit(1);
  }

  let parsed: { releaseDirName?: unknown; targetHead?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as { releaseDirName?: unknown; targetHead?: unknown };
  } catch (err) {
    failClosed(`failed to parse JSON (${err instanceof Error ? err.message : String(err)})`);
  }

  const releaseDirName =
    typeof parsed.releaseDirName === 'string' && SAFE_RELEASE_DIR_RE.test(parsed.releaseDirName)
      ? parsed.releaseDirName
      : null;
  const targetHead =
    typeof parsed.targetHead === 'string' && GIT_HEX_HASH_RE.test(parsed.targetHead) ? parsed.targetHead : null;

  if (!releaseDirName || !targetHead) {
    failClosed('missing or invalid releaseDirName/targetHead');
  }

  const releaseDir = resolveContainedReleaseDir(repoRoot, releaseDirName);
  if (!releaseDir) {
    failClosed(`release directory ${releaseDirName} does not exist or escapes ${RELEASES_DIR_NAME}`);
  }

  if (!isAgyWebuiRoot(releaseDir)) {
    failClosed(`release ${releaseDirName} is missing a valid package.json`);
  }

  const manifestPath = path.join(releaseDir, 'release.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { head?: unknown };
    if (manifest.head !== targetHead) {
      failClosed(`release.json head mismatch for ${releaseDirName}`);
    }
  } catch (err) {
    failClosed(`missing or unreadable release.json (${err instanceof Error ? err.message : String(err)})`);
  }

  const clientIndex = path.join(releaseDir, 'dist', 'client', 'index.html');
  if (!fs.existsSync(clientIndex)) {
    failClosed(`release ${releaseDirName} is missing dist/client/index.html`);
  }

  const appEntry = path.join(releaseDir, 'dist', 'server', 'server', 'app.js');
  const indexEntry = path.join(releaseDir, 'dist', 'server', 'server', 'index.js');
  const serverEntry = fs.existsSync(appEntry) ? appEntry : fs.existsSync(indexEntry) ? indexEntry : null;
  if (!serverEntry) {
    failClosed(`release ${releaseDirName} is missing dist/server/server/app.js`);
  }

  // Delegate in the EXACT same PID so detached restart coordinators & supervisors track one PID cleanly.
  process.env.AGY_WEBUI_DATA_ROOT = repoRoot;
  process.env.AGY_WEBUI_RUNTIME_ROOT = releaseDir;
  process.env.AGY_WEBUI_RELEASE_HEAD = targetHead;
  process.env.AGY_WEBUI_RELEASE_DIR_NAME = releaseDirName;
  process.env.AGY_WEBUI_RELEASE_ACTIVE = '1';

  await import(pathToFileURL(serverEntry).href);
}

await bootstrap();
