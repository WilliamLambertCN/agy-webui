import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { AcpClient } from '../server/acp-client.js';
import { AuthService } from '../server/auth.js';
import { CliBridge } from '../server/cli-bridge.js';
import { normalizeWorkspacePath, readPackageVersionFromDisk, readWebuiVersion, type ServerConfig } from '../server/config.js';
import { createApiRouter } from '../server/routes.js';
import { SessionManager } from '../server/session-manager.js';
import {
  buildNpmEnv,
  clampLogOutput,
  cleanupCompletedSelfUpdateBackups,
  compareSemver,
  fetchGitHubHttpsText,
  normalizeSemverTag,
  parseGitStatusDirtyFiles,
  parseGitStatusDirtySummary,
  PENDING_UPDATE_MARKER_FILE,
  readActiveReleasePointer,
  redactSensitiveUrls,
  RELEASES_DIR_NAME,
  stripAnsi,
  UpdateService,
  type CommandRunner,
  type RemoteHttpFetcher,
} from '../server/update-service.js';
import type { WorkspaceService } from '../server/workspace-service.js';
import { SessionStateVersionTracker } from '../shared/protocol.js';
import { waitForUpdateTerminalState, writeTestBaseBuildInfo } from './helpers.js';

test('UpdateService: async 202 update jobs, bootId/frozen version, maintenance 503 locks, build rollback, ACP pause, & log redaction (R10-01..R10-06)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-update-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":1}', 'utf8');
    const distClientDir = path.join(tmpDir, 'dist', 'client');
    const distServerDir = path.join(tmpDir, 'dist', 'server', 'server');
    const liveNodeModulesDir = path.join(tmpDir, 'node_modules');
    await fs.mkdir(distClientDir, { recursive: true });
    await fs.mkdir(distServerDir, { recursive: true });
    await fs.writeFile(path.join(distClientDir, 'index.html'), '<html>old-bundle</html>', 'utf8');
    await fs.writeFile(path.join(distServerDir, 'index.js'), 'export const oldSrv = true;\n', 'utf8');
    await writeTestBaseBuildInfo(tmpDir, 'aaa1111222233334444555566667777888899990', '0.1.0');
    await fs.mkdir(liveNodeModulesDir, { recursive: true });
    await fs.writeFile(path.join(liveNodeModulesDir, 'marker.txt'), 'old-deps', 'utf8');

    // Pure helpers (R10-05 & R10-06)
    assert.deepEqual(
      parseGitStatusDirtyFiles(' M server/routes.ts\nR  old.ts -> new.ts\n M "quoted name.ts"\n'),
      ['server/routes.ts', 'new.ts', 'quoted name.ts']
    );
    const manyDirtyLines = Array.from({ length: 23 }, (_, i) => ` M file-${i}.ts`).join('\n');
    const dirtySummary = parseGitStatusDirtySummary(manyDirtyLines);
    assert.equal(dirtySummary.files.length, 20);
    assert.equal(dirtySummary.truncatedCount, 3);

    assert.equal(stripAnsi('\u001b[32mUpdated\u001b[0m to v1.5.22'), 'Updated to v1.5.22');
    assert.equal(
      redactSensitiveUrls('fatal: unable to access https://ghp_secretToken123@github.com/org/repo.git/ via http://alice:pw123@127.0.0.1:7890'),
      'fatal: unable to access https://***@github.com/org/repo.git/ via http://***@127.0.0.1:7890'
    );
    assert.equal(
      clampLogOutput('\u001b[31merror https://user:secret@proxy.local:8080/x\u001b[0m'),
      'error https://***@proxy.local:8080/x'
    );

    const winEnv = buildNpmEnv({ Path: 'C:\\Windows\\System32' }, 'D:\\Develop\\nvm\\nodejs\\node.exe', 'win32');
    assert.equal(winEnv.Path, 'D:\\Develop\\nvm\\nodejs;C:\\Windows\\System32');
    const posixEnv = buildNpmEnv({ PATH: '/usr/bin:/bin' }, '/opt/node/bin/node', 'linux');
    assert.equal(posixEnv.PATH, '/opt/node/bin:/usr/bin:/bin');

    // R10-03: Real AcpClient.stopForMaintenance emits neutral status (error=undefined) and blocks recycle()
    const realAcp = new AcpClient({ agyBin: 'agy' });
    const acpStatusEvents: Array<{ connected: boolean; error?: string }> = [];
    realAcp.on('status', (st: { connected: boolean; error?: string }) => acpStatusEvents.push(st));
    await realAcp.stopForMaintenance();
    assert.equal(acpStatusEvents.length, 1);
    assert.equal(acpStatusEvents[0].connected, false);
    assert.equal(acpStatusEvents[0].error, undefined);
    await assert.rejects(() => realAcp.recycle(), /paused during CLI update/);
    realAcp.dispose();

    // Freeze running process version BEFORE any disk mutation (R10-01)
    assert.equal(readWebuiVersion(tmpDir), '0.1.0');

    let busy = false;
    let acpVersion = '1.5.21';
    let cliVersion = '1.5.21';
    let stopCount = 0;
    let resumeCount = 0;
    let failResume = false;
    let clearCacheCount = 0;
    let cliUpdateGate: Promise<void> | null = null;
    let gitDirtyOutput = '';
    let gitAhead = 0;
    let gitBehind = 2;
    let failGitFetch = false;
    let gitFetchCalls = 0;
    let mutateLockfileOnPull = false;
    let dirtyDuringBuild = false;
    let failCliUpdate = false;
    let failWebuiBuild = false;
    let cliSizeCalls = 0;
    const executedCmds: string[] = [];
    const restartModes: string[] = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      getStatus: () => ({ connected: true, serverName: 'Antigravity ACP', version: acpVersion, stderrTail: [] }),
      async stopForMaintenance() {
        stopCount += 1;
      },
      async resumeAfterMaintenance() {
        resumeCount += 1;
        if (failResume) throw new Error('spawn ENOENT');
      },
    });
    const fakeCli = {
      clearVersionCache() {
        clearCacheCount += 1;
      },
      async getVersion() {
        return cliVersion;
      },
      getDefaultSessionOptions: () => ({
        configOptions: [],
        modes: { currentModeId: 'default', availableModes: [] },
      }),
      getCachedUsage: () => null,
      async getUsage() {
        return { fetchedAt: new Date().toISOString(), groups: [] };
      },
      async runInfoCommand(cmd: string) {
        return { command: cmd, status: 'SUCCESS', response: 'ok' };
      },
      async getConversationSizes() {
        cliSizeCalls += 1;
        return new Map<string, string>();
      },
    };
    const fakeSessions = {
      hasAnyActiveWork: () => busy,
      getLearnedDefaults: () => ({}),
      listSessions: async () => [],
      loadOrGetSession: async () => {
        throw new Error('ACP client is paused during CLI update');
      },
    };

    let gitHeadOid = 'aaa1111222233334444555566667777888899990';
    const fakeRunner: CommandRunner = async (command, args, options) => {
      executedCmds.push(`${path.basename(command)} ${args.join(' ')}`);
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'symbolic-ref' && args[1] === '-q' && args[2] === 'HEAD') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${gitHeadOid}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: 'bbb2222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short' && (args[2] === 'HEAD' || args[2] === gitHeadOid)) return { stdout: `${gitHeadOid.slice(0, 7)}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short' && args[2] === 'origin/main') return { stdout: 'bbb2222\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'merge-base' && args[1] === '--is-ancestor') return { stdout: '', stderr: '' };
        if (sub === 'status') return { stdout: gitDirtyOutput, stderr: '' };
        if (sub === 'fetch') {
          gitFetchCalls += 1;
          assert.deepEqual(args, ['fetch', '--quiet', '--', 'origin']);
          if (failGitFetch) {
            throw Object.assign(new Error('fetch failed'), {
              stderr: 'fatal: unable to access https://ghp_leak@github.com/kjqg-cn/agy-webui.git/',
            });
          }
          return { stdout: '', stderr: '' };
        }
        if (sub === 'rev-list') return { stdout: `${gitAhead}\t${gitBehind}\n`, stderr: '' };
        if (sub === 'show' && args[1] === 'origin/main:package.json') {
          return { stdout: JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), stderr: '' };
        }
        if (sub === 'log') return { stdout: 'bbb2222\tfeat: release 0.2.0\nccc3333\tfix: minor bug\n', stderr: '' };
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
          const stageDir = args[wtIdx + 3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(
            path.join(stageDir, 'package-lock.json'),
            mutateLockfileOnPull ? '{"lockfileVersion":3,"rev":2}' : '{"lockfileVersion":3,"rev":1}',
            'utf8'
          );
          return { stdout: `Preparing worktree (detached HEAD)\n`, stderr: '' };
        }
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') {
          return { stdout: '', stderr: '' };
        }
        if (sub === 'update-ref') {
          const newOid = args[args.length - 2];
          const oldOid = args[args.length - 1];
          if (oldOid !== gitHeadOid) {
            throw Object.assign(new Error('cas mismatch'), {
              stderr: `fatal: update_ref failed: is at ${gitHeadOid} but expected ${oldOid}`,
            });
          }
          gitHeadOid = newOid;
          return { stdout: '', stderr: '' };
        }
        if (sub === 'read-tree') {
          const toOid = args[args.length - 1];
          if (toOid === 'bbb2222333344445555666677778888999900001') {
            await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
            if (mutateLockfileOnPull) {
              await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}', 'utf8');
            }
            gitBehind = 0;
          } else {
            await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
            gitBehind = 2;
          }
          return { stdout: '', stderr: '' };
        }
      }
      if (command === 'agy.exe' && args[0] === 'update') {
        if (cliUpdateGate) {
          await cliUpdateGate;
        }
        if (failCliUpdate) {
          throw Object.assign(new Error('network error'), { stderr: 'connect timeout http://u:p@127.0.0.1:7890' });
        }
        acpVersion = '1.5.22';
        cliVersion = '1.5.22';
        return { stdout: '\u001b[32mUpdated agy from 1.5.21 to 1.5.22\u001b[0m\n', stderr: '' };
      }
      if (args.includes('ci')) {
        const cwdDir = options.cwd || tmpDir;
        await fs.mkdir(path.join(cwdDir, 'node_modules'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'node_modules', 'marker.txt'), 'new-deps', 'utf8');
        return { stdout: 'ci ok\n', stderr: '' };
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || tmpDir;
        const targetClientDir = path.join(cwdDir, 'dist', 'client');
        const targetServerDir = path.join(cwdDir, 'dist', 'server', 'server');
        await fs.rm(targetClientDir, { recursive: true, force: true });
        if (failWebuiBuild) {
          throw Object.assign(new Error('tsc failed'), { stderr: 'TS2322 build error' });
        }
        if (dirtyDuringBuild) {
          gitDirtyOutput = ' M server/local-edit.ts\n';
        }
        await fs.mkdir(targetClientDir, { recursive: true });
        await fs.mkdir(targetServerDir, { recursive: true });
        await fs.writeFile(path.join(targetClientDir, 'index.html'), '<html>new-bundle</html>', 'utf8');
        await fs.writeFile(path.join(targetServerDir, 'index.js'), 'export const ok = true;\n', 'utf8');
        await writeTestBaseBuildInfo(cwdDir, 'bbb2222333344445555666677778888999900001', '0.2.0', false);
        return { stdout: 'build ok\n', stderr: '' };
      }
      if (args[0] === '--check') {
        return { stdout: '', stderr: '' };
      }
      if (args.includes('--self-check')) {
        return { stdout: 'AGY_SELF_CHECK_OK 0.2.0\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const config = {
      host: '127.0.0.1',
      port: 3080,
      agyBin: 'agy.exe',
      agySettingsPath: '/nonexistent',
      projectRoot: tmpDir,
      childEnv: process.env,
      enableSelfUpdate: false,
      selfUpdateRestartMode: 'exit' as const,
      processPerSession: false,
    } as unknown as ServerConfig;

    const testBootId = 'boot-test-001';
    let remoteCliTag = '1.5.22';
    let rateLimitGithubApi = false;
    let cliWebFallbackCalls = 0;
    let webuiReleaseApiCalls = 0;

    // Pure semver helpers (including R13-04 hyphenated prerelease labels)
    assert.equal(normalizeSemverTag('v1.5.22'), '1.5.22');
    assert.equal(normalizeSemverTag('1.5.22-rc.1+build4'), '1.5.22-rc.1');
    assert.equal(normalizeSemverTag('not-a-ver'), null);
    assert.equal(compareSemver('1.5.22', '1.5.21'), 1);
    assert.equal(compareSemver('1.5.22', '1.5.22'), 0);
    assert.equal(compareSemver('1.5.22-rc.1', '1.5.22'), -1);
    assert.equal(compareSemver('1.10.0', '1.5.99'), 1);
    assert.equal(compareSemver('1.5.22-rc-2', '1.5.22-rc-1'), 1);
    assert.equal(compareSemver('1.5.22-rc-1', '1.5.22-rc-2'), -1);
    assert.equal(compareSemver('1.5.22-rc-1', '1.5.22-rc-1'), 0);
    assert.equal(compareSemver('1.5.22-rc-1.10', '1.5.22-rc-1.2'), 1);

    const fakeFetchRemote: RemoteHttpFetcher = async (url) => {
      if (url.includes('api.github.com/repos/google-antigravity/antigravity-cli/releases/latest')) {
        if (rateLimitGithubApi) {
          return { status: 403, body: '{"message":"API rate limit exceeded"}' };
        }
        return {
          status: 200,
          body: JSON.stringify({
            tag_name: remoteCliTag,
            html_url: `https://github.com/google-antigravity/antigravity-cli/releases/tag/${remoteCliTag}`,
            published_at: '2026-12-02T07:05:10Z',
            body: `- Release ${remoteCliTag}\n- Added agy usage`,
          }),
        };
      }
      if (url.includes('github.com/google-antigravity/antigravity-cli/releases/latest')) {
        cliWebFallbackCalls += 1;
        return { status: 200, body: JSON.stringify({ tag_name: remoteCliTag }) };
      }
      if (url.includes('api.github.com/repos/kjqg-cn/agy-webui/releases/latest')) {
        webuiReleaseApiCalls += 1;
        return {
          status: 200,
          body: JSON.stringify({
            tag_name: 'v0.2.0',
            html_url: 'https://github.com/kjqg-cn/agy-webui/releases/tag/v0.2.0',
            published_at: '2026-12-02T08:00:00Z',
            body: '- Added updates center and file history navigation',
          }),
        };
      }
      return { status: 404, body: '{}' };
    };

    const updates = new UpdateService(
      config,
      fakeAcp as unknown as AcpClient,
      fakeCli as unknown as CliBridge,
      fakeSessions as unknown as SessionManager,
      {
        runCommand: fakeRunner,
        fetchRemote: fakeFetchRemote,
        onRestart: (mode) => restartModes.push(mode),
        restartDelayMs: 25,
        cacheTtlMs: 60_000,
        errorCacheTtlMs: 20,
        bootId: testBootId,
        runningWebuiVersion: '0.1.0',
      }
    );

    const auth = new AuthService('update-service-test-token-1234');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: fakeCli as unknown as CliBridge,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: fakeSessions as unknown as SessionManager,
        updates,
        bootId: testBootId,
        webuiVersion: '0.1.0',
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: 'Bearer update-service-test-token-1234' };

    const waitForJobDone = async () => {
      for (let i = 0; i < 60; i++) {
        const res = await fetch(`${base}/api/updates/status`, { headers });
        assert.equal(res.status, 200);
        const job = (await res.json()) as {
          state: string;
          kind: string | null;
          bootId?: string;
          fromVersion?: string;
          toVersion?: string;
          updated?: boolean;
          restarting?: boolean;
          output?: string;
          error?: string;
          warning?: string;
          rolledBack?: boolean;
        };
        if (job.state !== 'running') return job;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error('Timed out waiting for async update job');
    };

    try {
      // 1. R10-04 + R10-05: Transient git fetch error redacts credentials and expires after short errorCacheTtlMs (20ms)
      failGitFetch = true;
      const errCheck = await fetch(`${base}/api/updates/check`, { headers });
      assert.equal(errCheck.status, 200);
      const errCheckData = (await errCheck.json()) as { webui: { error?: string } };
      assert.ok(errCheckData.webui.error?.includes('https://***@github.com/'));
      assert.ok(!errCheckData.webui.error?.includes('ghp_leak'));
      assert.equal(gitFetchCalls, 1);

      failGitFetch = false;
      await new Promise((r) => setTimeout(r, 35));
      const checkRes = await fetch(`${base}/api/updates/check`, { headers });
      assert.equal(checkRes.status, 200);
      assert.equal(gitFetchCalls, 2);
      const checkData = (await checkRes.json()) as {
        webui: {
          currentVersion: string;
          latestVersion: string;
          behindCount: number;
          hasUpdate: boolean;
          canFastForward: boolean;
          commits: Array<{ hash: string }>;
          releaseVersion?: string | null;
          releaseNotes?: string | null;
        };
        cli: { currentVersion: string; latestVersion: string | null; hasUpdate: boolean; releaseNotes?: string | null; releaseUrl: string };
      };
      assert.equal(checkData.webui.currentVersion, '0.1.0');
      assert.equal(checkData.webui.latestVersion, '0.2.0');
      assert.equal(checkData.webui.behindCount, 2);
      assert.equal(checkData.webui.hasUpdate, true);
      assert.equal(checkData.webui.canFastForward, true);
      assert.equal(checkData.webui.commits.length, 2);
      assert.equal(checkData.webui.releaseVersion, '0.2.0');
      assert.ok(checkData.webui.releaseNotes?.includes('file history navigation'));
      assert.equal(checkData.cli.currentVersion, '1.5.21');
      assert.equal(checkData.cli.latestVersion, '1.5.22');
      assert.equal(checkData.cli.hasUpdate, true);
      assert.ok(checkData.cli.releaseNotes?.includes('Added agy usage'));
      assert.ok(checkData.cli.releaseUrl.includes('google-antigravity/antigravity-cli/releases/tag/1.5.22'));

      // GitHub REST API 403 rate-limit falls back cleanly to github.com/releases/latest JSON
      rateLimitGithubApi = true;
      const beforeFbCalls = cliWebFallbackCalls;
      const fbRes = await fetch(`${base}/api/updates/check?refresh=1`, { headers });
      assert.equal(fbRes.status, 200);
      const fbData = (await fbRes.json()) as { cli: { latestVersion: string | null; hasUpdate: boolean } };
      assert.equal(fbData.cli.latestVersion, '1.5.22');
      assert.equal(fbData.cli.hasUpdate, true);
      assert.equal(cliWebFallbackCalls - beforeFbCalls, 1);
      rateLimitGithubApi = false;

      // R13-03: Unknown or non-SemVer local CLI version surfaces explicit error (never false "up-to-date" / 200)
      acpVersion = 'unknown';
      cliVersion = 'unknown';
      const unkCheckRes = await fetch(`${base}/api/updates/check?refresh=1`, { headers });
      assert.equal(unkCheckRes.status, 200);
      const unkCheckData = (await unkCheckRes.json()) as {
        cli: { hasUpdate: boolean; latestVersion: string | null; releaseNotes?: string | null; error?: string };
      };
      assert.equal(unkCheckData.cli.hasUpdate, false);
      assert.equal(unkCheckData.cli.latestVersion, '1.5.22');
      assert.ok(unkCheckData.cli.releaseNotes?.includes('Added agy usage'));
      assert.ok(unkCheckData.cli.error?.includes('未能识别本机 Antigravity CLI 版本号'));
      const unkCliUpdateRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(unkCliUpdateRes.status, 502);
      assert.equal(updates.isUpdating(), false);
      acpVersion = '1.5.21';
      cliVersion = '1.5.21';

      // 2. R10-02: CLI update rejects 409 while busy; skips blindly running `agy update` when up-to-date;
      //    returns 202 when newer release exists and enforces 503 maintenance locks while running
      busy = true;
      const busyCliRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(busyCliRes.status, 409);
      busy = false;

      // Already up-to-date -> returns 200 immediately WITHOUT pausing ACP or executing agy update!
      remoteCliTag = '1.5.21';
      const upToDateCliRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(upToDateCliRes.status, 200);
      const upToDateCli = (await upToDateCliRes.json()) as { ok: boolean; job: { state: string; updated?: boolean } };
      assert.equal(upToDateCli.ok, true);
      assert.equal(upToDateCli.job.state, 'succeeded');
      assert.equal(upToDateCli.job.updated, false);
      assert.equal(stopCount, 0);
      remoteCliTag = '1.5.22';

      // Failure still resumes ACP cleanly & redacts proxy URL creds (deterministic gate avoids fixed-ms timing flakes)
      failCliUpdate = true;
      let releaseCliUpdate!: () => void;
      cliUpdateGate = new Promise<void>((resolve) => {
        releaseCliUpdate = resolve;
      });
      const failStartRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(failStartRes.status, 202);

      // While CLI update is in flight: new session, prompt, /usage, /cli/*, /sessions, & uncached /sessions/:id all return 503!
      const [blockedSess, blockedPrompt, blockedUsage, blockedCliInfo, listWhileCli, loadWhileCli] = await Promise.all([
        fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: tmpDir }),
        }),
        fetch(`${base}/api/sessions/sess-1/prompt`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hello' }),
        }),
        fetch(`${base}/api/usage`, { headers }),
        fetch(`${base}/api/cli/help`, { headers }),
        fetch(`${base}/api/sessions`, { headers }),
        fetch(`${base}/api/sessions/uncached-1`, { headers }),
      ]);
      assert.equal(blockedSess.status, 503);
      assert.equal(blockedPrompt.status, 503);
      assert.equal(blockedUsage.status, 503);
      assert.equal(blockedCliInfo.status, 503);
      assert.equal(listWhileCli.status, 503);
      assert.equal(loadWhileCli.status, 503);
      assert.equal(cliSizeCalls, 0);

      releaseCliUpdate();
      const failCliJob = await waitForJobDone();
      assert.equal(failCliJob.state, 'failed');
      assert.ok(failCliJob.output?.includes('http://***@127.0.0.1:7890'));
      assert.ok(!failCliJob.output?.includes('u:p'));
      assert.equal(stopCount, 1);
      assert.equal(resumeCount, 1);
      failCliUpdate = false;
      cliUpdateGate = null;

      // R10-06: CLI update succeeds but resumeAfterMaintenance fails -> surfaces warning field!
      failResume = true;
      const warnStartRes = await fetch(`${base}/api/updates/cli`, { method: 'POST', headers });
      assert.equal(warnStartRes.status, 202);
      const warnJob = await waitForJobDone();
      assert.equal(warnJob.state, 'succeeded');
      assert.equal(warnJob.fromVersion, '1.5.21');
      assert.equal(warnJob.toVersion, '1.5.22');
      assert.equal(warnJob.updated, true);
      assert.equal(warnJob.output, 'Updated agy from 1.5.21 to 1.5.22');
      assert.ok(warnJob.warning?.includes('spawn ENOENT'));
      assert.equal(stopCount, 2);
      assert.equal(resumeCount, 2);
      assert.equal(clearCacheCount, 2);
      failResume = false;

      // 3. WebUI self-update gates: 403 disabled, 409 dirty, 409 ahead
      const disabledRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(disabledRes.status, 403);

      config.enableSelfUpdate = true;
      gitDirtyOutput = ' M server/routes.ts\n';
      const dirtyRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(dirtyRes.status, 409);
      gitDirtyOutput = '';

      gitAhead = 1;
      const aheadRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(aheadRes.status, 409);
      gitAhead = 0;

      // 4. R10-02 + R13-02 + R01-05: Build failure inside isolated staging worktree NEVER touches live dist/,
      //    live node_modules/, or HEAD, and startWebuiUpdate() MUST NOT call GitHub Releases API!
      const webuiReleaseCallsBeforeUpdate = webuiReleaseApiCalls;
      mutateLockfileOnPull = true;
      failWebuiBuild = true;
      executedCmds.length = 0;
      const rbStartRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(rbStartRes.status, 202);
      const rbJob = await waitForJobDone();
      assert.equal(rbJob.state, 'failed');
      assert.equal(rbJob.rolledBack, true);
      assert.ok(rbJob.error?.includes('均未受影响'));
      assert.equal(await fs.readFile(path.join(distClientDir, 'index.html'), 'utf8'), '<html>old-bundle</html>');
      assert.equal(await fs.readFile(path.join(liveNodeModulesDir, 'marker.txt'), 'utf8'), 'old-deps');
      assert.equal(readPackageVersionFromDisk(tmpDir), '0.1.0');
      assert.ok(!executedCmds.some((c) => c.includes('git merge') || c.includes('git reset')));
      assert.equal(restartModes.length, 0);
      assert.equal(webuiReleaseApiCalls, webuiReleaseCallsBeforeUpdate);
      failWebuiBuild = false;

      // R01-05: Concurrent local tracked edit mid-build aborts cleanly without running git reset --hard!
      dirtyDuringBuild = true;
      executedCmds.length = 0;
      const midDirtyStart = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(midDirtyStart.status, 202);
      const midDirtyJob = await waitForJobDone();
      assert.equal(midDirtyJob.state, 'failed');
      assert.equal(midDirtyJob.rolledBack, true);
      assert.ok(midDirtyJob.error?.includes('保留您的本地修改'));
      assert.ok(!executedCmds.some((c) => c.includes('git merge') || c.includes('git reset')));
      dirtyDuringBuild = false;
      gitDirtyOutput = '';

      // 5. R10-01 + R10-02 + R01-05 + R15-02: Clean retry succeeds -> packages isolated release & switches pointer atomically
      //    WITHOUT mutating repoRoot Git refs, working tree, dist/, or node_modules/!
      mutateLockfileOnPull = true;
      executedCmds.length = 0;
      const okStartRes = await fetch(`${base}/api/updates/webui`, { method: 'POST', headers });
      assert.equal(okStartRes.status, 202);
      const okJob = await waitForJobDone();
      assert.equal(webuiReleaseApiCalls, webuiReleaseCallsBeforeUpdate);
      assert.equal(okJob.state, 'restarting');
      assert.equal(okJob.bootId, testBootId);
      assert.equal(okJob.updated, true);
      assert.equal(okJob.restarting, true);
      assert.equal(okJob.fromVersion, '0.1.0');
      assert.equal(okJob.toVersion, '0.2.0');
      assert.ok(executedCmds.some((c) => c.includes('worktree add --detach')));
      assert.ok(!executedCmds.some((c) => c.includes('git update-ref') || c.includes('git read-tree')));
      assert.ok(executedCmds.some((c) => c.includes(' ci')));
      assert.ok(executedCmds.some((c) => c.includes(' run build')));
      // Live base checkout remains completely untouched
      assert.equal(await fs.readFile(path.join(distClientDir, 'index.html'), 'utf8'), '<html>old-bundle</html>');
      assert.equal(await fs.readFile(path.join(liveNodeModulesDir, 'marker.txt'), 'utf8'), 'old-deps');
      // Isolated release directory + active release pointer contain the verified v0.2.0 build
      const activePtr = readActiveReleasePointer(tmpDir);
      assert.ok(activePtr, 'Active release pointer must be written and valid');
      assert.equal(activePtr.targetHead, 'bbb2222333344445555666677778888999900001');
      assert.equal(activePtr.version, '0.2.0');
      const relDir = path.join(tmpDir, RELEASES_DIR_NAME, activePtr.releaseDirName);
      assert.equal(await fs.readFile(path.join(relDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>new-bundle</html>');
      assert.equal(await fs.readFile(path.join(relDir, 'node_modules', 'marker.txt'), 'utf8'), 'new-deps');

      // Critical R10-01 invariant: old process's /api/status MUST still report frozen 0.1.0 + old bootId (not 0.2.0!)
      const statusBeforeExitRes = await fetch(`${base}/api/status`, { headers });
      assert.equal(statusBeforeExitRes.status, 200);
      const statusBeforeExit = (await statusBeforeExitRes.json()) as { bootId?: string; webuiVersion?: string };
      assert.equal(statusBeforeExit.bootId, testBootId);
      assert.equal(statusBeforeExit.webuiVersion, '0.1.0');
      assert.equal(readWebuiVersion(tmpDir), '0.1.0');
      assert.equal(readPackageVersionFromDisk(relDir), '0.2.0');

      await new Promise((r) => setTimeout(r, 45));
      assert.deepEqual(restartModes, ['exit']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R13-01: fetchGitHubHttpsText enforces host/port allowlist and hard timeout on hanging proxy TLS handshake without wedging UpdateService', async () => {
  // 1. Strict HTTPS + GitHub host + port 443 allowlist
  await assert.rejects(
    () => fetchGitHubHttpsText('http://api.github.com/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://example.com/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://api.github.com:8443/repos/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );
  await assert.rejects(
    () => fetchGitHubHttpsText('https://github.com:80/a/b', {}, {}, 500),
    /Blocked disallowed remote update URL/
  );

  // 2. Real local loopback HTTP CONNECT proxy simulating stalled TLS handshake & premature TLS socket close
  let closeAfterConnect = false;
  let connectCount = 0;
  const openSockets = new Set<import('node:stream').Duplex>();
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (_req, socket) => {
    connectCount += 1;
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (closeAfterConnect) {
      socket.end();
    }
    // Otherwise keep socket open silently to simulate an upstream TLS handshake stall
  });

  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const { port: proxyPort } = proxyServer.address() as { port: number };
  const proxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` };

  try {
    // 2a. Stalled TLS handshake after `200 Connection Established` must reject within timeoutMs
    const stallStart = Date.now();
    await assert.rejects(
      () =>
        fetchGitHubHttpsText(
          'https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest',
          {},
          proxyEnv,
          200
        ),
      /timeout/i
    );
    const stallElapsed = Date.now() - stallStart;
    assert.ok(stallElapsed < 1500, `Expected proxy TLS timeout < 1500ms, got ${stallElapsed}ms`);

    // 2b. Proxy closing TCP socket immediately after 200 CONNECT fails fast (without hanging)
    closeAfterConnect = true;
    const closeStart = Date.now();
    await assert.rejects(
      () =>
        fetchGitHubHttpsText(
          'https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest',
          {},
          proxyEnv,
          3000
        ),
      /closed|disconnected|ECONNRESET|socket|TLS/i
    );
    const closeElapsed = Date.now() - closeStart;
    assert.ok(closeElapsed < 1500, `Expected immediate close rejection < 1500ms, got ${closeElapsed}ms`);
    closeAfterConnect = false;

    // 2c. End-to-end UpdateService: hanging proxy must NOT wedge updateInFlight or inFlightCheck
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1301-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
      const hangingConfig = {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        childEnv: proxyEnv,
        enableSelfUpdate: false,
        selfUpdateRestartMode: 'exit' as const,
        processPerSession: false,
      } as unknown as ServerConfig;
      const fakeAcp = {
        getStatus: () => ({ connected: true, serverName: 'Antigravity ACP', version: '1.5.21', stderrTail: [] }),
      };
      const fakeCli = {
        async getVersion() {
          return '1.5.21';
        },
      };
      const fakeSessions = {
        hasAnyActiveWork: () => false,
      };
      const fakeGitRunner: CommandRunner = async () => ({ stdout: 'false\n', stderr: '' });

      const hangingUpdates = new UpdateService(
        hangingConfig,
        fakeAcp as unknown as AcpClient,
        fakeCli as unknown as CliBridge,
        fakeSessions as unknown as SessionManager,
        {
          runCommand: fakeGitRunner,
          fetchRemote: (url, headers, timeoutMs) =>
            fetchGitHubHttpsText(url, headers, proxyEnv, Math.min(timeoutMs, 200)),
          errorCacheTtlMs: 1,
        }
      );

      // startCliUpdate fails cleanly and MUST release updateInFlight lock
      await assert.rejects(() => hangingUpdates.startCliUpdate(), /检查 CLI 远端最新版本失败/);
      assert.equal(hangingUpdates.isUpdating(), false);

      // checkUpdates fails cleanly and MUST release inFlightCheck so subsequent refresh attempts run fresh
      const connectsBeforeCheck = connectCount;
      const check1 = await hangingUpdates.checkUpdates(true);
      assert.ok(check1.cli.error?.includes('timeout'));
      assert.equal(hangingUpdates.isUpdating(), false);
      assert.ok(connectCount > connectsBeforeCheck);

      const connectsBeforeRetry = connectCount;
      const check2 = await hangingUpdates.checkUpdates(true);
      assert.ok(check2.cli.error?.includes('timeout'));
      assert.ok(connectCount > connectsBeforeRetry, 'inFlightCheck should have cleared so retry hits proxy again');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    for (const sock of openSockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test('R14-01, R14-04 & R14-05: monotonic stateVersion across eviction, evicted idempotency trust guard, no-credits cooldown, and missing server dist guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r14-'));
  try {
    // 1. R14-01 & R14-05a: Session stateVersion never regresses after idle eviction,
    //    and evicted idempotency hits STILL enforce current workspace trust!
    let trusted = true;
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () =>
        trusted
          ? [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }]
          : [],
      assertTrusted: (raw: string) => {
        if (!trusted || normalizeWorkspacePath(raw) !== norm) {
          throw new Error(`Workspace is not in trustedWorkspaces allowlist: ${raw}`);
        }
        return { id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const };
      },
    };
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-v1', cwd: tmpDir, title: 'S1' },
              { sessionId: 's-v2', cwd: tmpDir, title: 'S2' },
            ],
          };
        }
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        return {};
      },
    });
    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      maxIdleSessions: 1,
    });

    await mgr.loadOrGetSession('s-v1', tmpDir);
    const ack = await mgr.acceptAndStartPrompt('s-v1', 'hello', [], [], tmpDir, undefined, 'cm_r14_evict_01');
    await ack.completion;
    const verBeforeEvict = mgr.getCachedSnapshot('s-v1')?.stateVersion ?? 0;
    assert.ok(verBeforeEvict >= 2);

    // Loading s-v2 evicts idle s-v1 (maxIdleSessions = 1)
    await mgr.loadOrGetSession('s-v2', tmpDir);
    assert.equal(mgr.getCachedSnapshot('s-v1'), null);

    // Reloading s-v1 MUST continue monotonically above verBeforeEvict (never regress to 0!)
    const reloadedSnap = await mgr.loadOrGetSession('s-v1', tmpDir);
    assert.ok(
      (reloadedSnap.stateVersion ?? 0) > verBeforeEvict,
      `Expected reloaded stateVersion > ${verBeforeEvict}, got ${reloadedSnap.stateVersion}`
    );

    // Evict s-v1 again, revoke workspace trust, and retry with cached clientMessageId -> MUST reject!
    await mgr.loadOrGetSession('s-v2', tmpDir);
    assert.equal(mgr.getCachedSnapshot('s-v1'), null);
    trusted = false;
    await assert.rejects(
      () => mgr.acceptAndStartPrompt('s-v1', 'hello', [], [], tmpDir, undefined, 'cm_r14_evict_01'),
      /not in trustedWorkspaces/
    );

    // 2. R14-04: CliBridge.ensureCredits caches `undefined` (no-Credits account) & short error backoff
    const cfg = {
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
      proxySummary: 'none',
    } as unknown as ServerConfig;
    const cliNoCredits = new CliBridge(cfg);
    let creditsCalls = 0;
    let failCredits = false;
    (cliNoCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = async (
      cmd: string
    ) => {
      if (cmd === 'usage') {
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: { groups: [{ name: 'Gemini', buckets: [] }] },
        };
      }
      if (cmd === 'credits') {
        creditsCalls += 1;
        if (failCredits) {
          return { command: 'credits', status: 'ERROR', response: '', error: 'upstream 503' };
        }
        return { command: 'credits', status: 'SUCCESS', response: 'none', data: {} };
      }
      return { command: cmd, status: 'SUCCESS', response: 'ok' };
    };

    // Passive refresh populates usage only; first explicit refresh calls credits once and caches undefined
    await cliNoCredits.refreshUsageIfStale();
    assert.equal(creditsCalls, 0);
    const u1 = await cliNoCredits.getUsage(true, true);
    assert.equal(u1.credits, undefined);
    assert.equal(creditsCalls, 1);
    // Second explicit refresh within 60s cooldown MUST NOT re-spawn /credits!
    await cliNoCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);

    // Error backoff on /credits prevents rapid hammering
    const cliErrCredits = new CliBridge(cfg);
    creditsCalls = 0;
    failCredits = true;
    (cliErrCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = (
      cliNoCredits as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }
    ).executeInfoCommand;
    await cliErrCredits.refreshUsageIfStale();
    await cliErrCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);
    await cliErrCredits.getUsage(true, true);
    assert.equal(creditsCalls, 1);

    // 3. R14-05b: UpdateService aborts staging swap when dist/server/server/index.js existed before but is missing in staging
    const updRoot = path.join(tmpDir, 'upd');
    await fs.mkdir(path.join(updRoot, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(updRoot, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(updRoot, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(updRoot, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'server', 'server', 'index.js'), 'export const oldSrv = true;\n', 'utf8');
    await writeTestBaseBuildInfo(updRoot, 'aaa1111222233334444555566667777888899990', '0.1.0');

    const incompleteBuildRunner: CommandRunner = async (command, args, options) => {
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'aaa1111222233334444555566667777888899990\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: 'bbb2222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short') return { stdout: 'aaa1111\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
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
        // Deliberately write client index.html ONLY (omit dist/server/server/index.js!)
        const cwdDir = options.cwd || updRoot;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new</html>', 'utf8');
        return { stdout: 'partial build\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const upd = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: updRoot,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: incompleteBuildRunner }
    );

    await upd.startWebuiUpdate();
    const finalStatus = await waitForUpdateTerminalState(upd, { label: 'R14-05 missing server dist' });
    assert.equal(finalStatus.state, 'failed');
    assert.equal(finalStatus.rolledBack, true);
    assert.match(finalStatus.error || '', /dist\/server\/server\/index\.js/);
    assert.equal(
      await fs.readFile(path.join(updRoot, 'dist', 'server', 'server', 'index.js'), 'utf8'),
      'export const oldSrv = true;\n'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-04 & R08-11: UpdateService probes candidate via real Node --self-check, preserves backup until listen cleanup, and aborts CLI update when ACP fails to exit', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0804-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'dist', 'server', 'server', 'index.js'), 'export const v = 1;\n', 'utf8');

    let injectBrokenImport = true;
    let mergeCalls = 0;
    let probeHead = '1111111222233334444555566667777888899990';
    await writeTestBaseBuildInfo(tmpDir, probeHead, '0.1.0');
    const realNodeProbeRunner: CommandRunner = async (command, args, options) => {
      if (command === process.execPath && (args[0] === '--check' || args.includes('--self-check'))) {
        // Execute REAL Node for both `--check` and `--self-check`!
        const { stdout, stderr } = await execFileAsync(command, args, {
          cwd: options.cwd,
          env: options.env,
          timeout: options.timeoutMs,
          windowsHide: true,
        });
        return { stdout, stderr };
      }
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'symbolic-ref' && args[1] === '-q' && args[2] === 'HEAD') return { stdout: 'refs/heads/main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${probeHead}\n`, stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: '2222222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--short') return { stdout: `${probeHead.slice(0, 7)}\n`, stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'merge-base' && args[1] === '--is-ancestor') return { stdout: '', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        if (sub === 'update-ref') {
          mergeCalls += 1;
          probeHead = args[args.length - 2];
          return { stdout: '', stderr: '' };
        }
        if (sub === 'read-tree') {
          await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          return { stdout: '', stderr: '' };
        }
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
          const stageDir = args[wtIdx + 3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0', type: 'module' }), 'utf8');
          await fs.writeFile(path.join(stageDir, 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') {
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        const cwdDir = options.cwd || tmpDir;
        await fs.mkdir(path.join(cwdDir, 'dist', 'client'), { recursive: true });
        await fs.mkdir(path.join(cwdDir, 'dist', 'server', 'server'), { recursive: true });
        await fs.writeFile(path.join(cwdDir, 'dist', 'client', 'index.html'), '<html>new</html>', 'utf8');
        // Syntactically valid JS that passes `node --check`, but fails runtime ESM import during `--self-check`!
        const entryCode = injectBrokenImport
          ? "import './missing-runtime-dep.js';\nconsole.log('AGY_SELF_CHECK_OK 0.2.0');\n"
          : "if (process.argv.includes('--self-check')) { console.log('AGY_SELF_CHECK_OK 0.2.0'); process.exit(0); }\n";
        await fs.writeFile(path.join(cwdDir, 'dist', 'server', 'server', 'index.js'), entryCode, 'utf8');
        await writeTestBaseBuildInfo(cwdDir, '2222222333344445555666677778888999900001', '0.2.0', false);
        return { stdout: 'built\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    let restartCalled = 0;
    let agyUpdateCalled = 0;
    let cliMaintBlocked = false;
    const cliMaintTransitions: boolean[] = [];
    let waitForIdleCalls = 0;
    const upd = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      {
        getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.21', stderrTail: [] }),
        async stopForMaintenance() {
          throw new Error('Failed to confirm old agy acp process (pid=99999) exited');
        },
        async resumeAfterMaintenance() {},
      } as unknown as AcpClient,
      {
        async getVersion() {
          return '1.5.21';
        },
        setMaintenanceBlocked(blocked: boolean) {
          cliMaintBlocked = blocked;
          cliMaintTransitions.push(blocked);
        },
        async waitForIdle() {
          waitForIdleCalls += 1;
          return true;
        },
        clearVersionCache() {},
      } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: async (cmd, args, opts) => {
          if (args[0] === 'update') {
            agyUpdateCalled += 1;
          }
          return realNodeProbeRunner(cmd, args, opts);
        },
        fetchRemote: async () => ({
          status: 200,
          body: JSON.stringify({
            tag_name: '1.5.22',
            html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.22',
            body: 'new cli',
          }),
        }),
        onRestart: () => {
          restartCalled += 1;
        },
        restartDelayMs: 10,
      }
    );

    // 1. Fault-injected missing runtime dependency: real `node --check` passes, real `--self-check` fails BEFORE swap!
    await upd.startWebuiUpdate();
    const failedJob = await waitForUpdateTerminalState(upd, {
      waitWhileUpdating: true,
      label: 'R08-04 failed self-check',
    });
    assert.equal(failedJob.state, 'failed');
    assert.equal(failedJob.rolledBack, true);
    assert.match(failedJob.error || '', /ERR_MODULE_NOT_FOUND|missing-runtime-dep/);
    assert.equal(mergeCalls, 0);
    assert.equal(restartCalled, 0);
    assert.equal(await fs.readFile(path.join(tmpDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>old</html>');
    assert.equal(
      await fs
        .access(path.join(tmpDir, PENDING_UPDATE_MARKER_FILE))
        .then(() => true)
        .catch(() => false),
      false
    );

    // 2. R08-11: CLI update aborts cleanly BEFORE running `agy update` if ACP fails to confirm exit!
    await upd.startCliUpdate();
    const cliFailed = await waitForUpdateTerminalState(upd, {
      waitWhileUpdating: true,
      label: 'R08-11 CLI update ACP exit abort',
    });
    assert.equal(cliFailed.state, 'failed');
    assert.equal(agyUpdateCalled, 0);
    assert.equal(waitForIdleCalls, 1);
    assert.ok(cliMaintTransitions.length >= 2);
    assert.equal(cliMaintTransitions[0], true);
    assert.equal(cliMaintTransitions[cliMaintTransitions.length - 1], false);
    assert.equal(cliMaintBlocked, false);
    assert.equal(upd.isUpdating(), false);
    assert.match(cliFailed.error || '', /pid=99999/);

    // 3. Valid candidate passes real `--self-check` -> activates isolated release & retains pending marker until listen cleanup!
    injectBrokenImport = false;
    await upd.startWebuiUpdate();
    const okJob = await waitForUpdateTerminalState(upd, { label: 'R08-04 successful self-check' });
    assert.equal(okJob.state, 'restarting', `Unexpected failure: ${okJob.error || okJob.output}`);
    assert.equal(mergeCalls, 0, 'Isolated release switch must NEVER mutate repoRoot Git refs');

    const markerPath = path.join(tmpDir, PENDING_UPDATE_MARKER_FILE);
    const marker = JSON.parse(await fs.readFile(markerPath, 'utf8')) as {
      storageMode: string;
      releaseDirName: string;
      prevHead: string;
      targetHead: string;
    };
    assert.equal(marker.storageMode, 'release');
    assert.equal(marker.prevHead, '1111111222233334444555566667777888899990');
    assert.equal(marker.targetHead, '2222222333344445555666677778888999900001');
    const relDir = path.join(tmpDir, RELEASES_DIR_NAME, marker.releaseDirName);
    assert.equal(await fs.readFile(path.join(relDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>new</html>');
    // Base checkout dist remains untouched as fallback
    assert.equal(await fs.readFile(path.join(tmpDir, 'dist', 'client', 'index.html'), 'utf8'), '<html>old</html>');
    assert.equal(readActiveReleasePointer(tmpDir)?.releaseDirName, marker.releaseDirName);

    // Wrong targetHead, same bootId, or base-mode process (without booted release dir) MUST NOT clean up pending marker (R11-03, R16-01)
    assert.equal(
      cleanupCompletedSelfUpdateBackups(tmpDir, {
        currentHead: '1111111222233334444555566667777888899990',
        currentBootId: 'boot-after-restart',
        runningMode: 'release',
        runningReleaseDirName: marker.releaseDirName,
      }).cleaned,
      false
    );
    assert.equal(
      cleanupCompletedSelfUpdateBackups(tmpDir, {
        currentHead: '2222222333344445555666677778888999900001',
        currentBootId: 'boot-after-restart',
        runningMode: 'base',
        runningReleaseDirName: null,
      }).cleaned,
      false
    );
    // Simulate new server booted into the exact target isolated release -> cleans up pending marker while keeping active release!
    const cleanRes = cleanupCompletedSelfUpdateBackups(tmpDir, {
      currentHead: '2222222333344445555666677778888999900001',
      currentBootId: 'boot-after-restart',
      runningMode: 'release',
      runningReleaseDirName: marker.releaseDirName,
    });
    assert.equal(cleanRes.cleaned, true);
    assert.equal(
      await fs
        .access(relDir)
        .then(() => true)
        .catch(() => false),
      true
    );
    assert.equal(
      await fs
        .access(markerPath)
        .then(() => true)
        .catch(() => false),
      false
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R11-05, R11-06, R11-07, R11-08 & R11-09: Generation-pinned tracker, ACP pendingStopProc retention, atomic update lock release, in-flight session/new busy guard, and authoritative no-credits clearing', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1105-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    // R11-05: Stale old-boot HTTP ACK MUST NOT roll back newer confirmed bootId; stale snapshots return false
    const tracker = new SessionStateVersionTracker();
    tracker.syncBootId('boot-new');
    assert.equal(tracker.shouldApplySnapshot('s1', 2, 'boot-new'), true);
    assert.equal(tracker.shouldApplyPromptAck('s1', 9, 'boot-old'), false);
    assert.equal(tracker.getBootId(), 'boot-new');
    assert.equal(tracker.getVersion('s1'), 2);
    assert.equal(tracker.shouldApplyDelta('s1', 3, 'boot-new'), true);
    assert.equal(tracker.shouldApplySnapshot('s1', 1, 'boot-new'), false);
    assert.equal(tracker.getVersion('s1'), 3);
    // Retired bootId cannot be re-adopted even via syncBootId
    tracker.syncBootId('boot-newer');
    assert.equal(tracker.syncBootId('boot-new'), false);
    assert.equal(tracker.getBootId(), 'boot-newer');

    // R11-06: Failed AcpClient.stopForMaintenance retains pendingStopProc -> blocks duplicate resume & retries same child
    const acpClient = new AcpClient({ agyBin: 'agy', processPerSession: false });
    let stillAlive = true;
    let killCalls = 0;
    const stubborn = Object.assign(new EventEmitter(), {
      pid: 515151,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill() {
        killCalls += 1;
        return true;
      },
    });
    (acpClient as unknown as { proc: unknown; connected: boolean }).proc = stubborn;
    (acpClient as unknown as { connected: boolean }).connected = true;

    await assert.rejects(
      () =>
        acpClient.stopForMaintenance({
          graceTimeoutMs: 20,
          forceKillTimeoutMs: 30,
          forceKillTree: async () => {},
          isPidAlive: () => stillAlive,
        }),
      /无法确认旧 agy acp 进程已完全退出/
    );
    await assert.rejects(() => acpClient.resumeAfterMaintenance(), /旧 agy acp 进程尚未确认退出/);
    const killsBeforeRetry = killCalls;
    await assert.rejects(
      () =>
        acpClient.stopForMaintenance({
          graceTimeoutMs: 20,
          forceKillTimeoutMs: 30,
          forceKillTree: async () => {},
          isPidAlive: () => stillAlive,
        }),
      /无法确认旧 agy acp 进程已完全退出/
    );
    assert.ok(killCalls > killsBeforeRetry, 'Second stopForMaintenance must re-attempt stopping original child');

    // Once original child actually exits, stopForMaintenance clears pendingStopProc cleanly
    stillAlive = false;
    stubborn.exitCode = 1;
    await acpClient.stopForMaintenance({
      graceTimeoutMs: 20,
      forceKillTimeoutMs: 30,
      forceKillTree: async () => {},
      isPidAlive: () => stillAlive,
    });

    // R11-07: UpdateService releases updateInFlight BEFORE publishing state='failed' even with delayed worktree cleanup
    const updRoot = path.join(tmpDir, 'upd-lock');
    await fs.mkdir(path.join(updRoot, 'dist', 'client'), { recursive: true });
    await fs.mkdir(path.join(updRoot, 'dist', 'server', 'server'), { recursive: true });
    await fs.writeFile(path.join(updRoot, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    await fs.writeFile(path.join(updRoot, 'package-lock.json'), '{"rev":1}', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'client', 'index.html'), '<html>old</html>', 'utf8');
    await fs.writeFile(path.join(updRoot, 'dist', 'server', 'server', 'index.js'), 'export const x = 1;\n', 'utf8');
    await writeTestBaseBuildInfo(updRoot, 'aaa1111222233334444555566667777888899990', '0.1.0');

    const delayedCleanupRunner: CommandRunner = async (command, args) => {
      if (command === 'git') {
        const sub = args[0];
        if (sub === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === '--abbrev-ref' && args[2] === 'HEAD') return { stdout: 'main\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'aaa1111222233334444555566667777888899990\n', stderr: '' };
        if (sub === 'rev-parse' && args[1] === 'origin/main') return { stdout: 'bbb2222333344445555666677778888999900001\n', stderr: '' };
        if (sub === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (sub === 'status') return { stdout: '', stderr: '' };
        if (sub === 'fetch') return { stdout: '', stderr: '' };
        if (sub === 'rev-list') return { stdout: '0\t1\n', stderr: '' };
        const wtIdx = args.indexOf('worktree');
        if (wtIdx >= 0 && args[wtIdx + 1] === 'add') {
          const stageDir = args[wtIdx + 3];
          await fs.mkdir(stageDir, { recursive: true });
          await fs.writeFile(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.2.0' }), 'utf8');
          await fs.writeFile(path.join(stageDir, 'package-lock.json'), '{"rev":1}', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (wtIdx >= 0 && args[wtIdx + 1] === 'prune') {
          await new Promise((r) => setTimeout(r, 120));
          return { stdout: '', stderr: '' };
        }
      }
      if (args.includes('build')) {
        throw new Error('simulated build failure');
      }
      return { stdout: '', stderr: '' };
    };

    const upd = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: updRoot,
        childEnv: process.env,
        enableSelfUpdate: true,
        selfUpdateRestartMode: 'exit',
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: delayedCleanupRunner }
    );

    await upd.startWebuiUpdate();
    await waitForUpdateTerminalState(upd, { label: 'R11-07 first failing update' });
    assert.equal(upd.getUpdateStatus().state, 'failed');
    assert.equal(upd.isUpdating(), false, 'updateInFlight must already be false when state transitions to failed');
    // Immediate retry MUST succeed (never 409!)
    const retryStatus = await upd.startWebuiUpdate();
    assert.equal(retryStatus.state, 'running');
    await waitForUpdateTerminalState(upd, { label: 'R11-07 retry update' });
    assert.equal(upd.isUpdating(), false);

    // R11-08: SessionManager.hasAnyActiveWork() reports true while session/new is in flight
    let resolveNew: (() => void) | null = null;
    const fakeAcpNew = Object.assign(new EventEmitter(), {
      async request(method: string) {
        if (method === 'session/new') {
          await new Promise<void>((r) => {
            resolveNew = r;
          });
          return { sessionId: 'sess-inflight-new', configOptions: [], modes: null };
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const fakeWs = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };
    const mgr = new SessionManager(fakeAcpNew as unknown as AcpClient, fakeWs as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
    });
    assert.equal(mgr.hasAnyActiveWork(), false);
    const createPromise = mgr.createSession(tmpDir);
    for (let i = 0; i < 40 && !resolveNew; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(mgr.hasAnyActiveWork(), true, 'hasAnyActiveWork must be true while session/new is pending');
    (resolveNew as (() => void) | null)?.();
    await createPromise;
    assert.equal(mgr.hasAnyActiveWork(), false);

    // R11-09: Authoritative `/credits` success without `remaining_credits` MUST clear previously cached balance
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);
    let creditsStep = 0;
    (
      cli as unknown as {
        runInfoCommand: (cmd: string) => Promise<{ command: string; status: string; response: string; data?: unknown }>;
      }
    ).runInfoCommand = async (cmd: string) => {
      if (cmd === 'usage') {
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: {
            groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'Gemini 5H', window: '5h', remaining_fraction: 0.8, reset_time: '' }] }],
          },
        };
      }
      creditsStep += 1;
      if (creditsStep === 1) {
        return { command: 'credits', status: 'SUCCESS', response: 'ok', data: { remaining_credits: 42 } };
      }
      return { command: 'credits', status: 'SUCCESS', response: 'ok', data: {} };
    };

    const u1 = await cli.getUsage(false, true);
    assert.equal(u1.credits?.remaining, 42);
    // Advance past 60s manual cooldown -> warm-cache credits refresh succeeds with NO remaining_credits -> clears stale 42!
    clockOffsetMs += 65_000;
    const u2 = await cli.getUsage(true, true);
    assert.equal(u2.credits, undefined);
    assert.equal(u2.creditsError, undefined);
    assert.equal(cli.getCachedUsage()?.credits, undefined);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateService: configurable check cache TTL (default 30m), cache hit reuse, expiry refresh, and manual force bypass', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-update-cache-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => origDateNow() + clockOffsetMs;
  try {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'agy-webui', version: '0.1.0' }), 'utf8');
    let remoteFetches = 0;
    let gitFetches = 0;
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === 'git') {
        if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { stdout: 'true\n', stderr: '' };
        if (args[0] === 'symbolic-ref') return { stdout: 'main\n', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--short') return { stdout: 'aaaaaaa\n', stderr: '' };
        if (args[0] === 'rev-parse' && args.includes('@{u}')) return { stdout: 'origin/main\n', stderr: '' };
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'fetch') {
          gitFetches += 1;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-list') return { stdout: '0 0\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const fetchRemote: RemoteHttpFetcher = async () => {
      remoteFetches += 1;
      return {
        status: 200,
        body: JSON.stringify({
          tag_name: 'v1.5.22',
          html_url: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/v1.5.22',
          published_at: '2026-12-03T00:00:00Z',
          body: 'release notes',
        }),
      };
    };

    // 1. Default TTL is 1800s (30 minutes) when updateCheckCacheTtlMs is unset
    const defaultSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        runtimeRoot: tmpDir,
        childEnv: process.env,
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: runner, fetchRemote }
    );
    const first = await defaultSvc.checkUpdates(false);
    assert.equal(first.fromCache, false);
    assert.equal(first.cacheTtlSec, 1800);
    // 1 live check queries both WebUI and CLI GitHub Releases (2 fetches) + 1 git fetch
    assert.equal(remoteFetches, 2);
    assert.equal(gitFetches, 1);

    // Within 29 minutes -> reuses cache with ZERO network/git fetches
    clockOffsetMs += 29 * 60 * 1000;
    const cached = await defaultSvc.checkUpdates(false);
    assert.equal(cached.fromCache, true);
    assert.equal(cached.cacheTtlSec, 1800);
    assert.equal(cached.checkedAt, first.checkedAt);
    assert.equal(remoteFetches, 2);
    assert.equal(gitFetches, 1);

    // Manual force refresh bypasses valid cache immediately
    const forced = await defaultSvc.checkUpdates(true);
    assert.equal(forced.fromCache, false);
    assert.equal(remoteFetches, 4);
    assert.equal(gitFetches, 2);

    // 2. Custom configured updateCheckCacheTtlMs (e.g. 120s) is honored and refreshes after expiry
    const customSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        runtimeRoot: tmpDir,
        childEnv: process.env,
        processPerSession: false,
        updateCheckCacheTtlMs: 120_000,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      { runCommand: runner, fetchRemote }
    );
    const c1 = await customSvc.checkUpdates(false);
    assert.equal(c1.cacheTtlSec, 120);
    assert.equal(c1.fromCache, false);
    assert.equal(remoteFetches, 6);

    clockOffsetMs += 60_000;
    const c2 = await customSvc.checkUpdates(false);
    assert.equal(c2.fromCache, true);
    assert.equal(remoteFetches, 6);

    clockOffsetMs += 65_000;
    const c3 = await customSvc.checkUpdates(false);
    assert.equal(c3.fromCache, false);
    assert.equal(remoteFetches, 8);

    // 3. R24-03: Failed update check reports actual error negative-cache TTL (15s), not configured 1800s!
    let failRemoteFetches = 0;
    const failingSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        runtimeRoot: tmpDir,
        childEnv: process.env,
        processPerSession: false,
        updateCheckCacheTtlMs: 1_800_000,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: runner,
        fetchRemote: async () => {
          failRemoteFetches += 1;
          throw new Error('simulated remote network down');
        },
      }
    );
    const e1 = await failingSvc.checkUpdates(false);
    assert.equal(e1.fromCache, false);
    assert.ok(e1.cli.error);
    assert.equal(e1.cacheTtlSec, 15, 'Failed check must report actual 15s negative-cache TTL');
    assert.equal(failRemoteFetches, 2);

    clockOffsetMs += 10_000;
    const e2 = await failingSvc.checkUpdates(false);
    assert.equal(e2.fromCache, true);
    assert.equal(e2.cacheTtlSec, 15, 'Cached error response must preserve actual 15s negative-cache TTL');
    assert.equal(failRemoteFetches, 2);

    clockOffsetMs += 6_000;
    const e3 = await failingSvc.checkUpdates(false);
    assert.equal(e3.fromCache, false);
    assert.equal(e3.cacheTtlSec, 15);
    assert.equal(failRemoteFetches, 4);

    // 4. Parallelism check: WebUI `git fetch`, WebUI GitHub Release fetch, and CLI GitHub Release fetch overlap (peak=3)
    let activeNetworkOps = 0;
    let peakNetworkOps = 0;
    const trackOverlap = async <T>(fn: () => Promise<T>): Promise<T> => {
      activeNetworkOps += 1;
      peakNetworkOps = Math.max(peakNetworkOps, activeNetworkOps);
      try {
        await new Promise((r) => setTimeout(r, 60));
        return await fn();
      } finally {
        activeNetworkOps -= 1;
      }
    };
    const parallelSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        runtimeRoot: tmpDir,
        childEnv: process.env,
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: async (cmd, args, opts) => {
          if (cmd === 'git' && args[0] === 'fetch') {
            return trackOverlap(() => runner(cmd, args, opts));
          }
          return runner(cmd, args, opts);
        },
        fetchRemote: async (url, headers, timeoutMs) =>
          trackOverlap(() => fetchRemote(url, headers, timeoutMs)),
      }
    );
    const parRes = await parallelSvc.checkUpdates(true);
    assert.equal(parRes.webui.releaseVersion, '1.5.22');
    assert.equal(parRes.cli.latestVersion, '1.5.22');
    assert.equal(
      peakNetworkOps,
      3,
      `Expected git fetch + WebUI release + CLI release to run concurrently (peak=3), got ${peakNetworkOps}`
    );

    // 5. R27-01: If `git fetch` fails early while WebUI release fetch is still pending,
    //    retrying `checkUpdates(true)` MUST reuse the in-flight WebUI release request instead of firing a duplicate.
    let webuiReleaseCalls = 0;
    let releaseWebuiPending: (() => void) | null = null;
    let failNextGitFetch = true;
    const dedupSvc = new UpdateService(
      {
        host: '127.0.0.1',
        port: 3080,
        agyBin: 'agy',
        agySettingsPath: '/nonexistent',
        projectRoot: tmpDir,
        runtimeRoot: tmpDir,
        childEnv: process.env,
        processPerSession: false,
      } as unknown as ServerConfig,
      { getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }) } as unknown as AcpClient,
      { async getVersion() { return '1.5.22'; } } as unknown as CliBridge,
      { hasAnyActiveWork: () => false } as unknown as SessionManager,
      {
        runCommand: async (cmd, args, opts) => {
          if (cmd === 'git' && args[0] === 'fetch' && failNextGitFetch) {
            throw new Error('simulated fast git fetch failure');
          }
          return runner(cmd, args, opts);
        },
        fetchRemote: async (url, headers, timeoutMs) => {
          if (url.includes('/kjqg-cn/agy-webui/')) {
            webuiReleaseCalls += 1;
            if (webuiReleaseCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseWebuiPending = resolve;
              });
            }
          }
          return fetchRemote(url, headers, timeoutMs);
        },
      }
    );

    const r1 = await dedupSvc.checkUpdates(true);
    assert.ok(r1.webui.error?.includes('git fetch'));
    assert.equal(webuiReleaseCalls, 1);

    // Immediate retry while first WebUI release request is still hanging must NOT start a 2nd request
    const r2 = await dedupSvc.checkUpdates(true);
    assert.ok(r2.webui.error?.includes('git fetch'));
    assert.equal(webuiReleaseCalls, 1, 'In-flight WebUI release fetch must be reused across retries');

    // Now let `git fetch` succeed and settle the pending first WebUI release request
    failNextGitFetch = false;
    const r3Promise = dedupSvc.checkUpdates(true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(webuiReleaseCalls, 1, 'Successful retry should still attach to the original in-flight WebUI release');
    (releaseWebuiPending as (() => void) | null)?.();
    const r3 = await r3Promise;
    assert.equal(r3.webui.error, undefined);
    assert.equal(r3.webui.releaseVersion, '1.5.22');

    // After settlement, a subsequent forced check starts a fresh release fetch
    const r4 = await dedupSvc.checkUpdates(true);
    assert.equal(r4.webui.releaseVersion, '1.5.22');
    assert.equal(webuiReleaseCalls, 2);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
