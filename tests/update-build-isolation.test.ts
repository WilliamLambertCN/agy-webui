import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AcpClient } from '../server/acp-client.js';
import type { CliBridge } from '../server/cli-bridge.js';
import type { ServerConfig } from '../server/config.js';
import type { SessionManager } from '../server/session-manager.js';
import {
  ACTIVE_RELEASE_POINTER_FILE,
  BASE_BUILD_INFO_REL_PATH,
  buildDetachedSelfRestartHelperScript,
  classifyNodeModulesSymlinkTarget,
  inspectNodeModulesSymlinkIsolation,
  inspectPendingSelfUpdateMarker,
  PENDING_UPDATE_MARKER_FILE,
  readActiveReleasePointer,
  readBaseBuildInfoSync,
  RELEASES_DIR_NAME,
  removeDirectoryTreeSafelySync,
  reportSelfUpdateListening,
  resolveProcessReleaseIdentity,
  SELF_UPDATE_PROTOCOL_VERSION,
  unlinkAllSymlinksInTreeSync,
  UpdateService,
  verifyNoSymlinksRemainSync,
  type CommandRunner,
} from '../server/update-service.js';
import { waitForUpdateTerminalState, writeTestBaseBuildInfo } from './helpers.js';

test('R17-01 & R17-02: Base build-info freezes artifact identity across checkout drift, protects legacy backups from dev/stale/untraceable builds, enables base rollback across checkout drift, and isolates node_modules symlinks with npm ci fallback', async () => {
  const execFileAsync = promisify(execFile);
  const netMod = await import('node:net');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r17-'));
  const helperScript = buildDetachedSelfRestartHelperScript();
  const pidsToKill: number[] = [];

  const makeRepo = async (name: string) => {
    const dir = path.join(tmpDir, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'client', 'index.html'), '<html>base-c1</html>', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'app.js'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await git(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git(['commit', '-m', 'v1']);
    const c1 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(dir, c1, '0.1.0', false);

    await git(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v2\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v2']);
    const c2 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await git(['update-ref', 'refs/remotes/origin/main', c2]);
    await git(['checkout', 'main']);
    await git(['branch', '-D', 'remote-tmp']);
    return { dir, git, c1, c2 };
  };

  try {
    // --- R17-01A: Frozen base C1 stays at C1 even after Git checkout advances main to C2 (never falsely reports "已是最新版本") ---
    const rA = await makeRepo('r1701-checkout-drift');
    const stampedInfo = readBaseBuildInfoSync(rA.dir);
    assert.equal(stampedInfo.valid, true);
    assert.equal(stampedInfo.head, rA.c1);
    assert.equal(stampedInfo.version, '0.1.0');
    assert.equal(stampedInfo.dirty, false);

    const releaseBuildRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const cwdDir = opts.cwd || rA.dir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>rel-c2</html>', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'app.js'), 'export const v = 2;\n', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        const headNow = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: cwdDir, windowsHide: true })).stdout.trim();
        await writeTestBaseBuildInfo(cwdDir, headNow, '0.2.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const svcA = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: rA.dir,
        runtimeRoot: rA.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: releaseBuildRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r17a-boot-1' }
    );

    // Move live Git checkout `main` from C1 to C2 while base `dist/` remains C1!
    await rA.git(['merge', '--ff-only', rA.c2]);
    assert.equal((await rA.git(['rev-parse', 'HEAD'])).stdout.trim(), rA.c2);

    const driftCheck = await svcA.checkUpdates(true);
    assert.equal(driftCheck.webui.currentCommit, rA.c1.slice(0, 7));
    assert.equal(driftCheck.webui.behindCount, 1);
    assert.equal(driftCheck.webui.hasUpdate, true);
    assert.equal(driftCheck.webui.canFastForward, true);

    await svcA.startWebuiUpdate();
    const driftJob = await waitForUpdateTerminalState(svcA, { label: 'R17-01 checkout drift update' });
    assert.equal(driftJob.state, 'restarting', `Expected update from C1 to C2 instead of up-to-date: ${driftJob.error || driftJob.output}`);
    assert.equal(driftJob.updated, true);
    assert.equal(readActiveReleasePointer(rA.dir)?.targetHead, rA.c2);
    assert.equal(inspectPendingSelfUpdateMarker(rA.dir).prevHead, rA.c1);

    // --- R17-01B: Legacy `exit` backup MUST NOT be auto-deleted by `tsx` dev mode, stale C1 dist, dirty dist, or untraceable old dist ---
    const rB = await makeRepo('r1701-legacy-backup-guard');
    await rB.git(['merge', '--ff-only', rB.c2]); // checkout HEAD is C2, while base dist/build-info.json is still C1!
    const histBak = '.agy-update-bak-r17hist';
    await fs.mkdir(path.join(rB.dir, histBak, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(rB.dir, histBak, 'dist', 'client', 'index.html'), '<html>keep-backup</html>', 'utf8');
    await fs.writeFile(
      path.join(rB.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'r17hist',
        fromBootId: 'old-boot',
        expectedBranch: 'main',
        prevHead: rB.c1,
        targetHead: rB.c2,
        backupDirName: histBak,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // B1: `tsx` dev source entry (`isDevSource: true`) reports mode='dev', identityUnknown=true and preserves backup!
    const devId = resolveProcessReleaseIdentity(rB.dir, {}, { loadedModuleRoot: rB.dir, isDevSource: true });
    assert.equal(devId.mode, 'dev');
    assert.equal(devId.head, null);
    assert.equal(devId.identityUnknown, true);
    assert.equal(reportSelfUpdateListening(rB.dir, 'boot-dev', {}, { loadedModuleRoot: rB.dir, isDevSource: true }).cleaned, false);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), true);

    // B2: Compiled base dist stamped at C1 while checkout HEAD is C2 preserves backup!
    const staleBaseId = resolveProcessReleaseIdentity(rB.dir, {}, { loadedModuleRoot: rB.dir, isDevSource: false });
    assert.equal(staleBaseId.mode, 'base');
    assert.equal(staleBaseId.head, rB.c1);
    assert.equal(reportSelfUpdateListening(rB.dir, 'boot-stale-base', {}, { loadedModuleRoot: rB.dir, isDevSource: false }).cleaned, false);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), true);

    // B3: Untraceable legacy dist (missing dist/build-info.json) reports identityUnknown=true, preserves backup, and blocks 409!
    await fs.rm(path.join(rB.dir, BASE_BUILD_INFO_REL_PATH), { force: true });
    const untraceableId = resolveProcessReleaseIdentity(rB.dir, {}, { loadedModuleRoot: rB.dir, isDevSource: false });
    assert.equal(untraceableId.mode, 'base');
    assert.equal(untraceableId.head, null);
    assert.equal(untraceableId.identityUnknown, true);
    assert.equal(reportSelfUpdateListening(rB.dir, 'boot-untraceable', {}, { loadedModuleRoot: rB.dir, isDevSource: false }).cleaned, false);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), true);

    const gitOnlyRunnerB: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };
    const untraceableSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: rB.dir,
        runtimeRoot: rB.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: gitOnlyRunnerB, fetchRemote: async () => ({ status: 404, body: '{}' }), bootId: 'boot-untraceable' }
    );
    const untraceableCheck = await untraceableSvc.checkUpdates(true);
    assert.equal(untraceableCheck.webui.currentCommit, null);
    assert.equal(untraceableCheck.webui.canFastForward, false);
    assert.equal(untraceableCheck.webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => untraceableSvc.startWebuiUpdate(), /待处理标记|身份未知/);
    await assert.rejects(() => untraceableSvc.confirmPendingWebuiCleanup({ jobId: 'r17hist', backupDirName: histBak }), /身份未知/);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), true);

    // B4: Dirty build manifest (`dirty: true`) also preserves backup!
    await writeTestBaseBuildInfo(rB.dir, rB.c2, '0.2.0', true);
    assert.equal(readBaseBuildInfoSync(rB.dir).valid, false);
    assert.equal(readBaseBuildInfoSync(rB.dir).dirty, true);
    assert.equal(reportSelfUpdateListening(rB.dir, 'boot-dirty', {}, { loadedModuleRoot: rB.dir, isDevSource: false }).cleaned, false);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), true);

    // B5: Clean compiled base dist matching C2 (`dirty: false`, non-dev) cleans legacy exit backup!
    await writeTestBaseBuildInfo(rB.dir, rB.c2, '0.2.0', false);
    const cleanRes = reportSelfUpdateListening(rB.dir, 'boot-clean-c2', {}, { loadedModuleRoot: rB.dir, isDevSource: false });
    assert.equal(cleanRes.cleaned, true);
    assert.equal(cleanRes.backupDirName, histBak);
    assert.equal(await fs.access(path.join(rB.dir, histBak)).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(rB.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    // --- R17-01C: First isolated release rollback back to base `dist` (C1) succeeds even after checkout moved to C2! ---
    const rC = await makeRepo('r1701-first-release-rollback');
    const probeSrv = netMod.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    const rbPidFile = path.join(rC.dir, 'r1701-base-recovered.pid');
    const healthyBaseApp = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const net = require('node:net');",
      `fs.writeFileSync(${JSON.stringify(rbPidFile)}, String(process.pid), 'utf8');`,
      "const buildInfo = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'dist', 'build-info.json'), 'utf8'));",
      'const srv = net.createServer((s) => s.end());',
      `srv.listen(${freePort}, '127.0.0.1', () => {`,
      '  fs.writeFileSync(process.env.AGY_SELF_UPDATE_READY_FILE, JSON.stringify({',
      '    jobId: process.env.AGY_SELF_UPDATE_JOB_ID,',
      '    restartToken: process.env.AGY_SELF_UPDATE_TOKEN,',
      '    targetHead: buildInfo.head,',
      "    releaseMode: 'base',",
      '    releaseDirName: null,',
      '    pid: process.pid,',
      '    listening: true,',
      '  }));',
      '});',
      'setTimeout(() => process.exit(0), 10000).unref();',
    ].join('\n');
    await fs.writeFile(path.join(rC.dir, 'dist', 'server', 'server', 'app.js'), healthyBaseApp, 'utf8');
    await fs.writeFile(
      path.join(rC.dir, 'dist', 'server', 'server', 'index.js'),
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `const ptrPath = path.join(process.cwd(), ${JSON.stringify(ACTIVE_RELEASE_POINTER_FILE)});`,
        'if (fs.existsSync(ptrPath)) {',
        "  const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));",
        `  require(path.join(process.cwd(), ${JSON.stringify(RELEASES_DIR_NAME)}, ptr.releaseDirName, 'dist', 'server', 'server', 'app.js'));`,
        '} else {',
        "  require(path.join(process.cwd(), 'dist', 'server', 'server', 'app.js'));",
        '}',
      ].join('\n'),
      'utf8'
    );
    await writeTestBaseBuildInfo(rC.dir, rC.c1, '0.1.0', false);

    // Stage failing isolated release `rel-c2bad` + pending marker with prevHead=C1, prevRelease=null
    const badRelDir = path.join(rC.dir, RELEASES_DIR_NAME, 'rel-c2bad');
    await fs.mkdir(path.join(badRelDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(badRelDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(badRelDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(badRelDir, 'release.json'), JSON.stringify({ head: rC.c2, version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(badRelDir, 'dist', 'client', 'index.html'), '<html>broken-c2</html>', 'utf8');
    await fs.writeFile(path.join(badRelDir, 'dist', 'server', 'server', 'app.js'), 'process.exit(1);\n', 'utf8');
    await fs.writeFile(
      path.join(rC.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-c2bad', targetHead: rC.c2, version: '0.2.0' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(rC.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job-r17rb',
        restartToken: 'tok-r17rb',
        fromBootId: 'boot-c1',
        expectedBranch: 'main',
        prevHead: rC.c1,
        targetHead: rC.c2,
        releaseDirName: 'rel-c2bad',
        prevRelease: null,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // Advance checkout `main` to C2 BEFORE candidate crashes (exact R17-01 scenario 3)!
    await rC.git(['merge', '--ff-only', rC.c2]);
    assert.equal((await rC.git(['rev-parse', 'HEAD'])).stdout.trim(), rC.c2);

    const coordC = await new Promise<{ code: number | null }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', helperScript],
        {
          cwd: rC.dir,
          env: {
            ...process.env,
            AGY_RESTART_OLD_PID: '0',
            AGY_RESTART_PORT: String(freePort),
            AGY_RESTART_PROBE_HOST: '127.0.0.1',
            AGY_RESTART_ENTRY: path.join(rC.dir, 'dist', 'server', 'server', 'index.js'),
            AGY_RESTART_CWD: rC.dir,
            AGY_RESTART_ARGV_JSON: '[]',
            AGY_RESTART_JOB_ID: 'job-r17rb',
            AGY_RESTART_TOKEN: 'tok-r17rb',
            AGY_RESTART_TARGET_HEAD: rC.c2,
            AGY_RESTART_WAIT_OLD_MS: '200',
            AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
            AGY_RESTART_READY_TIMEOUT_MS: '5000',
          },
          timeout: 15_000,
          windowsHide: true,
        },
        (err) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code });
        }
      );
    });
    assert.notEqual(coordC.code, 0);
    if (await fs.access(rbPidFile).then(() => true).catch(() => false)) {
      const pid = Number((await fs.readFile(rbPidFile, 'utf8')).trim());
      if (pid) pidsToKill.push(pid);
    }
    // Coordinator accepted base C1 ready receipt despite checkout being at C2, cleared failed release & pending marker!
    assert.equal(await fs.access(path.join(rC.dir, ACTIVE_RELEASE_POINTER_FILE)).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(badRelDir).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(rC.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);
    assert.equal((await rC.git(['rev-parse', 'HEAD'])).stdout.trim(), rC.c2);

    // --- R17-02: Symlink isolation guard rejects absolute/escaping/dangling/junction links and falls back to independent `npm ci` ---
    // 2A: Pure cross-platform symlink target classifier (POSIX & Windows)
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        '/app/node_modules/.bin/vite',
        '../vite/bin/vite.js',
        '/app/node_modules',
        '/app/node_modules/vite/bin/vite.js',
        'linux'
      ).safe,
      true
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        'D:\\app\\node_modules\\.bin\\vite',
        '..\\vite\\bin\\vite.js',
        'D:\\app\\node_modules',
        'D:\\app\\node_modules\\vite\\bin\\vite.js',
        'win32'
      ).safe,
      true
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        '/app/node_modules/abs-pkg',
        '/app/node_modules/real-pkg',
        '/app/node_modules',
        '/app/node_modules/real-pkg',
        'linux'
      ).safe,
      false
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        'D:\\app\\node_modules\\abs-pkg',
        'D:\\app\\node_modules\\real-pkg',
        'D:\\app\\node_modules',
        'D:\\app\\node_modules\\real-pkg',
        'win32'
      ).safe,
      false
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        'D:\\app\\node_modules\\unc-pkg',
        '\\\\server\\share\\pkg',
        'D:\\app\\node_modules',
        '\\\\server\\share\\pkg',
        'win32'
      ).safe,
      false
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        '/app/node_modules/escape-pkg',
        '../../outside-pkg',
        '/app/node_modules',
        '/outside-pkg',
        'linux'
      ).safe,
      false
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        '/app/node_modules/dangling-pkg',
        './missing-target',
        '/app/node_modules',
        null,
        'linux'
      ).safe,
      false
    );
    assert.equal(
      classifyNodeModulesSymlinkTarget(
        '/app/node_modules/chained-pkg',
        './sub/link',
        '/app/node_modules',
        '/outside/secret',
        'linux'
      ).safe,
      false
    );

    // 2B: Real filesystem test with junction/dir-symlink inside active `node_modules` -> falls back to `npm ci` without touching external target!
    const rD = await makeRepo('r1702-symlink-fallback');
    const externalTargetDir = path.join(tmpDir, 'r1702-external-pkg');
    await fs.mkdir(externalTargetDir, { recursive: true });
    await fs.writeFile(path.join(externalTargetDir, 'index.js'), 'export const ext = "original";\n', 'utf8');
    await fs.symlink(
      externalTargetDir,
      path.join(rD.dir, 'node_modules', 'linked-pkg'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const nmCheck = inspectNodeModulesSymlinkIsolation(path.join(rD.dir, 'node_modules'));
    assert.equal(nmCheck.safe, false, 'External junction/symlink inside node_modules must be rejected');

    // Top-level node_modules symlink/junction MUST also be rejected
    const topLinkParent = path.join(tmpDir, 'r1702-top-link');
    await fs.mkdir(topLinkParent, { recursive: true });
    await fs.symlink(
      externalTargetDir,
      path.join(topLinkParent, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    assert.equal(inspectNodeModulesSymlinkIsolation(path.join(topLinkParent, 'node_modules')).safe, false);

    let fallbackNpmCiCalls = 0;
    const fallbackRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('ci')) {
        fallbackNpmCiCalls += 1;
        const stagedDir = opts.cwd || rD.dir;
        await fs.mkdir(path.join(stagedDir, 'node_modules', 'linked-pkg'), { recursive: true });
        await fs.writeFile(path.join(stagedDir, 'node_modules', 'linked-pkg', 'index.js'), 'export const ext = "fresh-ci";\n', 'utf8');
        return { stdout: 'npm ci ok\n', stderr: '' };
      }
      if (args.includes('build')) {
        const stagedDir = opts.cwd || rD.dir;
        // Mutate staged linked-pkg during build to prove external/running target is 100% isolated!
        await fs.writeFile(path.join(stagedDir, 'node_modules', 'linked-pkg', 'index.js'), 'export const ext = "mutated-in-staging";\n', 'utf8');
        await fs.mkdir(path.join(stagedDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(stagedDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(stagedDir, 'dist', 'client', 'index.html'), '<html>r1702</html>', 'utf8');
        await fs.writeFile(path.join(stagedDir, 'dist', 'server', 'server', 'app.js'), 'export const v = 2;\n', 'utf8');
        await fs.writeFile(path.join(stagedDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        const headNow = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: stagedDir, windowsHide: true })).stdout.trim();
        await writeTestBaseBuildInfo(stagedDir, headNow, '0.2.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const svcD = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: rD.dir,
        runtimeRoot: rD.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: fallbackRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r1702-boot-1' }
    );
    await svcD.startWebuiUpdate();
    await waitForUpdateTerminalState(svcD, { label: 'R17-02 symlink npm ci fallback' });
    assert.equal(svcD.getUpdateStatus().state, 'restarting');
    assert.equal(fallbackNpmCiCalls, 1, 'Identical lockfile with unsafe symlink/junction MUST fall back to independent npm ci');
    assert.equal(
      await fs.readFile(path.join(externalTargetDir, 'index.js'), 'utf8'),
      'export const ext = "original";\n',
      'External junction target must remain 100% untouched'
    );

    // 2C: Real file symlink test (runs on POSIX and Windows environments that permit ordinary file symlinks)
    const symNmDir = path.join(tmpDir, 'r1702-file-symlinks', 'node_modules');
    await fs.mkdir(path.join(symNmDir, '.bin'), { recursive: true });
    await fs.mkdir(path.join(symNmDir, 'pkg', 'bin'), { recursive: true });
    const internalTarget = path.join(symNmDir, 'pkg', 'bin', 'cli.js');
    await fs.writeFile(internalTarget, 'console.log("ok");\n', 'utf8');
    let canCreateFileSymlink = true;
    try {
      await fs.symlink(path.join('..', 'pkg', 'bin', 'cli.js'), path.join(symNmDir, '.bin', 'pkg-cli'), 'file');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EACCES') {
        canCreateFileSymlink = false;
      } else {
        throw err;
      }
    }
    if (canCreateFileSymlink) {
      assert.equal(inspectNodeModulesSymlinkIsolation(symNmDir).safe, true, 'Internal relative file symlink must be allowed');
      const extFile = path.join(tmpDir, 'r1702-external-file.js');
      await fs.writeFile(extFile, 'export const secret = 1;\n', 'utf8');
      await fs.symlink(extFile, path.join(symNmDir, 'abs-file-link.js'), 'file');
      assert.equal(inspectNodeModulesSymlinkIsolation(symNmDir).safe, false, 'Absolute file symlink must be rejected');
    }
  } finally {
    for (const pid of pidsToKill) {
      try {
        process.kill(pid);
      } catch {
        // already exited
      }
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          break;
        }
      }
    }
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R18-01 & R18-02: Atomic snapshot build cryptographically binds dist artifacts, invalidates standalone rebuilds, blocks post-hoc stamping, verifies post-npm-ci link boundaries, and strips junctions before git worktree remove', async () => {
  const execFileAsync = promisify(execFile);
  const netMod = await import('node:net');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r18-'));
  const buildScriptSrc = await fs.readFile(path.resolve(process.cwd(), 'scripts', 'build.mjs'), 'utf8');
  const legacyStampScriptSrc = await fs.readFile(path.resolve(process.cwd(), 'scripts', 'write-build-info.mjs'), 'utf8');
  const workspaceNodeModules = path.resolve(process.cwd(), 'node_modules');
  const helperScript = buildDetachedSelfRestartHelperScript();

  try {
    // --- R18-01A: Real `scripts/build.mjs` (real Vite + real tsc + real detached Git snapshot) ---
    const r1Dir = path.join(tmpDir, 'r1801-atomic-build');
    const git1 = (args: string[]) => execFileAsync('git', ['-C', r1Dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(r1Dir, 'client'), { recursive: true });
    await fs.mkdir(path.join(r1Dir, 'server'), { recursive: true });
    await fs.mkdir(path.join(r1Dir, 'shared'), { recursive: true });
    await fs.mkdir(path.join(r1Dir, 'public'), { recursive: true });
    await fs.mkdir(path.join(r1Dir, 'scripts'), { recursive: true });
    await git1(['init', '-b', 'main']).catch(async () => {
      await git1(['init']);
      await git1(['checkout', '-b', 'main']);
    });
    await git1(['config', 'user.email', 'test@example.com']);
    await git1(['config', 'user.name', 'Test User']);
    await fs.writeFile(
      path.join(r1Dir, 'package.json'),
      JSON.stringify({ name: 'agy-webui', version: '0.1.0', type: 'module' }),
      'utf8'
    );
    await fs.writeFile(path.join(r1Dir, '.gitignore'), 'node_modules/\ndist/\n.agy-build-stage-*\n.agy-update-*\n', 'utf8');
    await fs.writeFile(
      path.join(r1Dir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite';",
        "import path from 'node:path';",
        'export default defineConfig({',
        "  root: path.resolve(__dirname, 'client'),",
        "  publicDir: path.resolve(__dirname, 'public'),",
        '  build: {',
        "    outDir: path.resolve(__dirname, 'dist/client'),",
        '    emptyOutDir: true,',
        '    sourcemap: false,',
        '  },',
        '});',
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(r1Dir, 'tsconfig.server.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          rootDir: '.',
          outDir: 'dist/server',
          strict: true,
          skipLibCheck: true,
        },
        include: ['server/**/*.ts', 'shared/**/*.ts'],
      }),
      'utf8'
    );
    await fs.writeFile(path.join(r1Dir, 'client', 'index.html'), '<!doctype html><html><body><h1>C1</h1><script type="module" src="/main.ts"></script></body></html>\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'client', 'main.ts'), 'console.log("C1");\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'shared', 'protocol.ts'), 'export const BUILD_TAG = "C1";\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'server', 'app.ts'), 'import { BUILD_TAG } from "../shared/protocol.js";\nexport const tag = BUILD_TAG;\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'server', 'index.ts'), 'export { tag } from "./app.js";\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'server', 'subagent-observer-handler.mjs'), 'export const fixture = true;\n', 'utf8');
    await fs.writeFile(path.join(r1Dir, 'scripts', 'build.mjs'), buildScriptSrc, 'utf8');
    await fs.writeFile(path.join(r1Dir, 'scripts', 'write-build-info.mjs'), legacyStampScriptSrc, 'utf8');
    await git1(['add', '.']);
    await git1(['commit', '-m', 'c1']);
    const c1 = (await git1(['rev-parse', 'HEAD'])).stdout.trim();

    // Link workspace node_modules strictly for running real Vite + real tsc in this isolated temp repo
    await fs.symlink(
      workspaceNodeModules,
      path.join(r1Dir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    // 1. Real atomic build on clean C1 produces cryptographically verified dist/build-info.json!
    await execFileAsync(process.execPath, [path.join(r1Dir, 'scripts', 'build.mjs')], {
      cwd: r1Dir,
      windowsHide: true,
    });
    const c1Info = readBaseBuildInfoSync(r1Dir);
    assert.equal(c1Info.valid, true, `Expected valid C1 build-info: ${c1Info.reason}`);
    assert.equal(c1Info.head, c1);
    assert.equal(c1Info.dirty, false);
    const savedC1BuildInfoJson = await fs.readFile(path.join(r1Dir, BASE_BUILD_INFO_REL_PATH), 'utf8');

    // 2. Commit C2 and run standalone `build:client` (`scripts/build.mjs client`):
    //    HTML becomes C2 AND dist/build-info.json is immediately invalidated, preserving legacy C1 exit backup!
    await fs.writeFile(path.join(r1Dir, 'client', 'index.html'), '<!doctype html><html><body><h1>C2</h1><script type="module" src="/main.ts"></script></body></html>\n', 'utf8');
    await git1(['add', 'client/index.html']);
    await git1(['commit', '-m', 'c2']);
    const c2 = (await git1(['rev-parse', 'HEAD'])).stdout.trim();

    await execFileAsync(process.execPath, [path.join(r1Dir, 'scripts', 'build.mjs'), 'client'], {
      cwd: r1Dir,
      windowsHide: true,
    });
    const c2Html = await fs.readFile(path.join(r1Dir, 'dist', 'client', 'index.html'), 'utf8');
    assert.ok(c2Html.includes('C2'));
    assert.equal(await fs.access(path.join(r1Dir, BASE_BUILD_INFO_REL_PATH)).then(() => true).catch(() => false), false);
    assert.equal(readBaseBuildInfoSync(r1Dir).valid, false);

    const c1Bak = '.agy-update-bak-r18c1';
    await fs.mkdir(path.join(r1Dir, c1Bak, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(r1Dir, c1Bak, 'dist', 'client', 'index.html'), '<html>keep-c1-bak</html>', 'utf8');
    await fs.writeFile(
      path.join(r1Dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'r18c1',
        fromBootId: 'boot-old',
        expectedBranch: 'main',
        prevHead: c1,
        targetHead: c1,
        backupDirName: c1Bak,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    assert.equal(reportSelfUpdateListening(r1Dir, 'boot-after-partial', {}, { loadedModuleRoot: r1Dir, isDevSource: false }).cleaned, false);
    assert.equal(await fs.access(path.join(r1Dir, c1Bak)).then(() => true).catch(() => false), true);

    // 3. Even if stale C1 `dist/build-info.json` was left behind (e.g., direct `npx vite build` bypassing npm script),
    //    digest verification STILL catches the mismatch and preserves the C1 backup!
    await fs.writeFile(path.join(r1Dir, BASE_BUILD_INFO_REL_PATH), savedC1BuildInfoJson, 'utf8');
    const tamperedInfo = readBaseBuildInfoSync(r1Dir);
    assert.equal(tamperedInfo.exists, true);
    assert.equal(tamperedInfo.valid, false);
    assert.equal(tamperedInfo.head, null);
    assert.match(tamperedInfo.reason || '', /mismatch/);
    assert.equal(reportSelfUpdateListening(r1Dir, 'boot-after-tamper', {}, { loadedModuleRoot: r1Dir, isDevSource: false }).cleaned, false);
    assert.equal(await fs.access(path.join(r1Dir, c1Bak)).then(() => true).catch(() => false), true);

    // 4. Commit C3 and invoke standalone `scripts/write-build-info.mjs` on existing C2/C1 dist:
    //    MUST refuse post-hoc stamping (exit != 0) and leave artifacts untrusted!
    await fs.writeFile(path.join(r1Dir, 'client', 'index.html'), '<!doctype html><html><body><h1>C3</h1><script type="module" src="/main.ts"></script></body></html>\n', 'utf8');
    await git1(['add', 'client/index.html']);
    await git1(['commit', '-m', 'c3']);
    const c3 = (await git1(['rev-parse', 'HEAD'])).stdout.trim();
    const postHocFailed = await execFileAsync(process.execPath, [path.join(r1Dir, 'scripts', 'write-build-info.mjs')], {
      cwd: r1Dir,
      windowsHide: true,
    })
      .then(() => false)
      .catch(() => true);
    assert.equal(postHocFailed, true, 'Standalone post-hoc write-build-info.mjs must fail closed');
    assert.equal(readBaseBuildInfoSync(r1Dir).valid, false);

    // 5. Real atomic build on clean C3 produces valid C3 manifest & verifies cleanly!
    await execFileAsync(process.execPath, [path.join(r1Dir, 'scripts', 'build.mjs')], {
      cwd: r1Dir,
      windowsHide: true,
    });
    const c3Info = readBaseBuildInfoSync(r1Dir);
    assert.equal(c3Info.valid, true);
    assert.equal(c3Info.head, c3);
    assert.equal(c3Info.dirty, false);
    // Clean up backup marker now targeting C3 succeeds ONLY with valid C3 atomic build!
    await fs.writeFile(
      path.join(r1Dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'r18c3',
        fromBootId: 'boot-old',
        expectedBranch: 'main',
        prevHead: c2,
        targetHead: c3,
        backupDirName: c1Bak,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    assert.equal(reportSelfUpdateListening(r1Dir, 'boot-c3', {}, { loadedModuleRoot: r1Dir, isDevSource: false }).cleaned, true);
    assert.equal(await fs.access(path.join(r1Dir, c1Bak)).then(() => true).catch(() => false), false);

    // --- R18-01B: Coordinator rejects tampered dist/ whose client/index.html drifted from build-info.json ---
    const probeSrv = netMod.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    const r1bDir = path.join(tmpDir, 'r1801-coord-digest');
    await fs.mkdir(path.join(r1bDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(r1bDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(r1bDir, 'dist', 'client', 'index.html'), '<html>orig-c1</html>', 'utf8');
    await fs.writeFile(path.join(r1bDir, 'dist', 'server', 'server', 'index.js'), 'process.exit(1);\n', 'utf8');
    await writeTestBaseBuildInfo(r1bDir, c1, '0.1.0', false);
    // Tamper client HTML AFTER manifest stamp!
    await fs.writeFile(path.join(r1bDir, 'dist', 'client', 'index.html'), '<html>tampered-c2</html>', 'utf8');
    const relBad = path.join(r1bDir, RELEASES_DIR_NAME, 'rel-bad');
    await fs.mkdir(path.join(relBad, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(relBad, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(relBad, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(relBad, 'release.json'), JSON.stringify({ head: c2, version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(relBad, 'dist', 'client', 'index.html'), '<html>bad</html>', 'utf8');
    await fs.writeFile(path.join(relBad, 'dist', 'server', 'server', 'app.js'), 'process.exit(1);\n', 'utf8');
    await fs.writeFile(
      path.join(r1bDir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-bad', targetHead: c2, version: '0.2.0' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(r1bDir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job-r18b',
        restartToken: 'tok-r18b',
        fromBootId: 'boot-old',
        expectedBranch: 'main',
        prevHead: c1,
        targetHead: c2,
        releaseDirName: 'rel-bad',
        prevRelease: null,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    const coordB = await new Promise<{ code: number | null }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', helperScript],
        {
          cwd: r1bDir,
          env: {
            ...process.env,
            AGY_RESTART_OLD_PID: '0',
            AGY_RESTART_PORT: String(freePort),
            AGY_RESTART_PROBE_HOST: '127.0.0.1',
            AGY_RESTART_ENTRY: path.join(r1bDir, 'dist', 'server', 'server', 'index.js'),
            AGY_RESTART_CWD: r1bDir,
            AGY_RESTART_ARGV_JSON: '[]',
            AGY_RESTART_JOB_ID: 'job-r18b',
            AGY_RESTART_TOKEN: 'tok-r18b',
            AGY_RESTART_TARGET_HEAD: c2,
            AGY_RESTART_WAIT_OLD_MS: '200',
            AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
            AGY_RESTART_READY_TIMEOUT_MS: '1500',
          },
          timeout: 15_000,
          windowsHide: true,
        },
        (err) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code });
        }
      );
    });
    assert.notEqual(coordB.code, 0);
    // Pointer MUST NOT be removed onto a tampered base dist whose SHA-256 no longer matches build-info.json!
    assert.equal(readActiveReleasePointer(r1bDir)?.releaseDirName, 'rel-bad');

    // --- R18-02A: Real `npm ci` producing an escaping local `file:` link MUST abort BEFORE build,
    //              and real Git 2.25 `git worktree remove --force` MUST NOT delete files in the external target! ---
    const extPkgDir = path.join(tmpDir, 'r1802-external-local-pkg');
    await fs.mkdir(extPkgDir, { recursive: true });
    await fs.writeFile(path.join(extPkgDir, 'package.json'), JSON.stringify({ name: 'local-ext-pkg', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(extPkgDir, 'sentinel.txt'), 'do-not-delete-external-file\n', 'utf8');

    const r2Dir = path.join(tmpDir, 'r1802-npm-ci-link');
    const git2 = (args: string[]) => execFileAsync('git', ['-C', r2Dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(r2Dir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(r2Dir, 'dist', 'server', 'server'), { recursive: true });
    // Mirror the local dep inside `r2Dir` at `../r1802-external-local-pkg` relative to `r2Dir/.agy-update-stage-<jobId>`
    // so REAL `npm ci` inside staging resolves `file:../r1802-external-local-pkg` directly into the running repo!
    const runningRepoTargetDir = path.join(r2Dir, 'r1802-external-local-pkg');
    await fs.mkdir(runningRepoTargetDir, { recursive: true });
    await fs.writeFile(path.join(runningRepoTargetDir, 'package.json'), JSON.stringify({ name: 'local-ext-pkg', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(runningRepoTargetDir, 'sentinel.txt'), 'do-not-delete-running-target\n', 'utf8');
    await git2(['init', '-b', 'main']).catch(async () => {
      await git2(['init']);
      await git2(['checkout', '-b', 'main']);
    });
    await git2(['config', 'user.email', 'test@example.com']);
    await git2(['config', 'user.name', 'Test User']);
    await fs.writeFile(
      path.join(r2Dir, 'package.json'),
      JSON.stringify({
        name: 'agy-webui',
        version: '0.1.0',
        dependencies: { 'local-ext-pkg': 'file:../r1802-external-local-pkg' },
      }),
      'utf8'
    );
    await fs.writeFile(path.join(r2Dir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(r2Dir, 'dist', 'client', 'index.html'), '<html>v1</html>', 'utf8');
    await fs.writeFile(path.join(r2Dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');

    // Run REAL npm install (100% offline local file dep) to produce genuine lockfile + junction in active node_modules!
    const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const hasBundledNpmCli = await fs.access(npmCliJs).then(() => true).catch(() => false);
    if (hasBundledNpmCli) {
      await execFileAsync(process.execPath, [npmCliJs, 'install', '--no-audit', '--no-fund'], {
        cwd: r2Dir,
        windowsHide: true,
      });
    } else {
      await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: r2Dir,
        windowsHide: true,
      });
    }
    assert.equal(
      inspectNodeModulesSymlinkIsolation(path.join(r2Dir, 'node_modules')).safe,
      false,
      'Real npm install of local file: dep should produce an external link/junction'
    );

    await git2(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git2(['commit', '-m', 'v1']);
    const r2c1 = (await git2(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(r2Dir, r2c1, '0.1.0', false);

    await git2(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(r2Dir, 'app.txt'), 'v2\n', 'utf8');
    await git2(['add', 'app.txt']);
    await git2(['commit', '-m', 'v2']);
    const r2c2 = (await git2(['rev-parse', 'HEAD'])).stdout.trim();
    await git2(['update-ref', 'refs/remotes/origin/main', r2c2]);
    await git2(['checkout', 'main']);
    await git2(['branch', '-D', 'remote-tmp']);

    let realNpmCiRan = 0;
    let buildInvokedAfterUnsafeInstall = 0;
    let worktreeRemovedCount = 0;
    let worktreePrunedCount = 0;
    const realNpmAndGitRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'remove') worktreeRemovedCount += 1;
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') worktreePrunedCount += 1;
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('ci')) {
        realNpmCiRan += 1;
        // Execute REAL npm ci inside stagingDir!
        const res = await execFileAsync(cmd, [...args, '--no-audit', '--no-fund'], {
          cwd: opts.cwd,
          env: opts.env,
          windowsHide: true,
        });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        buildInvokedAfterUnsafeInstall += 1;
        throw new Error('Build MUST NOT run after post-install symlink boundary violation');
      }
      return { stdout: '', stderr: '' };
    };

    const svcR2 = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r2Dir,
        runtimeRoot: r2Dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: realNpmAndGitRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r1802-boot-1' }
    );

    await svcR2.startWebuiUpdate();
    const r2Job = await waitForUpdateTerminalState(svcR2, { label: 'R18-02 post-npm-ci symlink guard' });
    assert.equal(r2Job.state, 'failed');
    assert.equal(realNpmCiRan, 1, 'Expected real npm ci fallback to execute');
    assert.equal(buildInvokedAfterUnsafeInstall, 0, 'Build must be aborted BEFORE running when npm ci creates escaping link');
    assert.equal(worktreeRemovedCount, 0, 'UpdateService must NEVER hand a mutable directory to git worktree remove --force (R20-02)');
    assert.equal(worktreePrunedCount, 1, 'Real git worktree prune should clean metadata after safe direct removal');
    assert.match(r2Job.error || '', /符号链接边界校验/);
    // CRITICAL R18-02 assertion: BOTH running-repo target AND external sentinel MUST survive real `git worktree remove --force`!
    assert.equal(
      await fs.readFile(path.join(runningRepoTargetDir, 'sentinel.txt'), 'utf8'),
      'do-not-delete-running-target\n',
      'Running repo junction target file MUST survive real git worktree remove --force'
    );
    assert.equal(
      await fs.readFile(path.join(extPkgDir, 'sentinel.txt'), 'utf8'),
      'do-not-delete-external-file\n',
      'External junction target file MUST survive real git worktree remove --force'
    );
    const stagingLeftover = (await fs.readdir(r2Dir)).filter((name) => name.startsWith('.agy-update-stage-'));
    assert.equal(stagingLeftover.length, 0);

    // --- R18-02B: Even if a build script itself creates escaping junctions before failing,
    //              link-first cleanup before real `git worktree remove --force` preserves external files! ---
    const r2bDir = path.join(tmpDir, 'r1802-build-junction-cleanup');
    const git2b = (args: string[]) => execFileAsync('git', ['-C', r2bDir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(r2bDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(r2bDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.mkdir(path.join(r2bDir, 'node_modules'), { recursive: true });
    await git2b(['init', '-b', 'main']).catch(async () => {
      await git2b(['init']);
      await git2b(['checkout', '-b', 'main']);
    });
    await git2b(['config', 'user.email', 'test@example.com']);
    await git2b(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(r2bDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(r2bDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    await fs.writeFile(path.join(r2bDir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(r2bDir, 'dist', 'client', 'index.html'), '<html>v1</html>', 'utf8');
    await fs.writeFile(path.join(r2bDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(r2bDir, 'node_modules', 'clean.txt'), 'ok', 'utf8');
    await git2b(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git2b(['commit', '-m', 'v1']);
    const r2bc1 = (await git2b(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(r2bDir, r2bc1, '0.1.0', false);
    await git2b(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(r2bDir, 'app.txt'), 'v2\n', 'utf8');
    await git2b(['add', 'app.txt']);
    await git2b(['commit', '-m', 'v2']);
    const r2bc2 = (await git2b(['rev-parse', 'HEAD'])).stdout.trim();
    await git2b(['update-ref', 'refs/remotes/origin/main', r2bc2]);
    await git2b(['checkout', 'main']);
    await git2b(['branch', '-D', 'remote-tmp']);

    const rogueBuildRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const stagedDir = opts.cwd || r2bDir;
        await fs.symlink(
          extPkgDir,
          path.join(stagedDir, 'node_modules', 'build-created-link'),
          process.platform === 'win32' ? 'junction' : 'dir'
        );
        await fs.symlink(
          extPkgDir,
          path.join(stagedDir, 'top-level-junction'),
          process.platform === 'win32' ? 'junction' : 'dir'
        );
        throw new Error('simulated build crash after creating junctions');
      }
      return { stdout: '', stderr: '' };
    };
    const svcR2b = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r2bDir,
        runtimeRoot: r2bDir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: rogueBuildRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r1802b-boot-1' }
    );
    await svcR2b.startWebuiUpdate();
    await waitForUpdateTerminalState(svcR2b, { label: 'R18-02 build-phase symlink injection' });
    assert.equal(svcR2b.getUpdateStatus().state, 'failed');
    assert.equal(
      await fs.readFile(path.join(extPkgDir, 'sentinel.txt'), 'utf8'),
      'do-not-delete-external-file\n',
      'External files must remain untouched when failing build leaves junctions behind'
    );

    // --- R18-02C: Direct helper checks (`unlinkAllSymlinksInTreeSync` & `removeDirectoryTreeSafelySync`) ---
    const safeTree = path.join(tmpDir, 'r1802-safe-tree');
    await fs.mkdir(path.join(safeTree, 'nested'), { recursive: true });
    await fs.writeFile(path.join(safeTree, 'nested', 'real.txt'), 'real', 'utf8');
    await fs.symlink(
      extPkgDir,
      path.join(safeTree, 'nested', 'ext-junc'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    assert.equal(unlinkAllSymlinksInTreeSync(safeTree), 1);
    assert.equal(await fs.readFile(path.join(extPkgDir, 'sentinel.txt'), 'utf8'), 'do-not-delete-external-file\n');
    await fs.symlink(
      extPkgDir,
      path.join(safeTree, 'ext-junc-2'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    removeDirectoryTreeSafelySync(safeTree);
    assert.equal(await fs.access(safeTree).then(() => true).catch(() => false), false);
    assert.equal(await fs.readFile(path.join(extPkgDir, 'sentinel.txt'), 'utf8'), 'do-not-delete-external-file\n');
  } finally {
    removeDirectoryTreeSafelySync(tmpDir);
  }
});

test('R19-01, R19-02 & R19-03: Inner/outer worktree cleanup strips & verifies links before git worktree remove, failed double-rename preserves old dist backup, and checkout hooks / snapshot mutations cannot produce clean build-info', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r19-'));
  const buildScriptSrc = await fs.readFile(path.resolve(process.cwd(), 'scripts', 'build.mjs'), 'utf8');
  const workspaceNodeModules = path.resolve(process.cwd(), 'node_modules');

  const createMinimalBuildRepo = async (
    name: string,
    opts?: { viteConfigExtra?: string; htmlTag?: string }
  ) => {
    const dir = path.join(tmpDir, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'server'), { recursive: true });
    await fs.mkdir(path.join(dir, 'shared'), { recursive: true });
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'agy-webui', version: '0.1.0', type: 'module' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, '.gitignore'),
      'node_modules/\ndist/\n.agy-build-stage-*\n.agy-build-backup-*\n.agy-update-*\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite';",
        "import path from 'node:path';",
        "import fs from 'node:fs';",
        'export default defineConfig({',
        "  root: path.resolve(__dirname, 'client'),",
        "  publicDir: path.resolve(__dirname, 'public'),",
        opts?.viteConfigExtra ? `  plugins: [${opts.viteConfigExtra}],` : '',
        '  build: {',
        "    outDir: path.resolve(__dirname, 'dist/client'),",
        '    emptyOutDir: true,',
        '    sourcemap: false,',
        '  },',
        '});',
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'tsconfig.server.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          rootDir: '.',
          outDir: 'dist/server',
          strict: true,
          skipLibCheck: true,
        },
        include: ['server/**/*.ts', 'shared/**/*.ts'],
      }),
      'utf8'
    );
    const tag = opts?.htmlTag ?? 'C1';
    await fs.writeFile(
      path.join(dir, 'client', 'index.html'),
      `<!doctype html><html><body><h1>${tag}</h1><script type="module" src="/main.ts"></script></body></html>\n`,
      'utf8'
    );
    await fs.writeFile(path.join(dir, 'client', 'main.ts'), `console.log(${JSON.stringify(tag)});\n`, 'utf8');
    await fs.writeFile(path.join(dir, 'shared', 'protocol.ts'), `export const TAG = ${JSON.stringify(tag)};\n`, 'utf8');
    await fs.writeFile(path.join(dir, 'server', 'app.ts'), 'import { TAG } from "../shared/protocol.js";\nexport const tag = TAG;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'server', 'index.ts'), 'export { tag } from "./app.js";\n', 'utf8');
    await fs.writeFile(path.join(dir, 'server', 'subagent-observer-handler.mjs'), 'export const fixture = true;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'scripts', 'build.mjs'), buildScriptSrc, 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);
    const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await fs.symlink(
      workspaceNodeModules,
      path.join(dir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    return { dir, git, head };
  };

  try {
    // --- R19-01A: Inner build worktree creates a real junction pointing to external sentinel dir, then Vite fails ---
    // scripts/build.mjs MUST strip & verify links BEFORE `git worktree remove --force`, keeping external sentinel 100% intact!
    const innerExtDir = path.join(tmpDir, 'r1901-inner-ext');
    await fs.mkdir(innerExtDir, { recursive: true });
    await fs.writeFile(path.join(innerExtDir, 'sentinel.txt'), 'inner-sentinel-safe\n', 'utf8');

    const linkTypeExpr = process.platform === 'win32' ? "'junction'" : "'dir'";
    const r1a = await createMinimalBuildRepo('r1901-inner-worktree', {
      viteConfigExtra: `{ name: 'inject-junction-and-fail', buildStart() { fs.symlinkSync(${JSON.stringify(innerExtDir)}, path.join(__dirname, 'vite-inner-junction'), ${linkTypeExpr}); throw new Error('simulated vite failure after junction'); } }`,
    });
    const innerBuildFailed = await execFileAsync(process.execPath, [path.join(r1a.dir, 'scripts', 'build.mjs')], {
      cwd: r1a.dir,
      windowsHide: true,
    })
      .then(() => false)
      .catch(() => true);
    assert.equal(innerBuildFailed, true);
    assert.equal(
      await fs.readFile(path.join(innerExtDir, 'sentinel.txt'), 'utf8'),
      'inner-sentinel-safe\n',
      'Inner scripts/build.mjs worktree cleanup MUST NOT traverse junction to delete external sentinel'
    );
    const innerLeftover = (await fs.readdir(r1a.dir)).filter((n) => n.startsWith('.agy-build-stage-'));
    assert.equal(innerLeftover.length, 0);

    // --- R19-01B: Outer UpdateService cleanup gets EACCES when unlinking real npm ci junction ->
    //              MUST skip `git worktree remove --force`, preserve staging dir, report warning, & keep external sentinel intact! ---
    const extPkgDir = path.join(tmpDir, 'r1901-ext-pkg');
    await fs.mkdir(extPkgDir, { recursive: true });
    await fs.writeFile(path.join(extPkgDir, 'package.json'), JSON.stringify({ name: 'local-ext-pkg', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(extPkgDir, 'sentinel.txt'), 'outer-ext-safe\n', 'utf8');

    const r1bDir = path.join(tmpDir, 'r1901-outer-eacces');
    const git1b = (args: string[]) => execFileAsync('git', ['-C', r1bDir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(r1bDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(r1bDir, 'dist', 'server', 'server'), { recursive: true });
    const runningTargetDir = path.join(r1bDir, 'r1901-ext-pkg');
    await fs.mkdir(runningTargetDir, { recursive: true });
    await fs.writeFile(path.join(runningTargetDir, 'package.json'), JSON.stringify({ name: 'local-ext-pkg', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(runningTargetDir, 'sentinel.txt'), 'outer-running-target-safe\n', 'utf8');

    await git1b(['init', '-b', 'main']).catch(async () => {
      await git1b(['init']);
      await git1b(['checkout', '-b', 'main']);
    });
    await git1b(['config', 'user.email', 'test@example.com']);
    await git1b(['config', 'user.name', 'Test User']);
    await fs.writeFile(
      path.join(r1bDir, 'package.json'),
      JSON.stringify({ name: 'agy-webui', version: '0.1.0', dependencies: { 'local-ext-pkg': 'file:../r1901-ext-pkg' } }),
      'utf8'
    );
    await fs.writeFile(path.join(r1bDir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(r1bDir, 'dist', 'client', 'index.html'), '<html>v1</html>', 'utf8');
    await fs.writeFile(path.join(r1bDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');

    const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (await fs.access(npmCliJs).then(() => true).catch(() => false)) {
      await execFileAsync(process.execPath, [npmCliJs, 'install', '--no-audit', '--no-fund'], { cwd: r1bDir, windowsHide: true });
    } else {
      await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], { cwd: r1bDir, windowsHide: true });
    }
    await git1b(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git1b(['commit', '-m', 'v1']);
    const r1bc1 = (await git1b(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(r1bDir, r1bc1, '0.1.0', false);
    await git1b(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(r1bDir, 'app.txt'), 'v2\n', 'utf8');
    await git1b(['add', 'app.txt']);
    await git1b(['commit', '-m', 'v2']);
    const r1bc2 = (await git1b(['rev-parse', 'HEAD'])).stdout.trim();
    await git1b(['update-ref', 'refs/remotes/origin/main', r1bc2]);
    await git1b(['checkout', 'main']);
    await git1b(['branch', '-D', 'remote-tmp']);

    let outerWorktreeRemoveCalls = 0;
    const outerRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'remove') outerWorktreeRemoveCalls += 1;
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('ci')) {
        const res = await execFileAsync(cmd, [...args, '--no-audit', '--no-fund'], { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };

    const origUnlinkSync = fsSync.unlinkSync;
    const origRmdirSync = fsSync.rmdirSync;
    const shouldInjectEacces = (p: fsSync.PathLike) => {
      const s = String(p);
      return s.includes('.agy-update-stage-') && s.endsWith('local-ext-pkg');
    };
    const makeEacces = (op: string, p: fsSync.PathLike) =>
      Object.assign(new Error(`EACCES: injected ${op} failure on ${String(p)}`), { code: 'EACCES' });

    fsSync.unlinkSync = ((p: fsSync.PathLike) => {
      if (shouldInjectEacces(p)) throw makeEacces('unlink', p);
      return origUnlinkSync(p);
    }) as typeof fsSync.unlinkSync;
    fsSync.rmdirSync = ((p: fsSync.PathLike, options?: fsSync.RmDirOptions) => {
      if (shouldInjectEacces(p)) throw makeEacces('rmdir', p);
      return origRmdirSync(p, options);
    }) as typeof fsSync.rmdirSync;

    try {
      const svc1b = new UpdateService(
        {
          host: '127.0.0.1',
          port: 3080,
          agyBin: 'agy',
          agySettingsPath: '/nonexistent',
          projectRoot: r1bDir,
          runtimeRoot: r1bDir,
          childEnv: process.env,
          enableSelfUpdate: true,
          selfUpdateRestartMode: 'exit',
          processPerSession: false,
        } as unknown as ServerConfig,
        { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
        { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
        { hasAnyActiveWork: () => false } as unknown as SessionManager,
        { runCommand: outerRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r1901b-boot-1' }
      );
      await svc1b.startWebuiUpdate();
      const job1b = await waitForUpdateTerminalState(svc1b, { label: 'R19-01 EACCES staging preservation' });
      assert.equal(job1b.state, 'failed');
      assert.equal(outerWorktreeRemoveCalls, 0, 'git worktree remove --force MUST NOT run when link stripping threw EACCES');
      assert.match(job1b.warning || '', /EACCES.*已跳过工作树清理/);
      const preservedStages = (await fs.readdir(r1bDir)).filter((n) => n.startsWith('.agy-update-stage-'));
      assert.equal(preservedStages.length, 1, 'Staging dir must be preserved when link removal failed');
      assert.equal(verifyNoSymlinksRemainSync(path.join(r1bDir, preservedStages[0])).clean, false);
      assert.equal(
        await fs.readFile(path.join(runningTargetDir, 'sentinel.txt'), 'utf8'),
        'outer-running-target-safe\n',
        'Running target sentinel MUST remain untouched when unlink fails with EACCES'
      );
    } finally {
      fsSync.unlinkSync = origUnlinkSync;
      fsSync.rmdirSync = origRmdirSync;
    }

    // --- R19-02: Failed publish rename AND failed restore rename MUST preserve previous dist backup outside stageDir ---
    const r2 = await createMinimalBuildRepo('r1902-double-rename-fail', { htmlTag: 'ORIG-V1' });
    await execFileAsync(process.execPath, [path.join(r2.dir, 'scripts', 'build.mjs')], { cwd: r2.dir, windowsHide: true });
    assert.equal(readBaseBuildInfoSync(r2.dir).valid, true);
    const origDistHtml = await fs.readFile(path.join(r2.dir, 'dist', 'client', 'index.html'), 'utf8');
    assert.ok(origDistHtml.includes('ORIG-V1'));

    const preloadPath = path.join(tmpDir, 'r1902-inject-eperm.cjs');
    await fs.writeFile(
      preloadPath,
      [
        "const fs = require('node:fs');",
        'const origRename = fs.renameSync.bind(fs);',
        'let renameCount = 0;',
        'fs.renameSync = function(oldPath, newPath) {',
        '  renameCount += 1;',
        '  if (renameCount === 2 || renameCount === 3) {',
        "    const err = new Error('EPERM: injected rename failure #' + renameCount);",
        "    err.code = 'EPERM';",
        '    throw err;',
        '  }',
        '  return origRename(oldPath, newPath);',
        '};',
      ].join('\n'),
      'utf8'
    );
    const doubleFailRes = await execFileAsync(
      process.execPath,
      ['--require', preloadPath, path.join(r2.dir, 'scripts', 'build.mjs')],
      { cwd: r2.dir, windowsHide: true }
    )
      .then(() => ({ failed: false, stderr: '' }))
      .catch((err: { stderr?: string }) => ({ failed: true, stderr: String(err.stderr || '') }));
    assert.equal(doubleFailRes.failed, true);
    assert.match(doubleFailRes.stderr, /preserved previous dist backup at .*\.agy-build-backup-/);
    const preservedBackups = (await fs.readdir(r2.dir)).filter((n) => n.startsWith('.agy-build-backup-'));
    assert.equal(preservedBackups.length, 1, 'Previous dist backup MUST survive double rename failure');
    const preservedBackupDir = path.join(r2.dir, preservedBackups[0]);
    const preservedHtml = await fs.readFile(path.join(preservedBackupDir, 'client', 'index.html'), 'utf8');
    assert.equal(preservedHtml, origDistHtml);
    // Restoring the preserved backup back to `dist/` yields a 100% valid SHA-256 verified dist!
    await fs.rename(preservedBackupDir, path.join(r2.dir, 'dist'));
    assert.equal(readBaseBuildInfoSync(r2.dir).valid, true);
    assert.equal(readBaseBuildInfoSync(r2.dir).head, r2.head);

    // --- R19-03: Local `post-checkout` hook is disabled during snapshot build, AND in-build snapshot mutations are rejected ---
    // 3A: Real local `.git/hooks/post-checkout` attempting to mutate client/index.html is disabled by core.hooksPath!
    const r3a = await createMinimalBuildRepo('r1903-hook-disabled', { htmlTag: 'CLEAN-C1' });
    const hookFile = path.join(r3a.dir, '.git', 'hooks', 'post-checkout');
    await fs.writeFile(
      hookFile,
      [
        '#!/bin/sh',
        'printf "<!doctype html><html><body><h1>HOOK-TAMPERED</h1></body></html>\\n" > client/index.html',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 }
    );
    await execFileAsync(process.execPath, [path.join(r3a.dir, 'scripts', 'build.mjs')], {
      cwd: r3a.dir,
      windowsHide: true,
    });
    const built3aHtml = await fs.readFile(path.join(r3a.dir, 'dist', 'client', 'index.html'), 'utf8');
    const builtHandler = await fs.readFile(path.join(r3a.dir, 'dist', 'server', 'server', 'subagent-observer-handler.mjs'), 'utf8');
    assert.equal(builtHandler.replace(/\r\n/g, '\n'), 'export const fixture = true;\n');
    assert.ok(built3aHtml.includes('CLEAN-C1'), 'Local post-checkout hook MUST NOT mutate snapshot build input');
    assert.ok(!built3aHtml.includes('HOOK-TAMPERED'));
    const info3a = readBaseBuildInfoSync(r3a.dir);
    assert.equal(info3a.valid, true);
    assert.equal(info3a.head, r3a.head);
    assert.equal(info3a.dirty, false);
    await fs.unlink(path.join(r3a.dir, 'server', 'subagent-observer-handler.mjs'));
    const missingHandler = await execFileAsync(process.execPath, [path.join(r3a.dir, 'scripts', 'build.mjs'), 'server'], {
      cwd: r3a.dir,
      windowsHide: true,
    }).then(() => ({ failed: false, stderr: '' }))
      .catch((err: { stderr?: string }) => ({ failed: true, stderr: String(err.stderr || '') }));
    assert.equal(missingHandler.failed, true);
    assert.match(missingHandler.stderr, /subagent-observer-handler\.mjs/);

    // 3B: Even if a build plugin mutates a tracked file inside the snapshot worktree mid-build,
    //     post-build `verifyCleanSnapshotWorktree` refuses to stamp a clean commit identity!
    const r3b = await createMinimalBuildRepo('r1903-snapshot-mutated', {
      htmlTag: 'CLEAN-C1',
      viteConfigExtra: `{ name: 'mutate-snapshot-file', buildStart() { fs.writeFileSync(path.join(__dirname, 'client', 'index.html'), '<!doctype html><html><body><h1>PLUGIN-TAMPERED</h1></body></html>\\n', 'utf8'); } }`,
    });
    const mutatedBuildRes = await execFileAsync(process.execPath, [path.join(r3b.dir, 'scripts', 'build.mjs')], {
      cwd: r3b.dir,
      windowsHide: true,
    })
      .then(() => ({ failed: false, stderr: '' }))
      .catch((err: { stderr?: string }) => ({ failed: true, stderr: String(err.stderr || '') }));
    assert.equal(mutatedBuildRes.failed, true, 'Mutated snapshot worktree MUST fail closed instead of stamping clean identity');
    assert.match(mutatedBuildRes.stderr, /Snapshot worktree inputs modified after build/);
    assert.equal(readBaseBuildInfoSync(r3b.dir).valid, false);
  } finally {
    removeDirectoryTreeSafelySync(tmpDir);
  }
});

test('R20-01, R20-02 & R20-03: Outer self-update disables hooks & enforces clean build-info matching targetHead, both layers remove worktrees directly without git worktree remove --force, and occupied dist preserves backup accurately', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r20-'));
  const buildScriptSrc = await fs.readFile(path.resolve(process.cwd(), 'scripts', 'build.mjs'), 'utf8');
  const workspaceNodeModules = path.resolve(process.cwd(), 'node_modules');

  // Place workspace node_modules junction ONE level ABOVE test repos so Vite + tsc resolve cleanly
  // via parent lookup without creating `node_modules/` inside repoRoot or requiring `npm ci`!
  const hostedParent = path.join(tmpDir, 'hosted');
  await fs.mkdir(hostedParent, { recursive: true });
  await fs.symlink(
    workspaceNodeModules,
    path.join(hostedParent, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const createHostedRepo = async (name: string) => {
    const dir = path.join(hostedParent, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'server'), { recursive: true });
    await fs.mkdir(path.join(dir, 'shared'), { recursive: true });
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'agy-webui', version: '0.1.0', type: 'module', scripts: { build: 'node scripts/build.mjs' } }),
      'utf8'
    );
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    await fs.writeFile(
      path.join(dir, '.gitignore'),
      'node_modules/\ndist/\n.agy-build-stage-*\n.agy-build-backup-*\n.agy-update-*\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite';",
        "import path from 'node:path';",
        'export default defineConfig({',
        "  root: path.resolve(__dirname, 'client'),",
        "  publicDir: path.resolve(__dirname, 'public'),",
        '  build: {',
        "    outDir: path.resolve(__dirname, 'dist/client'),",
        '    emptyOutDir: true,',
        '    sourcemap: false,',
        '  },',
        '});',
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'tsconfig.server.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          rootDir: '.',
          outDir: 'dist/server',
          strict: true,
          skipLibCheck: true,
        },
        include: ['server/**/*.ts', 'shared/**/*.ts'],
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'client', 'index.html'),
      '<!doctype html><html><body><h1>V1-CLEAN</h1><script type="module" src="/main.ts"></script></body></html>\n',
      'utf8'
    );
    await fs.writeFile(path.join(dir, 'client', 'main.ts'), 'console.log("V1");\n', 'utf8');
    await fs.writeFile(path.join(dir, 'shared', 'protocol.ts'), 'export const TAG = "V1";\n', 'utf8');
    await fs.writeFile(
      path.join(dir, 'server', 'app.ts'),
      'if (process.argv.includes("--self-check")) { console.log("AGY_SELF_CHECK_OK 0.1.0"); process.exit(0); }\nexport const tag = "V1";\n',
      'utf8'
    );
    await fs.writeFile(path.join(dir, 'server', 'index.ts'), 'export { tag } from "./app.js";\n', 'utf8');
    await fs.writeFile(path.join(dir, 'server', 'subagent-observer-handler.mjs'), 'export const fixture = true;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'scripts', 'build.mjs'), buildScriptSrc, 'utf8');
    await git(['add', '.']);
    await git(['commit', '-m', 'v1']);
    const c1 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    // Build clean C1 base dist with real scripts/build.mjs!
    await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build.mjs')], { cwd: dir, windowsHide: true });

    await git(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'agy-webui', version: '0.2.0', type: 'module', scripts: { build: 'node scripts/build.mjs' } }),
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'client', 'index.html'),
      '<!doctype html><html><body><h1>V2-CLEAN</h1><script type="module" src="/main.ts"></script></body></html>\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(dir, 'server', 'app.ts'),
      'if (process.argv.includes("--self-check")) { console.log("AGY_SELF_CHECK_OK 0.2.0"); process.exit(0); }\nexport const tag = "V2";\n',
      'utf8'
    );
    await git(['add', 'package.json', 'client/index.html', 'server/app.ts']);
    await git(['commit', '-m', 'v2']);
    const c2 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await git(['update-ref', 'refs/remotes/origin/main', c2]);
    await git(['checkout', 'main']);
    await git(['branch', '-D', 'remote-tmp']);
    return { dir, git, c1, c2 };
  };

  try {
    // --- R20-01A: Outer `UpdateService` worktree disables local post-checkout hook & builds genuine clean C2 ---
    const r1a = await createHostedRepo('r2001-outer-hook-disabled');
    await fs.writeFile(
      path.join(r1a.dir, '.git', 'hooks', 'post-checkout'),
      [
        '#!/bin/sh',
        'printf "<!doctype html><html><body><h1>OUTER-HOOK-TAMPERED</h1></body></html>\\n" > client/index.html',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 }
    );

    let r1aWorktreeRemoveCalls = 0;
    let r1aWorktreePruneCalls = 0;
    const realEndToEndRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'remove') r1aWorktreeRemoveCalls += 1;
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') r1aWorktreePruneCalls += 1;
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        // Execute REAL `scripts/build.mjs` inside stagingDir with the env passed by UpdateService (`AGY_BUILD_REQUIRE_CLEAN=1`)!
        const res = await execFileAsync(process.execPath, [path.join(opts.cwd || r1a.dir, 'scripts', 'build.mjs')], {
          cwd: opts.cwd,
          env: opts.env,
          windowsHide: true,
        });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (cmd === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        const res = await execFileAsync(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };

    const svc1a = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r1a.dir,
        runtimeRoot: r1a.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: realEndToEndRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r2001a-boot-1' }
    );
    await svc1a.startWebuiUpdate();
    const job1a = await waitForUpdateTerminalState(svc1a, { label: 'R20-01 outer hook bypass & clean build' });
    assert.equal(job1a.state, 'restarting', `Expected clean release update: ${job1a.error || job1a.output}`);
    assert.equal(r1aWorktreeRemoveCalls, 0, 'Outer UpdateService must NEVER call git worktree remove --force');
    assert.equal(r1aWorktreePruneCalls, 1, 'Outer UpdateService must prune metadata via git worktree prune');
    const ptr1a = readActiveReleasePointer(r1a.dir);
    assert.ok(ptr1a);
    assert.equal(ptr1a.targetHead, r1a.c2);
    const rel1aDir = path.join(r1a.dir, RELEASES_DIR_NAME, ptr1a.releaseDirName);
    const rel1aHtml = await fs.readFile(path.join(rel1aDir, 'dist', 'client', 'index.html'), 'utf8');
    assert.ok(rel1aHtml.includes('V2-CLEAN'), 'Release HTML must match genuine C2, not hook mutation');
    assert.ok(!rel1aHtml.includes('OUTER-HOOK-TAMPERED'));
    const rel1aInfo = readBaseBuildInfoSync(rel1aDir);
    assert.equal(rel1aInfo.valid, true);
    assert.equal(rel1aInfo.head, r1a.c2);
    assert.equal(rel1aInfo.dirty, false);
    // Zero stale worktrees left in `git worktree list`
    const wtList1a = (await r1a.git(['worktree', 'list', '--porcelain'])).stdout;
    assert.equal(wtList1a.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);

    // --- R20-01B: Candidate build producing `dirty: true` (or wrong HEAD) dist/build-info.json MUST be rejected 409 before switching pointer! ---
    const r1b = await createHostedRepo('r2001-reject-dirty-candidate');
    const dirtyCandidateRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const cwdDir = opts.cwd || r1b.dir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>dirty-tampered</html>', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'app.js'), 'export const v = 2;\n', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        // Deliberately write `dirty: true` manifest just like a dirty candidate build!
        await writeTestBaseBuildInfo(cwdDir, r1b.c2, '0.2.0', true);
        return { stdout: 'dirty built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const svc1b = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r1b.dir,
        runtimeRoot: r1b.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: dirtyCandidateRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'r2001b-boot-1' }
    );
    await svc1b.startWebuiUpdate();
    const job1b = await waitForUpdateTerminalState(svc1b, { label: 'R20-01 dirty build-info guard' });
    assert.equal(job1b.state, 'failed');
    assert.match(job1b.error || '', /dist[\\/]build-info\.json.*未通过干净提交校验/);
    assert.equal(readActiveReleasePointer(r1b.dir), null, 'Dirty candidate must NEVER activate pointer');

    // --- R20-02: Concurrent junction injected AFTER link verification still cannot delete external sentinel because
    //             scripts/build.mjs removes worktree directly via lstatSync-guarded remover + `git worktree prune` (zero git worktree remove)! ---
    const r2 = await createHostedRepo('r2002-toctou-cleanup');
    const toctouExtDir = path.join(tmpDir, 'r2002-ext-sentinel');
    await fs.mkdir(toctouExtDir, { recursive: true });
    await fs.writeFile(path.join(toctouExtDir, 'sentinel.txt'), 'toctou-sentinel-safe\n', 'utf8');

    const toctouPreload = path.join(tmpDir, 'r2002-inject-late-junction.cjs');
    const linkTypeLiteral = process.platform === 'win32' ? "'junction'" : "'dir'";
    await fs.writeFile(
      toctouPreload,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const cp = require('node:child_process');",
        'const origExecFileSync = cp.execFileSync.bind(cp);',
        'cp.execFileSync = function(file, args, opts) {',
        "  if (file === 'git' && Array.isArray(args) && args.includes('worktree') && args.includes('remove')) {",
        "    throw new Error('FORBIDDEN: git worktree remove must never be invoked');",
        '  }',
        '  return origExecFileSync(file, args, opts);',
        '};',
        'const origReaddirSync = fs.readdirSync.bind(fs);',
        'let srcReads = 0;',
        'fs.readdirSync = function(p, opts) {',
        '  const res = origReaddirSync(p, opts);',
        "  if (String(p).endsWith(path.sep + 'src') && String(p).includes('.agy-build-stage-')) {",
        '    srcReads += 1;',
        '    // Inject AFTER both unlinkAllSymlinksInTreeSync (read #1) and verifyNoSymlinksRemainSync (read #2)',
        '    // to simulate the exact R20-02 post-verification TOCTOU window!',
        '    if (srcReads === 2) {',
        `      fs.symlinkSync(${JSON.stringify(toctouExtDir)}, path.join(String(p), 'late-concurrent-junction'), ${linkTypeLiteral});`,
        '    }',
        '  }',
        '  return res;',
        '};',
      ].join('\n'),
      'utf8'
    );
    await execFileAsync(
      process.execPath,
      ['--require', toctouPreload, path.join(r2.dir, 'scripts', 'build.mjs')],
      { cwd: r2.dir, windowsHide: true }
    );
    assert.equal(
      await fs.readFile(path.join(toctouExtDir, 'sentinel.txt'), 'utf8'),
      'toctou-sentinel-safe\n',
      'Concurrent junction created during cleanup MUST NOT delete external sentinel'
    );
    const r2WtList = (await r2.git(['worktree', 'list', '--porcelain'])).stdout;
    assert.equal(r2WtList.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);

    // --- R20-03: Concurrent writer recreating `dist` before publish rename MUST NOT falsely report restored,
    //             MUST preserve & report `.agy-build-backup-*`, and MUST leave competitor's `dist` intact! ---
    const r3 = await createHostedRepo('r2003-occupied-dist');
    const origR3Html = await fs.readFile(path.join(r3.dir, 'dist', 'client', 'index.html'), 'utf8');
    assert.ok(origR3Html.includes('V1-CLEAN'));

    const occupiedPreload = path.join(tmpDir, 'r2003-occupy-dist.cjs');
    await fs.writeFile(
      occupiedPreload,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const origRename = fs.renameSync.bind(fs);',
        'let count = 0;',
        'fs.renameSync = function(oldPath, newPath) {',
        '  count += 1;',
        '  if (count === 2) {',
        '    fs.mkdirSync(newPath, { recursive: true });',
        "    fs.writeFileSync(path.join(newPath, 'competitor.txt'), 'from-concurrent-writer\\n', 'utf8');",
        "    const err = new Error('EPERM: dist occupied by concurrent writer');",
        "    err.code = 'EPERM';",
        '    throw err;',
        '  }',
        '  return origRename(oldPath, newPath);',
        '};',
      ].join('\n'),
      'utf8'
    );
    const occupiedRes = await execFileAsync(
      process.execPath,
      ['--require', occupiedPreload, path.join(r3.dir, 'scripts', 'build.mjs')],
      { cwd: r3.dir, windowsHide: true }
    )
      .then(() => ({ failed: false, stderr: '' }))
      .catch((err: { stderr?: string }) => ({ failed: true, stderr: String(err.stderr || '') }));
    assert.equal(occupiedRes.failed, true);
    assert.ok(!occupiedRes.stderr.includes('restored previous dist'), 'Must NOT falsely report restored when dist was occupied');
    assert.match(occupiedRes.stderr, /recreated by another writer/);
    assert.match(occupiedRes.stderr, /Preserved previous dist backup at .*\.agy-build-backup-/);
    assert.equal(
      await fs.readFile(path.join(r3.dir, 'dist', 'competitor.txt'), 'utf8'),
      'from-concurrent-writer\n',
      'Competitor dist directory must stay untouched'
    );
    const r3Backups = (await fs.readdir(r3.dir)).filter((n) => n.startsWith('.agy-build-backup-'));
    assert.equal(r3Backups.length, 1);
    assert.equal(
      await fs.readFile(path.join(r3.dir, r3Backups[0], 'client', 'index.html'), 'utf8'),
      origR3Html
    );

    // --- R21-02: Candidate mutated DURING or AFTER --self-check MUST be rejected before switching active pointer! ---
    const r4 = await createHostedRepo('r2102-post-self-check-tamper');
    const tamperOnSelfCheckRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const res = await execFileAsync(process.execPath, [path.join(opts.cwd || r4.dir, 'scripts', 'build.mjs')], {
          cwd: opts.cwd,
          env: opts.env,
          windowsHide: true,
        });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (cmd === process.execPath && args[0] === '--check') {
        const res = await execFileAsync(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (cmd === process.execPath && args.includes('--self-check')) {
        const res = await execFileAsync(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        // Simulate candidate --self-check (or concurrent writer) mutating packaged HTML right after self-check passes
        const relDir = opts.cwd!;
        await fs.writeFile(path.join(relDir, 'dist', 'client', 'index.html'), '<html>POST-SELF-CHECK-TAMPERED</html>', 'utf8');
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };
    const svc4 = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r4.dir,
        runtimeRoot: r4.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: tamperOnSelfCheckRunner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: () => {},
        bootId: 'r2102-boot-1',
      }
    );
    await svc4.startWebuiUpdate();
    const job4 = await waitForUpdateTerminalState(svc4, { label: 'R21-02 post-self-check tamper guard' });
    assert.equal(job4.state, 'failed');
    assert.match(job4.error || '', /切换前复核失败/);
    assert.equal(readActiveReleasePointer(r4.dir), null, 'Tampered post-self-check candidate must NEVER activate pointer');
    assert.equal(inspectPendingSelfUpdateMarker(r4.dir).exists, false, 'Aborted swap must clean up owned pending marker');
  } finally {
    removeDirectoryTreeSafelySync(tmpDir);
  }
});
