import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { AcpClient } from '../server/acp-client.js';
import { AuthService } from '../server/auth.js';
import type { CliBridge } from '../server/cli-bridge.js';
import type { ServerConfig } from '../server/config.js';
import { createApiRouter } from '../server/routes.js';
import type { SessionManager } from '../server/session-manager.js';
import {
  ACTIVE_RELEASE_POINTER_FILE,
  buildDetachedSelfRestartHelperScript,
  cleanupCompletedSelfUpdateBackups,
  inspectActiveReleasePointer,
  inspectPendingSelfUpdateMarker,
  PENDING_UPDATE_MARKER_FILE,
  readActiveReleaseHeadSync,
  readActiveReleasePointer,
  RELEASES_DIR_NAME,
  reportSelfUpdateListening,
  resolveProcessReleaseIdentity,
  SELF_UPDATE_PROTOCOL_VERSION,
  UpdateService,
  type CommandRunner,
} from '../server/update-service.js';
import type { WorkspaceService } from '../server/workspace-service.js';
import { waitForUpdateTerminalState, writeTestBaseBuildInfo } from './helpers.js';

test('R11-02 & R11-03: Detached self-restart helper rejects rogue TCP listeners, rolls back isolated release pointer without touching Git, guards ownership, and verifies recovered server before cleanup', async () => {
  const execFileAsync = promisify(execFile);
  const netMod = await import('node:net');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1102-'));
  const helperScript = buildDetachedSelfRestartHelperScript();

  const runHelper = (env: NodeJS.ProcessEnv) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', helperScript],
        { cwd: env.AGY_RESTART_CWD, env, timeout: 15_000, windowsHide: true },
        (err, _stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code, stderr: String(stderr || '') });
        }
      );
    });

  const setupRepo = async (name: string) => {
    const dir = path.join(tmpDir, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8');
    await git(['add', 'app.txt']);
    await git(['commit', '-m', 'v1']);
    const prevHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(dir, 'app.txt'), 'v2\n', 'utf8');
    await git(['add', 'app.txt']);
    await git(['commit', '-m', 'v2']);
    const targetHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    return { dir, git, prevHead, targetHead };
  };

  const writeReleaseDir = async (
    repoDir: string,
    releaseDirName: string,
    head: string,
    html: string,
    serverCode: string
  ) => {
    const relDir = path.join(repoDir, RELEASES_DIR_NAME, releaseDirName);
    await fs.mkdir(path.join(relDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(relDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(relDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(relDir, 'release.json'), JSON.stringify({ head }), 'utf8');
    await fs.writeFile(path.join(relDir, 'dist', 'client', 'index.html'), html, 'utf8');
    await fs.writeFile(path.join(relDir, 'dist', 'server', 'server', 'app.js'), serverCode, 'utf8');
    return relDir;
  };

  // Tiny CJS dispatcher stub mimicking production `server/index.js` launcher for helper tests
  const writeStubLauncher = async (repoDir: string, baseCode: string) => {
    await fs.writeFile(path.join(repoDir, 'dist', 'server', 'server', 'app.js'), baseCode, 'utf8');
    const launcher = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const ptrPath = path.join(process.cwd(), ${JSON.stringify(ACTIVE_RELEASE_POINTER_FILE)});`,
      'if (fs.existsSync(ptrPath)) {',
      "  const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));",
      "  process.env.AGY_WEBUI_RELEASE_ACTIVE = '1';",
      '  process.env.AGY_WEBUI_RELEASE_HEAD = ptr.targetHead;',
      '  process.env.AGY_WEBUI_RELEASE_DIR_NAME = ptr.releaseDirName;',
      `  process.env.AGY_WEBUI_RUNTIME_ROOT = path.join(process.cwd(), ${JSON.stringify(RELEASES_DIR_NAME)}, ptr.releaseDirName);`,
      "  require(path.join(process.env.AGY_WEBUI_RUNTIME_ROOT, 'dist', 'server', 'server', 'app.js'));",
      '} else {',
      "  require(path.join(process.cwd(), 'dist', 'server', 'server', 'app.js'));",
      '}',
    ].join('\n');
    await fs.writeFile(path.join(repoDir, 'dist', 'server', 'server', 'index.js'), launcher, 'utf8');
  };

  let rogueServer: import('node:net').Server | null = null;
  let recoveredPidToKill: number | null = null;

  try {
    // Case 1 (R11-03): Rogue TCP listener on target port while crashing release candidate exits -> MUST NOT exit 0!
    rogueServer = netMod.createServer((sock) => sock.end());
    await new Promise<void>((resolve) => rogueServer!.listen(0, '127.0.0.1', () => resolve()));
    const roguePort = (rogueServer.address() as { port: number }).port;

    const repo1 = await setupRepo('rogue');
    const rel1 = 'rel-job1';
    await fs.writeFile(path.join(repo1.dir, 'dist', 'client', 'index.html'), '<html>old-base</html>', 'utf8');
    await writeStubLauncher(repo1.dir, 'process.exit(1);\n');
    await writeTestBaseBuildInfo(repo1.dir, repo1.prevHead, '0.1.0');
    await writeReleaseDir(repo1.dir, rel1, repo1.targetHead, '<html>new-broken</html>', 'process.exit(1);\n');
    await fs.writeFile(
      path.join(repo1.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: rel1, targetHead: repo1.targetHead }),
      'utf8'
    );
    await fs.writeFile(
      path.join(repo1.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job1',
        restartToken: 'tok1',
        fromBootId: 'old-boot',
        expectedBranch: 'main',
        prevHead: repo1.prevHead,
        targetHead: repo1.targetHead,
        releaseDirName: rel1,
        prevRelease: null,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const r1 = await runHelper({
      ...process.env,
      AGY_RESTART_OLD_PID: '0',
      AGY_RESTART_PORT: String(roguePort),
      AGY_RESTART_PROBE_HOST: '127.0.0.1',
      AGY_RESTART_ENTRY: path.join(repo1.dir, 'dist', 'server', 'server', 'index.js'),
      AGY_RESTART_CWD: repo1.dir,
      AGY_RESTART_ARGV_JSON: '[]',
      AGY_RESTART_JOB_ID: 'job1',
      AGY_RESTART_TOKEN: 'tok1',
      AGY_RESTART_TARGET_HEAD: repo1.targetHead,
      AGY_RESTART_WAIT_OLD_MS: '200',
      AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
      AGY_RESTART_READY_TIMEOUT_MS: '1200',
    });
    assert.notEqual(r1.code, 0, 'Helper must reject rogue TCP listener when candidate exited');
    // Active release pointer rolled back (removed -> base checkout), and failed release + marker stayed for inspection
    assert.equal(await fs.access(path.join(repo1.dir, ACTIVE_RELEASE_POINTER_FILE)).then(() => true).catch(() => false), false);
    assert.ok(await fs.access(path.join(repo1.dir, RELEASES_DIR_NAME, rel1)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(repo1.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Case 2 (R11-02 + R15-01): Pointer owned by a DIFFERENT release -> MUST abort rollback & leave pointer/Git untouched!
    const repo2 = await setupRepo('ownership-guard');
    await fs.writeFile(path.join(repo2.dir, 'app.txt'), 'user-dirty-edit\n', 'utf8');
    await fs.writeFile(path.join(repo2.dir, 'dist', 'client', 'index.html'), '<html>base</html>', 'utf8');
    await writeStubLauncher(repo2.dir, 'process.exit(1);\n');
    await writeReleaseDir(repo2.dir, 'rel-job2', repo2.targetHead, '<html>job2</html>', 'process.exit(1);\n');
    await writeReleaseDir(repo2.dir, 'rel-other', repo2.prevHead, '<html>other</html>', 'process.exit(1);\n');
    // Pointer was already moved to rel-other by another task -> job2 must NOT touch it!
    await fs.writeFile(
      path.join(repo2.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-other', targetHead: repo2.prevHead }),
      'utf8'
    );
    await fs.writeFile(
      path.join(repo2.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job2',
        restartToken: 'tok2',
        fromBootId: 'old-boot',
        expectedBranch: 'main',
        prevHead: repo2.prevHead,
        targetHead: repo2.targetHead,
        releaseDirName: 'rel-job2',
        prevRelease: null,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const r2 = await runHelper({
      ...process.env,
      AGY_RESTART_OLD_PID: '0',
      AGY_RESTART_PORT: '1',
      AGY_RESTART_PROBE_HOST: '127.0.0.1',
      AGY_RESTART_ENTRY: path.join(repo2.dir, 'dist', 'server', 'server', 'index.js'),
      AGY_RESTART_CWD: repo2.dir,
      AGY_RESTART_ARGV_JSON: '[]',
      AGY_RESTART_JOB_ID: 'job2',
      AGY_RESTART_TOKEN: 'tok2',
      AGY_RESTART_TARGET_HEAD: repo2.targetHead,
      AGY_RESTART_WAIT_OLD_MS: '200',
      AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
      AGY_RESTART_READY_TIMEOUT_MS: '1000',
    });
    assert.notEqual(r2.code, 0);
    assert.equal(readActiveReleasePointer(repo2.dir)?.releaseDirName, 'rel-other');
    assert.equal((await repo2.git(['rev-parse', 'HEAD'])).stdout.trim(), repo2.targetHead);
    assert.equal(await fs.readFile(path.join(repo2.dir, 'app.txt'), 'utf8'), 'user-dirty-edit\n');
    assert.ok(await fs.access(path.join(repo2.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Case 3 (R11-02 + R11-03 + R15-02): Clean pointer rollback (rel-job4 -> rel-prev4) while repoRoot has user dirty edits & parallel commit!
    // Recovered previous release binds port & emits verified ready receipt -> cleans ONLY failed rel-job4 & marker, NEVER touches user's Git!
    const probeSrv = netMod.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    const repo4 = await setupRepo('clean-recover');
    // Add a user commit AND dirty edit in repoRoot to prove rollback NEVER mutates user's Git checkout!
    await fs.writeFile(path.join(repo4.dir, 'user-work.txt'), 'user-commit\n', 'utf8');
    await repo4.git(['add', 'user-work.txt']);
    await repo4.git(['commit', '-m', 'user parallel commit']);
    const userHead = (await repo4.git(['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(repo4.dir, 'app.txt'), 'user-uncommitted-edit\n', 'utf8');

    const pidFile = path.join(repo4.dir, 'recovered.pid');
    const workingOldServer = [
      "const fs = require('node:fs');",
      "const net = require('node:net');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
      'const srv = net.createServer((s) => s.end());',
      `srv.listen(${freePort}, '127.0.0.1', () => {`,
      '  fs.writeFileSync(process.env.AGY_SELF_UPDATE_READY_FILE, JSON.stringify({',
      '    jobId: process.env.AGY_SELF_UPDATE_JOB_ID,',
      '    restartToken: process.env.AGY_SELF_UPDATE_TOKEN,',
      '    targetHead: process.env.AGY_WEBUI_RELEASE_HEAD,',
      "    releaseMode: 'release',",
      '    releaseDirName: process.env.AGY_WEBUI_RELEASE_DIR_NAME,',
      '    pid: process.pid,',
      '    listening: true,',
      '  }));',
      '});',
      'setTimeout(() => process.exit(0), 10000).unref();',
    ].join('\n');
    await fs.writeFile(path.join(repo4.dir, 'dist', 'client', 'index.html'), '<html>base</html>', 'utf8');
    await writeStubLauncher(repo4.dir, 'process.exit(1);\n');
    await writeTestBaseBuildInfo(repo4.dir, repo4.prevHead, '0.1.0');
    const prevRelDir = await writeReleaseDir(repo4.dir, 'rel-prev4', repo4.prevHead, '<html>old-working</html>', workingOldServer);
    const failedRelDir = await writeReleaseDir(repo4.dir, 'rel-job4', repo4.targetHead, '<html>broken-new</html>', 'process.exit(1);\n');
    await fs.writeFile(
      path.join(repo4.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-job4', targetHead: repo4.targetHead }),
      'utf8'
    );
    await fs.writeFile(
      path.join(repo4.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job4',
        restartToken: 'tok4',
        fromBootId: 'old-boot',
        expectedBranch: 'main',
        prevHead: repo4.prevHead,
        targetHead: repo4.targetHead,
        releaseDirName: 'rel-job4',
        prevRelease: { releaseDirName: 'rel-prev4', targetHead: repo4.prevHead },
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const r4 = await runHelper({
      ...process.env,
      AGY_RESTART_OLD_PID: '0',
      AGY_RESTART_PORT: String(freePort),
      AGY_RESTART_PROBE_HOST: '127.0.0.1',
      AGY_RESTART_ENTRY: path.join(repo4.dir, 'dist', 'server', 'server', 'index.js'),
      AGY_RESTART_CWD: repo4.dir,
      AGY_RESTART_ARGV_JSON: '[]',
      AGY_RESTART_JOB_ID: 'job4',
      AGY_RESTART_TOKEN: 'tok4',
      AGY_RESTART_TARGET_HEAD: repo4.targetHead,
      AGY_RESTART_WAIT_OLD_MS: '200',
      AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
      AGY_RESTART_READY_TIMEOUT_MS: '5000',
    });
    assert.notEqual(r4.code, 0);
    if (await fs.access(pidFile).then(() => true).catch(() => false)) {
      recoveredPidToKill = Number((await fs.readFile(pidFile, 'utf8')).trim()) || null;
    }
    // Pointer rolled back to rel-prev4, failed rel-job4 + marker cleaned, user's Git commit & dirty edit 100% untouched!
    assert.equal(readActiveReleasePointer(repo4.dir)?.releaseDirName, 'rel-prev4');
    assert.equal((await repo4.git(['rev-parse', 'HEAD'])).stdout.trim(), userHead);
    assert.equal(await fs.readFile(path.join(repo4.dir, 'app.txt'), 'utf8'), 'user-uncommitted-edit\n');
    assert.equal(await fs.access(prevRelDir).then(() => true).catch(() => false), true);
    assert.equal(await fs.access(failedRelDir).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(repo4.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    // Also verify cleanupCompletedSelfUpdateBackups enforces spawn restartToken match (R11-03)
    const bak5 = '.agy-update-bak-job5';
    await fs.mkdir(path.join(repo4.dir, bak5), { recursive: true });
    await fs.writeFile(
      path.join(repo4.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'job5',
        restartToken: 'tok5',
        fromBootId: 'boot-a',
        expectedBranch: 'main',
        prevHead: repo4.prevHead,
        targetHead: repo4.prevHead,
        backupDirName: bak5,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    assert.equal(
      cleanupCompletedSelfUpdateBackups(repo4.dir, {
        currentBootId: 'boot-b',
        currentHead: repo4.prevHead,
        expectedJobId: 'job5',
        expectedRestartToken: 'wrong-token',
      }).cleaned,
      false
    );
    assert.equal(
      cleanupCompletedSelfUpdateBackups(repo4.dir, {
        currentBootId: 'boot-b',
        currentHead: repo4.prevHead,
        expectedJobId: 'job5',
        expectedRestartToken: 'tok5',
      }).cleaned,
      false,
      'spawn markers MUST NOT be auto-cleaned without explicit coordinator allowSpawnCleanup (R12-01)'
    );
    assert.equal(
      cleanupCompletedSelfUpdateBackups(repo4.dir, {
        currentBootId: 'boot-b',
        currentHead: repo4.prevHead,
        expectedJobId: 'job5',
        expectedRestartToken: 'tok5',
        allowSpawnCleanup: true,
      }).cleaned,
      true
    );
  } finally {
    if (recoveredPidToKill) {
      try {
        process.kill(recoveredPidToKill);
      } catch {
        // already exited
      }
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(recoveredPidToKill, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          break;
        }
      }
    }
    if (rogueServer) {
      await new Promise<void>((resolve) => rogueServer!.close(() => resolve()));
    }
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R12-01 & R12-02: Candidate preserves spawn backup until coordinator commits readiness; pre-swap branch guard and safe in-process rollback protect concurrent Git changes', async () => {
  const execFileAsync = promisify(execFile);
  const netMod = await import('node:net');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1201-'));
  const helperScript = buildDetachedSelfRestartHelperScript();
  const pidsToKill: number[] = [];

  try {
    // --- R12-01A: Failed ready-receipt write MUST NOT clean up backup/marker ---
    const repo1 = path.join(tmpDir, 'r1201-repo');
    const git1 = (args: string[]) => execFileAsync('git', ['-C', repo1, ...args], { windowsHide: true });
    await fs.mkdir(path.join(repo1, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(repo1, 'dist', 'server', 'server'), { recursive: true });
    await git1(['init', '-b', 'main']).catch(async () => {
      await git1(['init']);
      await git1(['checkout', '-b', 'main']);
    });
    await git1(['config', 'user.email', 'test@example.com']);
    await git1(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repo1, 'app.txt'), 'v1\n', 'utf8');
    await git1(['add', 'app.txt']);
    await git1(['commit', '-m', 'v1']);
    const head1 = (await git1(['rev-parse', 'HEAD'])).stdout.trim();
    await fs.writeFile(path.join(repo1, 'dist', 'client', 'index.html'), '<html>v1</html>', 'utf8');
    await fs.writeFile(path.join(repo1, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await writeTestBaseBuildInfo(repo1, head1, '0.1.0');

    const bak1 = '.agy-update-bak-r12job1';
    await fs.mkdir(path.join(repo1, bak1, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(repo1, bak1, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(
      path.join(repo1, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        jobId: 'r12job1',
        restartToken: 'r12tok1',
        fromBootId: 'old-boot',
        expectedBranch: 'main',
        prevHead: head1,
        targetHead: head1,
        backupDirName: bak1,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // Block ready receipt path by placing a directory at its target filename!
    const blockedReadyFile = path.join(repo1, '.agy-update-ready-r12job1.json');
    await fs.mkdir(blockedReadyFile);
    const failedReport = reportSelfUpdateListening(repo1, 'new-boot', {
      AGY_SELF_UPDATE_JOB_ID: 'r12job1',
      AGY_SELF_UPDATE_TOKEN: 'r12tok1',
      AGY_SELF_UPDATE_READY_FILE: blockedReadyFile,
      AGY_SELF_UPDATE_PROTOCOL_VERSION: String(SELF_UPDATE_PROTOCOL_VERSION),
    });
    assert.equal(failedReport.cleaned, false);
    assert.equal(failedReport.readyReported, false);
    assert.ok(failedReport.readyError);
    assert.ok(await fs.access(path.join(repo1, bak1)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(repo1, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Even when ready receipt write SUCCEEDS in spawn v2 mode, candidate MUST STILL NOT delete backup/marker!
    await fs.rm(blockedReadyFile, { recursive: true, force: true });
    const okReport = reportSelfUpdateListening(repo1, 'new-boot', {
      AGY_SELF_UPDATE_JOB_ID: 'r12job1',
      AGY_SELF_UPDATE_TOKEN: 'r12tok1',
      AGY_SELF_UPDATE_READY_FILE: blockedReadyFile,
      AGY_SELF_UPDATE_PROTOCOL_VERSION: String(SELF_UPDATE_PROTOCOL_VERSION),
    });
    assert.equal(okReport.cleaned, false);
    assert.equal(okReport.readyReported, true);
    assert.ok(await fs.access(blockedReadyFile).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(repo1, bak1)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(repo1, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // --- R12-01B: Coordinator commits backup + marker cleanup ONLY AFTER verifying candidate PID + receipt + TCP ---
    const probeSrv = netMod.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    const candPidFile = path.join(repo1, 'candidate.pid');
    const healthyCandidate = [
      "const fs = require('node:fs');",
      "const net = require('node:net');",
      "const { execFileSync } = require('node:child_process');",
      `fs.writeFileSync(${JSON.stringify(candPidFile)}, String(process.pid), 'utf8');`,
      'const srv = net.createServer((s) => s.end());',
      `srv.listen(${freePort}, '127.0.0.1', () => {`,
      "  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8', windowsHide: true }).trim();",
      '  const target = process.env.AGY_SELF_UPDATE_READY_FILE;',
      '  const tmp = `${target}.${process.pid}.tmp`;',
      '  fs.writeFileSync(tmp, JSON.stringify({',
      '    jobId: process.env.AGY_SELF_UPDATE_JOB_ID,',
      '    restartToken: process.env.AGY_SELF_UPDATE_TOKEN,',
      '    targetHead: head,',
      '    pid: process.pid,',
      '    listening: true,',
      '  }));',
      '  fs.renameSync(tmp, target);',
      '});',
      'setTimeout(() => process.exit(0), 10000).unref();',
    ].join('\n');
    await fs.writeFile(path.join(repo1, 'dist', 'server', 'server', 'index.js'), healthyCandidate, 'utf8');
    await writeTestBaseBuildInfo(repo1, head1, '0.1.0');
    await fs.rm(blockedReadyFile, { force: true });

    const helperRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', helperScript],
        {
          cwd: repo1,
          env: {
            ...process.env,
            AGY_RESTART_OLD_PID: '0',
            AGY_RESTART_PORT: String(freePort),
            AGY_RESTART_PROBE_HOST: '127.0.0.1',
            AGY_RESTART_ENTRY: path.join(repo1, 'dist', 'server', 'server', 'index.js'),
            AGY_RESTART_CWD: repo1,
            AGY_RESTART_ARGV_JSON: '[]',
            AGY_RESTART_JOB_ID: 'r12job1',
            AGY_RESTART_TOKEN: 'r12tok1',
            AGY_RESTART_TARGET_HEAD: head1,
            AGY_RESTART_WAIT_OLD_MS: '200',
            AGY_RESTART_PRE_SPAWN_DELAY_MS: '0',
            AGY_RESTART_READY_TIMEOUT_MS: '5000',
          },
          timeout: 15_000,
          windowsHide: true,
        },
        (err, _stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code, stderr: String(stderr || '') });
        }
      );
    });
    if (await fs.access(candPidFile).then(() => true).catch(() => false)) {
      const pid = Number((await fs.readFile(candPidFile, 'utf8')).trim());
      if (pid) pidsToKill.push(pid);
    }
    assert.equal(helperRes.code, 0, `Coordinator should succeed: ${helperRes.stderr}`);
    assert.equal(await fs.access(path.join(repo1, bak1)).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(repo1, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    const prevH = 'aaa1111222233334444555566667777888899990';
    const targetH = 'bbb2222333344445555666677778888999900001';

    // --- R12-02A: Pre-swap branch switch on same HEAD aborts BEFORE git merge --ff-only ---
    const makeUpdateRoot = async (name: string) => {
      const dir = path.join(tmpDir, name);
      await fs.mkdir(path.join(dir, 'dist', 'client'), { recursive: true });
      await fs.mkdir(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
      await fs.writeFile(path.join(dir, 'package-lock.json'), '{"rev":1}', 'utf8');
      await fs.writeFile(path.join(dir, 'dist', 'client', 'index.html'), '<html>old-v1</html>', 'utf8');
      await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
      await writeTestBaseBuildInfo(dir, prevH, '0.1.0');
      return dir;
    };

    const rootBranch = await makeUpdateRoot('branch-switch');
    let curBranch1 = 'main';
    let mergeCalls1 = 0;
    const branchSwitchRunner: CommandRunner = async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: `${curBranch1}\n`, stderr: '' };
        if (sub === 'symbolic-ref' && args[1] === '-q' && args[2] === 'HEAD') return { stdout: `refs/heads/${curBranch1}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${prevH}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: `${targetH}\n`, stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'merge-base' && args[1] === '--is-ancestor') return { stdout: '', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        if (sub === 'update-ref') {
          mergeCalls1 += 1;
          return { stdout: '', stderr: '' };
        }
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
          const stageDir = args[wtIdx + 3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(path.join(stageDir, 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') {
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || rootBranch;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new-v2</html>', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        await writeTestBaseBuildInfo(cwdDir, targetH, '0.2.0', false);
        // Simulate user switching to another branch pointing at the exact same prevHead mid-build!
        curBranch1 = 'feature/same-commit';
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const updBranch = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: rootBranch,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: branchSwitchRunner, onRestart: () => {} }
    );
    await updBranch.startWebuiUpdate();
    const branchJob = await waitForUpdateTerminalState(updBranch, { label: 'R12-02 branch drift' });
    assert.equal(branchJob.state, 'failed');
    assert.equal(branchJob.rolledBack, true);
    assert.equal(mergeCalls1, 0, 'Pre-swap guard must abort BEFORE git merge --ff-only when branch changed');
    assert.match(branchJob.error || '', /分支已变更/);
    assert.equal(await fs.readFile(path.join(rootBranch, 'dist', 'client', 'index.html'), 'utf8'), '<html>old-v1</html>');

    // --- R12-02B: Unwritable active release pointer fails Stage 2 cleanly -> owned WAL marker & failed release cleaned,
    //              live base checkout & Git HEAD untouched, ZERO git mutations! ---
    const rootParallel = await makeUpdateRoot('parallel-inproc');
    let gitMutCalls2 = 0;
    const parallelRunner: CommandRunner = async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'symbolic-ref' && args[1] === '-q' && args[2] === 'HEAD') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${prevH}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: `${targetH}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short') return { stdout: `${prevH.slice(0, 7)}\n`, stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'merge-base' && args[1] === '--is-ancestor') {
          // Block `.agy-update-current.json` path right before Stage 2 runs so pointer write fails!
          await fs.mkdir(path.join(rootParallel, ACTIVE_RELEASE_POINTER_FILE), { recursive: true });
          return { stdout: '', stderr: '' };
        }
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        if (sub === 'update-ref' || sub === 'read-tree' || sub === 'reset') {
          gitMutCalls2 += 1;
          return { stdout: '', stderr: '' };
        }
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
          const stageDir = args[wtIdx + 3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(path.join(stageDir, 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') {
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || rootParallel;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new-v2</html>', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        await writeTestBaseBuildInfo(cwdDir, targetH, '0.2.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const updParallel = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: rootParallel,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: parallelRunner, onRestart: () => {} }
    );
    await updParallel.startWebuiUpdate();
    const parJob = await waitForUpdateTerminalState(updParallel, { label: 'R12-02 parallel git edit' });
    assert.equal(parJob.state, 'failed');
    assert.equal(parJob.rolledBack, true);
    assert.equal(gitMutCalls2, 0, 'Isolated release model must NEVER invoke git update-ref/read-tree/reset');
    assert.equal(await fs.readFile(path.join(rootParallel, 'dist', 'client', 'index.html'), 'utf8'), '<html>old-v1</html>');
    assert.equal(
      await fs.access(path.join(rootParallel, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false),
      false,
      'Owned WAL marker must be cleaned after pre-switch abort'
    );
    const relEntries = await fs.readdir(path.join(rootParallel, RELEASES_DIR_NAME)).catch(() => []);
    assert.equal(relEntries.length, 0, 'Aborted release directory must be cleaned up');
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

test('R13-01, R13-02 & R13-04: Multi-hop isolated releases track active HEAD without mutating repoRoot Git, prune prior release after boot, and preserve/confirm legacy v0/v1 markers', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1301-'));

  const makeRealRepo = async (name: string) => {
    const dir = path.join(tmpDir, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'client', 'index.html'), '<html>old-v1</html>', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await git(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git(['commit', '-m', 'v1']);
    const prevHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(dir, prevHead, '0.1.0');
    // Create a second commit on `refs/remotes/origin/main` while leaving `main` at prevHead
    await git(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v2\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v2']);
    const targetHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    // Create a third commit for multi-hop C1 -> C2 -> C3 verification
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.3.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v3\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v3']);
    const head3 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await git(['update-ref', 'refs/remotes/origin/main', targetHead]);
    await git(['checkout', 'main']);
    await git(['branch', '-D', 'remote-tmp']);
    return { dir, git, prevHead, targetHead, head3 };
  };

  try {
    // --- R13-01 & R13-02: Multi-hop isolated releases (base C1 -> rel-1 C2 -> rel-2 C3) ---
    const r1 = await makeRealRepo('r1301-multihop');
    const realReleaseRunner: CommandRunner = async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK\n', stderr: '' };
      }
      if (command === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: options.cwd, env: options.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || r1.dir;
        const pkg = JSON.parse(await fs.readFile(path.join(cwdDir, 'package.json'), 'utf8')) as { version: string };
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), `<html>${pkg.version}</html>`, 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'app.js'), `export const v = '${pkg.version}';\n`, 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), `export const v = '${pkg.version}';\n`, 'utf8');
        const headNow = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: cwdDir, windowsHide: true })).stdout.trim();
        await writeTestBaseBuildInfo(cwdDir, headNow, pkg.version, false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const updHop1 = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r1.dir,
        runtimeRoot: r1.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: realReleaseRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {}, bootId: 'hop-boot-1' }
    );
    await updHop1.startWebuiUpdate();
    await waitForUpdateTerminalState(updHop1, { label: 'R13-01 hop1 C1->C2' });
    assert.equal(updHop1.getUpdateStatus().state, 'restarting');
    // Repo Git HEAD remains completely untouched at C1!
    assert.equal((await r1.git(['rev-parse', 'HEAD'])).stdout.trim(), r1.prevHead);
    const ptr1 = readActiveReleasePointer(r1.dir);
    assert.ok(ptr1);
    assert.equal(ptr1.targetHead, r1.targetHead);
    assert.equal(ptr1.version, '0.2.0');
    const rel1Dir = path.join(r1.dir, RELEASES_DIR_NAME, ptr1.releaseDirName);

    // Simulate restarted process booted from rel-1 (C2): reportSelfUpdateListening cleans exit marker!
    const hop1Listen = reportSelfUpdateListening(
      r1.dir,
      'hop-boot-2',
      {
        AGY_WEBUI_RELEASE_ACTIVE: '1',
        AGY_WEBUI_RELEASE_DIR_NAME: ptr1.releaseDirName,
        AGY_WEBUI_RELEASE_HEAD: r1.targetHead,
        AGY_WEBUI_RUNTIME_ROOT: rel1Dir,
      },
      rel1Dir
    );
    assert.equal(hop1Listen.cleaned, true);
    assert.equal(await fs.access(path.join(r1.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    // Running on rel-1 (C2) while repoRoot Git is still at C1 -> checkUpdates compares C2...origin/main -> behindCount === 0!
    const updHop2 = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r1.dir,
        runtimeRoot: rel1Dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: realReleaseRunner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: () => {},
        bootId: 'hop-boot-2',
        runningWebuiVersion: '0.2.0',
        runningReleaseMode: 'release',
        runningReleaseDirName: ptr1.releaseDirName,
        runningReleaseHead: r1.targetHead,
      }
    );
    const checkAtC2 = await updHop2.checkUpdates(true);
    assert.equal(checkAtC2.webui.currentVersion, '0.2.0');
    assert.equal(checkAtC2.webui.behindCount, 0);
    assert.equal(checkAtC2.webui.hasUpdate, false);

    // Now advance origin/main to C3 -> checkUpdates reports behindCount === 1 (ONLY C3), updates rel-1 -> rel-2,
    // preserves rel-1 until rel-2 verifies listening, then prunes rel-1!
    await r1.git(['update-ref', 'refs/remotes/origin/main', r1.head3]);
    const checkAtC3 = await updHop2.checkUpdates(true);
    assert.equal(checkAtC3.webui.behindCount, 1);
    assert.equal(checkAtC3.webui.commits.length, 1);
    assert.equal(checkAtC3.webui.commits[0].subject, 'v3');
    await updHop2.startWebuiUpdate();
    await waitForUpdateTerminalState(updHop2, { label: 'R13-01 hop2 C2->C3' });
    assert.equal(updHop2.getUpdateStatus().state, 'restarting');
    const ptr2 = readActiveReleasePointer(r1.dir);
    assert.ok(ptr2);
    assert.equal(ptr2.targetHead, r1.head3);
    assert.equal(ptr2.version, '0.3.0');
    const rel2Dir = path.join(r1.dir, RELEASES_DIR_NAME, ptr2.releaseDirName);
    // rel-1 MUST still exist until rel-2 confirms listening
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), true);
    const hop2Listen = reportSelfUpdateListening(
      r1.dir,
      'hop-boot-3',
      {
        AGY_WEBUI_RELEASE_ACTIVE: '1',
        AGY_WEBUI_RELEASE_DIR_NAME: ptr2.releaseDirName,
        AGY_WEBUI_RELEASE_HEAD: r1.head3,
        AGY_WEBUI_RUNTIME_ROOT: rel2Dir,
      },
      rel2Dir
    );
    assert.equal(hop2Listen.cleaned, true);
    assert.equal(hop2Listen.backupDirName, ptr1.releaseDirName);
    // After rel-2 verified listening, rel-1 is pruned while rel-2 stays active and repoRoot Git is STILL untouched at C1!
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(rel2Dir).then(() => true).catch(() => false), true);
    assert.equal((await r1.git(['rev-parse', 'HEAD'])).stdout.trim(), r1.prevHead);

    // --- R13-04 / R14-03 / R14-04: Legacy v1 & v0 markers NEVER heuristically auto-delete on readyFile removal;
    //             explicit verified confirmation endpoint (`POST /api/updates/webui/confirm-pending`) checks live HEAD/tree/dist ---
    const r3 = await makeRealRepo('r1304-legacy');
    const legacyBak = '.agy-update-bak-legacy1';
    await fs.mkdir(path.join(r3.dir, legacyBak, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(r3.dir, legacyBak, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    // Write a legacy v1 marker (NO protocolVersion field, has restartToken, targetHead = targetHead)
    await fs.writeFile(
      path.join(r3.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'legacy1',
        restartToken: 'legtok1',
        fromBootId: 'boot-v1',
        expectedBranch: 'main',
        prevHead: r3.prevHead,
        targetHead: r3.targetHead,
        backupDirName: legacyBak,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const markerInfo = inspectPendingSelfUpdateMarker(r3.dir);
    assert.equal(markerInfo.exists, true);
    assert.equal(markerInfo.valid, true);
    assert.equal(markerInfo.protocolVersion, 1);
    assert.equal(markerInfo.backupExists, true);

    // R14-03: Candidate writes readyFile, coordinator removes readyFile on timeout/failure & HEAD is at prevHead (!== targetHead)
    // -> backup & marker MUST stay intact (NEVER heuristically deleted!)
    const legacyReadyFile = path.join(r3.dir, '.agy-update-ready-legacy1.json');
    const legacyRep = reportSelfUpdateListening(r3.dir, 'boot-v2', {
      AGY_SELF_UPDATE_JOB_ID: 'legacy1',
      AGY_SELF_UPDATE_TOKEN: 'legtok1',
      AGY_SELF_UPDATE_READY_FILE: legacyReadyFile,
    });
    assert.equal(legacyRep.cleaned, false);
    assert.equal(legacyRep.readyReported, true);
    await fs.rm(legacyReadyFile, { force: true });
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(await fs.access(path.join(r3.dir, legacyBak)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    const realGitOnlyRunner: CommandRunner = async (command, args, options) => {
      if (command === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: options.cwd, env: options.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };

    const updLegacyBlocked = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r3.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: realGitOnlyRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), bootId: 'boot-v2' }
    );
    // HEAD is still prevHead (!== targetHead) -> canConfirmCleanup MUST be false & confirmPendingWebuiCleanup MUST reject 409!
    const checkMismatch = await updLegacyBlocked.checkUpdates(true);
    assert.ok(checkMismatch.webui.pendingWarning?.includes(legacyBak));
    assert.equal(checkMismatch.webui.canFastForward, false);
    assert.equal(checkMismatch.webui.pendingMarker?.protocolVersion, 1);
    assert.equal(checkMismatch.webui.pendingMarker?.currentHeadMatchesTarget, false);
    assert.equal(checkMismatch.webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => updLegacyBlocked.startWebuiUpdate(), /待处理标记.*协议 v1/);
    await assert.rejects(() => updLegacyBlocked.confirmPendingWebuiCleanup(), /不一致/);

    // R14-04: Direct upgrade from committed ba9a460 baseline (v0 marker: NO protocolVersion, NO restartToken, NO fromBootId;
    //         spawned WITHOUT readyFile/token) -> safely preserved on boot, confirmable via HTTP POST /api/updates/webui/confirm-pending!
    await r3.git(['update-ref', 'refs/heads/main', r3.targetHead, r3.prevHead]);
    await r3.git(['read-tree', '-m', '-u', r3.prevHead, r3.targetHead]);
    await writeTestBaseBuildInfo(r3.dir, r3.targetHead, '0.2.0');
    const v0Bak = '.agy-update-bak-ba9a460job';
    await fs.mkdir(path.join(r3.dir, v0Bak, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(r3.dir, v0Bak, 'dist', 'client', 'index.html'), '<html>old-v0</html>', 'utf8');
    await fs.writeFile(
      path.join(r3.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'ba9a460job',
        prevHead: r3.prevHead,
        targetHead: r3.targetHead,
        backupDirName: v0Bak,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    // Candidate launched by ba9a460 receives NO AGY_SELF_UPDATE_* env vars -> must preserve backup & marker!
    const v0BootReport = reportSelfUpdateListening(r3.dir, 'boot-after-ba9a460', {});
    assert.equal(v0BootReport.cleaned, false);
    assert.ok(await fs.access(path.join(r3.dir, v0Bak)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Old un-restarted process (still frozen at prevHead) MUST still reject cleanup (R17-01)!
    assert.equal((await updLegacyBlocked.checkUpdates(true)).webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => updLegacyBlocked.confirmPendingWebuiCleanup({ jobId: 'ba9a460job', backupDirName: v0Bak }), /不一致/);

    // Restarted process loaded from newly built targetHead (`dist/build-info.json === targetHead`) CAN confirm cleanup!
    const updAfterV0Upgrade = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r3.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: realGitOnlyRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), bootId: 'boot-after-ba9a460' }
    );
    const v0Check = await updAfterV0Upgrade.checkUpdates(true);
    assert.equal(v0Check.webui.pendingMarker?.protocolVersion, 0);
    assert.equal(v0Check.webui.pendingMarker?.currentHeadMatchesTarget, true);
    assert.equal(v0Check.webui.pendingMarker?.canConfirmCleanup, true);
    assert.equal(v0Check.webui.pendingMarker?.backupDirName, v0Bak);
    await assert.rejects(() => updAfterV0Upgrade.startWebuiUpdate(), /待处理标记.*v0/);

    // Verify HTTP POST /api/updates/webui/confirm-pending cleans up backup & unblocks future updates!
    const auth = new AuthService('r1404-strong-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
        updates: updAfterV0Upgrade,
      })
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const confirmRes = await fetch(`${baseUrl}/api/updates/webui/confirm-pending`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer r1404-strong-token-123456',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jobId: 'ba9a460job', backupDirName: v0Bak }),
      });
      assert.equal(confirmRes.status, 200);
      const confirmJson = (await confirmRes.json()) as { ok: boolean; cleaned: boolean; backupDirName?: string };
      assert.equal(confirmJson.ok, true);
      assert.equal(confirmJson.cleaned, true);
      assert.equal(confirmJson.backupDirName, v0Bak);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    assert.equal(await fs.access(path.join(r3.dir, v0Bak)).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);
    const afterConfirmCheck = await updAfterV0Upgrade.checkUpdates(true);
    assert.equal(afterConfirmCheck.webui.pendingWarning, undefined);
    assert.equal(afterConfirmCheck.webui.pendingMarker, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R14-01 & R15-01..R15-04: WAL restart blocking, multi-instance exclusive swap ownership, concurrent Git 2.25 checkout safety, mandatory targetHead checks, crash-safe lockless recovery, and real launcher delegation', async () => {
  const execFileAsync = promisify(execFile);
  const ts = await import('typescript');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r15-'));

  const makeRealRepo = async (name: string) => {
    const dir = path.join(tmpDir, name);
    const git = (args: string[]) => execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
    await fs.mkdir(path.join(dir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
    await git(['init', '-b', 'main']).catch(async () => {
      await git(['init']);
      await git(['checkout', '-b', 'main']);
    });
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'client', 'index.html'), '<html>old-v1</html>', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await git(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git(['commit', '-m', 'v1']);
    const prevHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(dir, prevHead, '0.1.0');
    // Create a `parallel` branch with an independent file `parallel.txt` (exact R15-02 Git 2.25 scenario!)
    await git(['checkout', '-b', 'parallel']);
    await fs.writeFile(path.join(dir, 'parallel.txt'), 'parallel-only-content\n', 'utf8');
    await git(['add', 'parallel.txt']);
    await git(['commit', '-m', 'parallel branch with distinct file']);
    const parallelHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await git(['checkout', 'main']);
    // Create upstream commit v2 on `refs/remotes/origin/main` while keeping `main` at prevHead
    await git(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v2\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v2']);
    const targetHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await git(['update-ref', 'refs/remotes/origin/main', targetHead]);
    await git(['checkout', 'main']);
    await git(['branch', '-D', 'remote-tmp']);
    return { dir, git, prevHead, targetHead, parallelHead };
  };

  const makeMockBuildRunner = (
    repoDir: string,
    hooks?: {
      onMergeBase?: () => Promise<void>;
    }
  ): CommandRunner => {
    return async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: options.cwd, env: options.env, windowsHide: true });
        if (sub === 'merge-base' && args[1] === '--is-ancestor' && hooks?.onMergeBase) {
          await hooks.onMergeBase();
        }
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || repoDir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new-v2</html>', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'app.js'), 'export const v = 2;\n', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 2;\n', 'utf8');
        const headNow = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: cwdDir, windowsHide: true })).stdout.trim();
        await writeTestBaseBuildInfo(cwdDir, headNow, '0.2.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
  };

  const makeService = (
    dir: string,
    runner: CommandRunner,
    opts?: {
      onRestart?: (mode: 'exit' | 'spawn') => void;
      restartMode?: 'exit' | 'spawn';
      bootId?: string;
      runningReleaseHead?: string;
    }
  ) =>
    new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: opts?.restartMode ?? 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: runner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: opts?.onRestart,
        restartDelayMs: 10,
        bootId: opts?.bootId,
        runningReleaseHead: opts?.runningReleaseHead,
      }
    );

  const waitDone = async (svc: UpdateService) => {
    return waitForUpdateTerminalState(svc, { label: 'R15 release update' });
  };

  try {
    // --- R15-01A: Two independent UpdateService instances sharing one checkout (with onRestart) ---
    // Both pass startWebuiUpdate() & Stage 1 concurrently. Instance A enters Stage 2 first and creates
    // `.agy-update-pending.json` via `O_CREAT | O_EXCL` (`wx`). Instance B MUST fail 409 on EEXIST
    // without overwriting A's marker, active pointer, release dir, or Git refs!
    const r1 = await makeRealRepo('r1501-concurrent-restarting');
    let releaseB!: () => void;
    const bBarrier = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let bPausedAtMergeBase!: () => void;
    const bReachedBarrier = new Promise<void>((resolve) => {
      bPausedAtMergeBase = resolve;
    });

    const svcA = makeService(r1.dir, makeMockBuildRunner(r1.dir), { onRestart: () => {}, bootId: 'inst-a' });
    const svcB = makeService(
      r1.dir,
      makeMockBuildRunner(r1.dir, {
        onMergeBase: async () => {
          bPausedAtMergeBase();
          await bBarrier;
        },
      }),
      { onRestart: () => {}, bootId: 'inst-b' }
    );

    const [startA, startB] = await Promise.all([svcA.startWebuiUpdate(), svcB.startWebuiUpdate()]);
    assert.equal(startA.state, 'running');
    assert.equal(startB.state, 'running');
    await bReachedBarrier;
    const jobA = await waitDone(svcA);
    assert.equal(jobA.state, 'restarting');
    const markerAfterA = inspectPendingSelfUpdateMarker(r1.dir);
    assert.equal(markerAfterA.valid, true);
    assert.equal(markerAfterA.phase, 'restarting');
    assert.equal(markerAfterA.jobId, jobA.jobId);
    const ptrAfterA = readActiveReleasePointer(r1.dir);
    assert.ok(ptrAfterA);
    assert.equal(ptrAfterA.releaseDirName, `rel-${jobA.jobId}`);

    // Now release Instance B into Stage 2 -> MUST fail 409 without touching A's marker, pointer, or release!
    releaseB();
    const jobB = await waitDone(svcB);
    assert.equal(jobB.state, 'failed');
    assert.match(jobB.error || '', /待处理标记|并发覆盖/);
    const markerAfterB = inspectPendingSelfUpdateMarker(r1.dir);
    assert.equal(markerAfterB.jobId, jobA.jobId, 'Instance B must NEVER overwrite Instance A marker');
    assert.equal(markerAfterB.phase, 'restarting');
    assert.equal(readActiveReleasePointer(r1.dir)?.releaseDirName, `rel-${jobA.jobId}`);
    assert.equal(
      await fs.access(path.join(r1.dir, RELEASES_DIR_NAME, `rel-${jobA.jobId}`)).then(() => true).catch(() => false),
      true
    );
    assert.equal(
      await fs.access(path.join(r1.dir, RELEASES_DIR_NAME, `rel-${jobB.jobId}`)).then(() => true).catch(() => false),
      false,
      'Instance B must clean up ONLY its own unused release directory'
    );
    assert.equal((await r1.git(['rev-parse', 'HEAD'])).stdout.trim(), r1.prevHead);

    // --- R15-01B: Two concurrent instances where Instance A has NO onRestart (already removed its marker!) ---
    // Instance B acquires `wx`, detects active-pointer CAS mismatch (`rel-A !== null`), aborts 409,
    // and cleans ONLY B's own marker & release dir while keeping A's release active!
    const r1b = await makeRealRepo('r1501-concurrent-cas-pointer');
    let releaseB2!: () => void;
    const bBarrier2 = new Promise<void>((resolve) => {
      releaseB2 = resolve;
    });
    let bPaused2!: () => void;
    const bReached2 = new Promise<void>((resolve) => {
      bPaused2 = resolve;
    });
    const svcA2 = makeService(r1b.dir, makeMockBuildRunner(r1b.dir), { bootId: 'inst-a2' });
    const svcB2 = makeService(
      r1b.dir,
      makeMockBuildRunner(r1b.dir, {
        onMergeBase: async () => {
          bPaused2();
          await bBarrier2;
        },
      }),
      { bootId: 'inst-b2' }
    );
    await Promise.all([svcA2.startWebuiUpdate(), svcB2.startWebuiUpdate()]);
    await bReached2;
    const jobA2 = await waitDone(svcA2);
    assert.equal(jobA2.state, 'succeeded');
    assert.equal(inspectPendingSelfUpdateMarker(r1b.dir).exists, false);
    assert.equal(readActiveReleasePointer(r1b.dir)?.releaseDirName, `rel-${jobA2.jobId}`);

    releaseB2();
    const jobB2 = await waitDone(svcB2);
    assert.equal(jobB2.state, 'failed');
    assert.match(jobB2.error || '', /与磁盘激活发布版本.*不一致|发布指针已被其他更新任务变更/);
    assert.equal(readActiveReleasePointer(r1b.dir)?.releaseDirName, `rel-${jobA2.jobId}`);
    assert.equal(inspectPendingSelfUpdateMarker(r1b.dir).exists, false);
    assert.equal(
      await fs.access(path.join(r1b.dir, RELEASES_DIR_NAME, `rel-${jobA2.jobId}`)).then(() => true).catch(() => false),
      true
    );
    assert.equal(
      await fs.access(path.join(r1b.dir, RELEASES_DIR_NAME, `rel-${jobB2.jobId}`)).then(() => true).catch(() => false),
      false
    );

    // --- R15-02: Real Git 2.25 `git checkout parallel` (with independent file `parallel.txt`) right at Stage 2 ---
    // Because self-update NEVER mutates repoRoot Git or holds `.git/HEAD.lock`, user's `git checkout parallel`
    // succeeds with exit 0, clean index, `parallel.txt` intact, AND isolated release activates cleanly!
    const r2 = await makeRealRepo('r1502-git225-checkout');
    let parallelCheckoutOk = false;
    const svcR2 = makeService(
      r2.dir,
      makeMockBuildRunner(r2.dir, {
        onMergeBase: async () => {
          // Exact R15-02 scenario: user switches repoRoot to `parallel` (which adds `parallel.txt`) right at Stage 2 entry!
          await r2.git(['checkout', 'parallel']);
          parallelCheckoutOk = true;
        },
      }),
      { onRestart: () => {}, restartMode: 'exit', bootId: 'r1502-boot-1' }
    );
    await svcR2.startWebuiUpdate();
    const jobR2 = await waitDone(svcR2);
    assert.equal(jobR2.state, 'restarting', `Expected clean release switch: ${jobR2.error || jobR2.output}`);
    assert.equal(parallelCheckoutOk, true);
    // User's repoRoot checkout is 100% clean on `parallel` with `parallel.txt` intact and ZERO `.git/HEAD.lock`!
    assert.equal((await r2.git(['symbolic-ref', '-q', 'HEAD'])).stdout.trim(), 'refs/heads/parallel');
    assert.equal((await r2.git(['rev-parse', 'HEAD'])).stdout.trim(), r2.parallelHead);
    assert.equal((await r2.git(['rev-parse', 'refs/heads/main'])).stdout.trim(), r2.prevHead);
    assert.equal((await fs.readFile(path.join(r2.dir, 'parallel.txt'), 'utf8')).trim(), 'parallel-only-content');
    assert.equal((await r2.git(['status', '--porcelain', '--untracked-files=no'])).stdout.trim(), '');
    assert.equal(await fs.access(path.join(r2.dir, '.git', 'HEAD.lock')).then(() => true).catch(() => false), false);
    // Active release pointer & isolated release are 100% valid at targetHead; base-mode startup MUST NOT clean it,
    // whereas delegated startup into `rel-<jobId>` cleans exit-mode pending marker cleanly (independent of repoRoot's parallel branch)!
    const ptrR2 = readActiveReleasePointer(r2.dir);
    assert.ok(ptrR2);
    assert.equal(ptrR2.targetHead, r2.targetHead);
    assert.equal(
      readActiveReleaseHeadSync(r2.dir, {}),
      r2.prevHead,
      'Base process identity must reflect dist/build-info.json, never checkout HEAD or disk pointer (R17-01)'
    );
    assert.equal(reportSelfUpdateListening(r2.dir, 'r1502-base-boot', {}, r2.dir).cleaned, false);
    const r2RelDir = path.join(r2.dir, RELEASES_DIR_NAME, ptrR2.releaseDirName);
    const r2ReleaseEnv = {
      AGY_WEBUI_RELEASE_ACTIVE: '1',
      AGY_WEBUI_RELEASE_DIR_NAME: ptrR2.releaseDirName,
      AGY_WEBUI_RELEASE_HEAD: r2.targetHead,
      AGY_WEBUI_RUNTIME_ROOT: r2RelDir,
    };
    assert.equal(readActiveReleaseHeadSync(r2.dir, r2ReleaseEnv, r2RelDir), r2.targetHead);
    assert.equal(reportSelfUpdateListening(r2.dir, 'r1502-boot-2', r2ReleaseEnv, r2RelDir).cleaned, true);

    // --- R15-03: Missing or invalid `targetHead` MUST NEVER pass explicit confirmation or `exit` auto-cleanup ---
    const r3 = await makeRealRepo('r1503-missing-target-head');
    await r3.git(['update-ref', 'refs/heads/main', r3.targetHead, r3.prevHead]);
    await r3.git(['read-tree', '-m', '-u', r3.prevHead, r3.targetHead]);
    const bakInvalid = '.agy-update-bak-r1503bad';
    await fs.mkdir(path.join(r3.dir, bakInvalid, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(r3.dir, bakInvalid, 'dist', 'client', 'index.html'), '<html>keep-me</html>', 'utf8');

    // Case 3A: Legacy `spawn` marker with invalid `targetHead` -> valid=false, canConfirmCleanup=false, HTTP 409!
    await fs.writeFile(
      path.join(r3.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'r1503bad',
        prevHead: r3.prevHead,
        targetHead: 'not-a-valid-hex-hash',
        backupDirName: bakInvalid,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'spawn',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    const badInspect = inspectPendingSelfUpdateMarker(r3.dir);
    assert.equal(badInspect.exists, true);
    assert.equal(badInspect.valid, false);
    assert.equal(badInspect.targetHead, null);
    assert.match(badInspect.error || '', /targetHead/);

    const svcR3 = makeService(r3.dir, makeMockBuildRunner(r3.dir), { bootId: 'r1503-boot-2' });
    const badCheck = await svcR3.checkUpdates(true);
    assert.equal(badCheck.webui.pendingMarker?.valid, false);
    assert.equal(badCheck.webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => svcR3.confirmPendingWebuiCleanup({ jobId: 'r1503bad', backupDirName: bakInvalid }), /不完整|targetHead/);
    // Also verify HTTP route returns 409 and preserves backup + marker!
    const authR3 = new AuthService('r1503-strong-token-123456');
    const appR3 = express();
    appR3.use(express.json());
    appR3.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth: authR3,
        acp: { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
        updates: svcR3,
      })
    );
    const srvR3 = http.createServer(appR3);
    await new Promise<void>((resolve) => srvR3.listen(0, '127.0.0.1', () => resolve()));
    try {
      const httpBad = await fetch(`http://127.0.0.1:${(srvR3.address() as { port: number }).port}/api/updates/webui/confirm-pending`, {
        method: 'POST',
        headers: { Authorization: 'Bearer r1503-strong-token-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: 'r1503bad', backupDirName: bakInvalid }),
      });
      assert.equal(httpBad.status, 409);
    } finally {
      await new Promise<void>((resolve) => srvR3.close(() => resolve()));
    }
    assert.ok(await fs.access(path.join(r3.dir, bakInvalid)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Case 3B: Legacy `exit` marker MISSING `targetHead` -> `reportSelfUpdateListening` MUST preserve backup & marker!
    await fs.writeFile(
      path.join(r3.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        jobId: 'r1503exit',
        prevHead: r3.prevHead,
        backupDirName: bakInvalid,
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    assert.equal(reportSelfUpdateListening(r3.dir, 'r1503-boot-3', {}).cleaned, false);
    assert.equal(cleanupCompletedSelfUpdateBackups(r3.dir, { currentBootId: 'r1503-boot-3', currentHead: r3.targetHead }).cleaned, false);
    assert.ok(await fs.access(path.join(r3.dir, bakInvalid)).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // Case 3C: Release `exit` marker MISSING `targetHead` -> `reportSelfUpdateListening` MUST preserve prev release & marker!
    const prevRel3 = path.join(r3.dir, RELEASES_DIR_NAME, 'rel-prev3');
    const curRel3 = path.join(r3.dir, RELEASES_DIR_NAME, 'rel-cur3');
    for (const [d, h] of [
      [prevRel3, r3.prevHead],
      [curRel3, r3.targetHead],
    ] as const) {
      await fs.mkdir(path.join(d, 'dist', 'client'), { recursive: true });
      await fs.mkdir(path.join(d, 'dist', 'server', 'server'), { recursive: true });
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
      await fs.writeFile(path.join(d, 'release.json'), JSON.stringify({ head: h }), 'utf8');
      await fs.writeFile(path.join(d, 'dist', 'client', 'index.html'), '<html>ok</html>', 'utf8');
      await fs.writeFile(path.join(d, 'dist', 'server', 'server', 'app.js'), 'export const ok = 1;\n', 'utf8');
    }
    await fs.writeFile(
      path.join(r3.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-cur3', targetHead: r3.targetHead }),
      'utf8'
    );
    await fs.writeFile(
      path.join(r3.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'r1503rel',
        prevHead: r3.prevHead,
        releaseDirName: 'rel-cur3',
        prevRelease: { releaseDirName: 'rel-prev3', targetHead: r3.prevHead },
        hadDistBefore: true,
        hadNodeModulesBefore: false,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );
    assert.equal(reportSelfUpdateListening(r3.dir, 'r1503-boot-4', {}).cleaned, false);
    assert.ok(await fs.access(prevRel3).then(() => true).catch(() => false));
    assert.ok(await fs.access(path.join(r3.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false));

    // --- R14-01 & R15-04: Real child process crashes mid-Stage-2 (`swapping`) -> ZERO `.git/*.lock` files left,
    //                      normal Git commands work immediately, new UpdateService diagnoses dead `ownerPid` & blocks 409! ---
    const r4 = await makeRealRepo('r1504-crash-lockless');
    const crashScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const markerPath = path.join(process.cwd(), ${JSON.stringify(PENDING_UPDATE_MARKER_FILE)});`,
      "const fd = fs.openSync(markerPath, 'wx');",
      `fs.writeFileSync(fd, JSON.stringify({ protocolVersion: ${SELF_UPDATE_PROTOCOL_VERSION}, storageMode: 'release', phase: 'swapping', jobId: 'crashed-job', restartToken: 'tok-crash', ownerPid: process.pid, fromBootId: 'boot-dead', expectedBranch: 'main', prevHead: ${JSON.stringify(r4.prevHead)}, targetHead: ${JSON.stringify(r4.targetHead)}, releaseDirName: 'rel-crashed', prevRelease: null, hadDistBefore: true, hadNodeModulesBefore: false, restartMode: 'spawn', createdAt: new Date().toISOString() }), 'utf8');`,
      'fs.closeSync(fd);',
      'process.stdout.write(String(process.pid));',
      'process.exit(137);',
    ].join('\n');
    const crashedPid = await new Promise<number>((resolve) => {
      execFile(process.execPath, ['-e', crashScript], { cwd: r4.dir, windowsHide: true }, (_err, stdout) => {
        resolve(Number(String(stdout || '').trim()));
      });
    });
    assert.ok(crashedPid > 0);
    // ZERO `.git/*.lock` files exist; user Git operations work immediately!
    const gitEntries = await fs.readdir(path.join(r4.dir, '.git'));
    assert.equal(gitEntries.some((e) => e.endsWith('.lock')), false, 'No native Git lock file may ever be left behind');
    await r4.git(['checkout', 'parallel']);
    assert.equal((await r4.git(['symbolic-ref', '-q', 'HEAD'])).stdout.trim(), 'refs/heads/parallel');
    await r4.git(['checkout', 'main']);

    // New server process diagnoses `swapping` + dead `ownerPid`, never auto-cleans, and blocks updates with 409!
    const crashInfo = inspectPendingSelfUpdateMarker(r4.dir);
    assert.equal(crashInfo.exists, true);
    assert.equal(crashInfo.valid, true);
    assert.equal(crashInfo.phase, 'swapping');
    assert.equal(crashInfo.ownerPid, crashedPid);
    assert.equal(crashInfo.ownerAlive, false);
    assert.equal(reportSelfUpdateListening(r4.dir, 'r1504-restarted', {}).cleaned, false);

    // Even when `origin/main` equals `main` (`behindCount === 0`), WAL block MUST throw 409 (R14-01)!
    await r4.git(['update-ref', 'refs/remotes/origin/main', r4.prevHead]);
    const svcR4 = makeService(r4.dir, makeMockBuildRunner(r4.dir), { bootId: 'r1504-restarted' });
    const r4Check = await svcR4.checkUpdates(true);
    assert.equal(r4Check.webui.behindCount, 0);
    assert.ok(r4Check.webui.pendingWarning?.includes(`PID=${crashedPid}（已退出）`));
    assert.ok(r4Check.webui.pendingWarning?.includes('无需清理 Git 锁'));
    assert.equal(r4Check.webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => svcR4.startWebuiUpdate(), /未恢复状态|swapping/);
    await assert.rejects(() => svcR4.confirmPendingWebuiCleanup(), /未恢复状态|swapping/);

    // --- Real Launcher E2E Test: Transpile production `server/index.ts` -> run with plain `node`! ---
    const launchDir = path.join(tmpDir, 'real-launcher');
    await fs.mkdir(path.join(launchDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.mkdir(path.join(launchDir, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(launchDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0', type: 'module' }), 'utf8');
    await fs.writeFile(path.join(launchDir, 'dist', 'client', 'index.html'), '<html>base</html>', 'utf8');
    await fs.writeFile(
      path.join(launchDir, 'dist', 'server', 'server', 'app.js'),
      "console.log(JSON.stringify({ source: 'base', pid: process.pid, releaseActive: process.env.AGY_WEBUI_RELEASE_ACTIVE || null }));\n",
      'utf8'
    );
    const launcherSrc = await fs.readFile(path.resolve(process.cwd(), 'server', 'index.ts'), 'utf8');
    const transpiled = ts.transpileModule(launcherSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const compiledLauncher = path.join(launchDir, 'dist', 'server', 'server', 'index.js');
    await fs.writeFile(compiledLauncher, transpiled.outputText, 'utf8');

    // Case L1: No `.agy-update-current.json` -> boots base `app.js`
    const l1Out = JSON.parse((await execFileAsync(process.execPath, [compiledLauncher], { cwd: launchDir, windowsHide: true })).stdout.trim()) as {
      source: string;
      pid: number;
      releaseActive: string | null;
    };
    assert.equal(l1Out.source, 'base');
    assert.equal(l1Out.releaseActive, null);

    // Case L2: Valid `.agy-update-current.json` -> delegates in SAME PID with AGY_WEBUI_* env vars!
    const relLaunchDir = path.join(launchDir, RELEASES_DIR_NAME, 'rel-launchv2');
    await fs.mkdir(path.join(relLaunchDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.mkdir(path.join(relLaunchDir, 'dist', 'client'), { recursive: true });
    await fs.writeFile(path.join(relLaunchDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0', type: 'module' }), 'utf8');
    await fs.writeFile(path.join(relLaunchDir, 'release.json'), JSON.stringify({ head: r1.targetHead }), 'utf8');
    await fs.writeFile(path.join(relLaunchDir, 'dist', 'client', 'index.html'), '<html>rel-v2</html>', 'utf8');
    await fs.writeFile(
      path.join(relLaunchDir, 'dist', 'server', 'server', 'app.js'),
      "console.log(JSON.stringify({ source: 'rel-launchv2', pid: process.pid, dataRoot: process.env.AGY_WEBUI_DATA_ROOT, runtimeRoot: process.env.AGY_WEBUI_RUNTIME_ROOT, head: process.env.AGY_WEBUI_RELEASE_HEAD, dirName: process.env.AGY_WEBUI_RELEASE_DIR_NAME, active: process.env.AGY_WEBUI_RELEASE_ACTIVE }));\n",
      'utf8'
    );
    await fs.writeFile(
      path.join(launchDir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-launchv2', targetHead: r1.targetHead }),
      'utf8'
    );
    const l2Out = JSON.parse((await execFileAsync(process.execPath, [compiledLauncher], { cwd: launchDir, windowsHide: true })).stdout.trim()) as {
      source: string;
      dataRoot: string;
      runtimeRoot: string;
      head: string;
      dirName: string;
      active: string;
    };
    assert.equal(l2Out.source, 'rel-launchv2');
    assert.equal(l2Out.active, '1');
    assert.equal(l2Out.head, r1.targetHead);
    assert.equal(l2Out.dirName, 'rel-launchv2');
    assert.equal(path.resolve(l2Out.dataRoot), path.resolve(launchDir));
    assert.equal(path.resolve(l2Out.runtimeRoot), path.resolve(relLaunchDir));
    assert.equal(inspectActiveReleasePointer(launchDir).valid, true);

    // Case L3: Corrupt / head-mismatched pointer -> FAILS CLOSED (exit code != 0, never silently boots old base!)
    await fs.writeFile(
      path.join(launchDir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-launchv2', targetHead: r1.prevHead }),
      'utf8'
    );
    const l3Failed = await execFileAsync(process.execPath, [compiledLauncher], { cwd: launchDir, windowsHide: true })
      .then(() => false)
      .catch(() => true);
    assert.equal(l3Failed, true, 'Launcher must fail closed when active release pointer mismatches release.json');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R16-01, R16-02 & R16-03: Base/dev entry cannot confirm unbooted releases; stale running instances cannot write contradictory rollback markers; identical-lockfile build isolates node_modules writes', async () => {
  const execFileAsync = promisify(execFile);
  const netMod = await import('node:net');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r16-'));
  const helperScript = buildDetachedSelfRestartHelperScript();
  const pidsToKill: number[] = [];

  const makeRealRepo = async (name: string) => {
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
    await fs.writeFile(path.join(dir, 'dist', 'client', 'index.html'), '<html>base-v1</html>', 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(dir, 'node_modules', 'runtime-dep.txt'), 'original-v1-dep', 'utf8');
    await git(['add', 'package.json', 'package-lock.json', 'app.txt']);
    await git(['commit', '-m', 'v1']);
    const c1 = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await writeTestBaseBuildInfo(dir, c1, '0.1.0');

    await git(['checkout', '-b', 'remote-tmp']);
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v2\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v2']);
    const c2 = (await git(['rev-parse', 'HEAD'])).stdout.trim();

    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.3.0' }), 'utf8');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v3\n', 'utf8');
    await git(['add', 'package.json', 'app.txt']);
    await git(['commit', '-m', 'v3']);
    const c3 = (await git(['rev-parse', 'HEAD'])).stdout.trim();

    await git(['update-ref', 'refs/remotes/origin/main', c2]);
    await git(['checkout', 'main']);
    await git(['branch', '-D', 'remote-tmp']);
    return { dir, git, c1, c2, c3 };
  };

  const writeRelease = async (
    repoDir: string,
    relName: string,
    head: string,
    version: string,
    serverAppCode = `export const v = '${version}';\n`
  ) => {
    const relDir = path.join(repoDir, RELEASES_DIR_NAME, relName);
    await fs.mkdir(path.join(relDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(relDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.mkdir(path.join(relDir, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(relDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version }), 'utf8');
    await fs.writeFile(path.join(relDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    await fs.writeFile(path.join(relDir, 'release.json'), JSON.stringify({ head, version }), 'utf8');
    await fs.writeFile(path.join(relDir, 'dist', 'client', 'index.html'), `<html>${version}</html>`, 'utf8');
    await fs.writeFile(path.join(relDir, 'dist', 'server', 'server', 'app.js'), serverAppCode, 'utf8');
    await fs.writeFile(path.join(relDir, 'dist', 'server', 'server', 'index.js'), serverAppCode, 'utf8');
    await fs.writeFile(path.join(relDir, 'node_modules', 'runtime-dep.txt'), `dep-${version}`, 'utf8');
    return relDir;
  };

  try {
    // --- R16-01: Base / dev (`tsx`) entry MUST NOT auto-clean or confirm an unbooted release! ---
    const r1 = await makeRealRepo('r1601-base-identity');
    const rel1Dir = await writeRelease(r1.dir, 'rel-v1', r1.c1, '0.1.0');
    const rel2Dir = await writeRelease(r1.dir, 'rel-v2', r1.c2, '0.2.0');
    await fs.writeFile(
      path.join(r1.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-v2', targetHead: r1.c2, version: '0.2.0' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(r1.dir, PENDING_UPDATE_MARKER_FILE),
      JSON.stringify({
        protocolVersion: SELF_UPDATE_PROTOCOL_VERSION,
        storageMode: 'release',
        phase: 'restarting',
        jobId: 'job-r1601',
        restartToken: 'tok-r1601',
        fromBootId: 'boot-old',
        expectedBranch: 'main',
        prevHead: r1.c1,
        targetHead: r1.c2,
        releaseDirName: 'rel-v2',
        prevRelease: { releaseDirName: 'rel-v1', targetHead: r1.c1 },
        hadDistBefore: true,
        hadNodeModulesBefore: true,
        restartMode: 'exit',
        createdAt: new Date().toISOString(),
      }),
      'utf8'
    );

    // 1A: Base checkout / `tsx` dev startup (no AGY_WEBUI_RELEASE_ACTIVE) MUST NOT clean rel-v1 or marker!
    const baseIdentity = resolveProcessReleaseIdentity(r1.dir, {}, r1.dir);
    assert.equal(baseIdentity.mode, 'base');
    assert.equal(baseIdentity.releaseDirName, null);
    assert.equal(baseIdentity.head, r1.c1);
    assert.equal(reportSelfUpdateListening(r1.dir, 'boot-dev-tsx', {}, r1.dir).cleaned, false);
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), true);
    assert.equal(await fs.access(path.join(r1.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), true);

    // 1B: Even if AGY_WEBUI_RELEASE_* env vars are forged, a process whose loadedModuleRoot is base checkout MUST fail closed!
    const forgedEnv = {
      AGY_WEBUI_RELEASE_ACTIVE: '1',
      AGY_WEBUI_RELEASE_DIR_NAME: 'rel-v2',
      AGY_WEBUI_RELEASE_HEAD: r1.c2,
      AGY_WEBUI_RUNTIME_ROOT: rel2Dir,
    };
    const forgedIdentity = resolveProcessReleaseIdentity(r1.dir, forgedEnv, r1.dir);
    assert.equal(forgedIdentity.releaseDirName, null);
    assert.equal(forgedIdentity.head, null);
    assert.equal(reportSelfUpdateListening(r1.dir, 'boot-forged', forgedEnv, r1.dir).cleaned, false);
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), true);

    // 1C: Base-mode UpdateService MUST report canConfirmCleanup=false and reject confirmPendingWebuiCleanup with 409!
    const gitOnlyRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      return { stdout: '', stderr: '' };
    };
    const baseSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r1.dir,
        runtimeRoot: r1.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: gitOnlyRunner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        bootId: 'boot-dev-tsx',
        runningReleaseMode: 'base',
        runningReleaseHead: r1.c1,
      }
    );
    const baseCheck = await baseSvc.checkUpdates(true);
    assert.equal(baseCheck.webui.pendingMarker?.canConfirmCleanup, false);
    await assert.rejects(() => baseSvc.confirmPendingWebuiCleanup({ jobId: 'job-r1601' }), /未加载目标隔离发布目录/);
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), true);

    // 1D: Authentic delegated startup inside rel-v2 (`loadedModuleRoot === rel2Dir`) cleans rel-v1 & marker cleanly!
    const authListen = reportSelfUpdateListening(r1.dir, 'boot-rel-v2', forgedEnv, rel2Dir);
    assert.equal(authListen.cleaned, true);
    assert.equal(authListen.backupDirName, 'rel-v1');
    assert.equal(await fs.access(rel1Dir).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(rel2Dir).then(() => true).catch(() => false), true);
    assert.equal(await fs.access(path.join(r1.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    // --- R16-02: Stale instance running C1 (or older rel-c1) MUST NOT create contradictory prevHead/prevRelease when disk is at C2 ---
    const r2 = await makeRealRepo('r1602-stale-instance');
    await r2.git(['update-ref', 'refs/remotes/origin/main', r2.c3]);
    const probeSrv = netMod.createServer();
    await new Promise<void>((resolve) => probeSrv.listen(0, '127.0.0.1', () => resolve()));
    const freePort = (probeSrv.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeSrv.close(() => resolve()));

    const recoveredPidFile = path.join(r2.dir, 'r1602-recovered.pid');
    const healthyC2App = [
      "const fs = require('node:fs');",
      "const net = require('node:net');",
      `fs.writeFileSync(${JSON.stringify(recoveredPidFile)}, String(process.pid), 'utf8');`,
      'const srv = net.createServer((s) => s.end());',
      `srv.listen(${freePort}, '127.0.0.1', () => {`,
      '  fs.writeFileSync(process.env.AGY_SELF_UPDATE_READY_FILE, JSON.stringify({',
      '    jobId: process.env.AGY_SELF_UPDATE_JOB_ID,',
      '    restartToken: process.env.AGY_SELF_UPDATE_TOKEN,',
      '    targetHead: process.env.AGY_WEBUI_RELEASE_HEAD,',
      "    releaseMode: 'release',",
      '    releaseDirName: process.env.AGY_WEBUI_RELEASE_DIR_NAME,',
      '    pid: process.pid,',
      '    listening: true,',
      '  }));',
      '});',
      'setTimeout(() => process.exit(0), 10000).unref();',
    ].join('\n');
    await writeRelease(r2.dir, 'rel-c1', r2.c1, '0.1.0');
    const relC2Dir = await writeRelease(r2.dir, 'rel-c2', r2.c2, '0.2.0', healthyC2App);
    // Stub launcher dispatching to `.agy-update-current.json`
    await fs.writeFile(
      path.join(r2.dir, 'dist', 'server', 'server', 'index.js'),
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `const ptrPath = path.join(process.cwd(), ${JSON.stringify(ACTIVE_RELEASE_POINTER_FILE)});`,
        "const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));",
        "process.env.AGY_WEBUI_RELEASE_ACTIVE = '1';",
        'process.env.AGY_WEBUI_RELEASE_HEAD = ptr.targetHead;',
        'process.env.AGY_WEBUI_RELEASE_DIR_NAME = ptr.releaseDirName;',
        `process.env.AGY_WEBUI_RUNTIME_ROOT = path.join(process.cwd(), ${JSON.stringify(RELEASES_DIR_NAME)}, ptr.releaseDirName);`,
        "require(path.join(process.env.AGY_WEBUI_RUNTIME_ROOT, 'dist', 'server', 'server', 'app.js'));",
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(r2.dir, ACTIVE_RELEASE_POINTER_FILE),
      JSON.stringify({ releaseDirName: 'rel-c2', targetHead: r2.c2, version: '0.2.0' }),
      'utf8'
    );

    const crashingC3Runner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.3.0\n', stderr: '' };
      }
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const cwdDir = opts.cwd || r2.dir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>c3-broken</html>', 'utf8');
        // Candidate C3 passes --self-check (mocked) but crashes on actual server boot!
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'app.js'), 'process.exit(1);\n', 'utf8');
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), 'process.exit(1);\n', 'utf8');
        const headNow = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: cwdDir, windowsHide: true })).stdout.trim();
        await writeTestBaseBuildInfo(cwdDir, headNow, '0.3.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    // 2A: Stale base instance (still at C1) MUST be rejected with 409 immediately!
    const staleBaseSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: freePort,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r2.dir,
        runtimeRoot: r2.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: crashingC3Runner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: () => {},
        runningReleaseMode: 'base',
        runningReleaseHead: r2.c1,
      }
    );
    const staleCheck = await staleBaseSvc.checkUpdates(true);
    assert.equal(staleCheck.webui.canFastForward, false);
    assert.match(staleCheck.webui.pendingWarning || '', /与磁盘激活发布版本.*不一致/);
    await assert.rejects(() => staleBaseSvc.startWebuiUpdate(), /与磁盘激活发布版本.*不一致/);
    assert.equal(readActiveReleasePointer(r2.dir)?.releaseDirName, 'rel-c2');

    // 2B: Stale release instance (still at rel-c1 while disk is at rel-c2) MUST ALSO be rejected with 409!
    const staleRelSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: freePort,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r2.dir,
        runtimeRoot: path.join(r2.dir, RELEASES_DIR_NAME, 'rel-c1'),
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: crashingC3Runner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: () => {},
        runningReleaseMode: 'release',
        runningReleaseDirName: 'rel-c1',
        runningReleaseHead: r2.c1,
      }
    );
    await assert.rejects(() => staleRelSvc.startWebuiUpdate(), /与磁盘激活发布版本.*不一致/);

    // 2C: Authentic rel-c2 instance creates consistent prevHead===C2 / prevRelease===rel-c2@C2 ->
    //     when C3 crashes on boot, REAL detached coordinator automatically rolls back to rel-c2 & recovers!
    const restartCtxBox: {
      value: { jobId: string; restartToken: string; targetHead: string; releaseDirName: string } | null;
    } = { value: null };
    const activeC2Svc = new UpdateService(
      {
        host: '127.0.0.1',
        port: freePort,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r2.dir,
        runtimeRoot: relC2Dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'spawn',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: crashingC3Runner,
        fetchRemote: async () => ({ status: 404, body: '{}' }),
        onRestart: (_mode, ctx) => {
          restartCtxBox.value = ctx;
        },
        restartDelayMs: 5,
        runningReleaseMode: 'release',
        runningReleaseDirName: 'rel-c2',
        runningReleaseHead: r2.c2,
      }
    );
    await activeC2Svc.startWebuiUpdate();
    await waitForUpdateTerminalState(activeC2Svc, {
      extraCondition: () => !restartCtxBox.value,
      label: 'R16-02 active C2->C3',
    });
    assert.equal(activeC2Svc.getUpdateStatus().state, 'restarting');
    const restartCtx = restartCtxBox.value;
    assert.ok(restartCtx);
    const pendingR2 = inspectPendingSelfUpdateMarker(r2.dir);
    assert.equal(pendingR2.prevHead, r2.c2);
    assert.equal(pendingR2.prevRelease?.releaseDirName, 'rel-c2');
    assert.equal(pendingR2.prevRelease?.targetHead, r2.c2);

    const coordRes = await new Promise<{ code: number | null }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', helperScript],
        {
          cwd: r2.dir,
          env: {
            ...process.env,
            AGY_RESTART_OLD_PID: '0',
            AGY_RESTART_PORT: String(freePort),
            AGY_RESTART_PROBE_HOST: '127.0.0.1',
            AGY_RESTART_ENTRY: path.join(r2.dir, 'dist', 'server', 'server', 'index.js'),
            AGY_RESTART_CWD: r2.dir,
            AGY_RESTART_ARGV_JSON: '[]',
            AGY_RESTART_JOB_ID: restartCtx!.jobId,
            AGY_RESTART_TOKEN: restartCtx!.restartToken,
            AGY_RESTART_TARGET_HEAD: restartCtx!.targetHead,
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
    assert.notEqual(coordRes.code, 0);
    if (await fs.access(recoveredPidFile).then(() => true).catch(() => false)) {
      const pid = Number((await fs.readFile(recoveredPidFile, 'utf8')).trim());
      if (pid) pidsToKill.push(pid);
    }
    // Coordinator automatically rolled back pointer from crashed C3 to healthy rel-c2 and cleaned failed C3 + marker!
    assert.equal(readActiveReleasePointer(r2.dir)?.releaseDirName, 'rel-c2');
    assert.equal(readActiveReleasePointer(r2.dir)?.targetHead, r2.c2);
    assert.equal(await fs.access(path.join(r2.dir, RELEASES_DIR_NAME, restartCtx!.releaseDirName)).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(r2.dir, PENDING_UPDATE_MARKER_FILE)).then(() => true).catch(() => false), false);

    // --- R16-03: Identical-lockfile build writing inside `stagingDir/node_modules` then failing MUST NOT touch running `node_modules`! ---
    const r3 = await makeRealRepo('r1603-node-modules-isolation');
    let buildWroteToStagedNm = false;
    const pollutingBuildRunner: CommandRunner = async (cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'fetch') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        const res = await execFileAsync('git', args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (args.includes('build')) {
        const stagedDir = opts.cwd || r3.dir;
        const stagedNm = path.join(stagedDir, 'node_modules');
        // Verify staging got an independent copy (NOT a symlink/junction to live node_modules!)
        const stat = await fs.lstat(stagedNm);
        assert.equal(stat.isSymbolicLink(), false, 'staging node_modules must be an isolated directory copy, never a symlink/junction');
        await fs.mkdir(path.join(stagedNm, '.vite'), { recursive: true });
        await fs.writeFile(path.join(stagedNm, '.vite', 'cache.tmp'), 'polluted-build-cache', 'utf8');
        await fs.writeFile(path.join(stagedNm, 'runtime-dep.txt'), 'mutated-by-failed-build', 'utf8');
        buildWroteToStagedNm = true;
        throw Object.assign(new Error('vite build failed'), { stderr: 'simulated build crash after writing node_modules/.vite' });
      }
      return { stdout: '', stderr: '' };
    };
    const svcR3 = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: r3.dir,
        runtimeRoot: r3.dir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: pollutingBuildRunner, fetchRemote: async () => ({ status: 404, body: '{}' }), onRestart: () => {} }
    );
    await svcR3.startWebuiUpdate();
    const r3Job = await waitForUpdateTerminalState(svcR3, { label: 'R16-03 isolated node_modules' });
    assert.equal(r3Job.state, 'failed');
    assert.equal(r3Job.rolledBack, true);
    assert.equal(buildWroteToStagedNm, true);
    // Running version's node_modules MUST remain 100% byte-for-byte untouched!
    assert.equal(await fs.readFile(path.join(r3.dir, 'node_modules', 'runtime-dep.txt'), 'utf8'), 'original-v1-dep');
    assert.equal(await fs.access(path.join(r3.dir, 'node_modules', '.vite')).then(() => true).catch(() => false), false);
    assert.equal(await fs.access(path.join(r3.dir, ACTIVE_RELEASE_POINTER_FILE)).then(() => true).catch(() => false), false);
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
