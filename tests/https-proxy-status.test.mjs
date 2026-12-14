import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { URL, pathToFileURL } from 'node:url';

const pidRecord = { proxyPid: 111111, backendPid: 222222, httpsPort: 18443, backendPort: 13080 };
const runningRows = [
  '  TCP    [::]:18443              [::]:0                  LISTENING       111111',
  '  TCP    127.0.0.1:13080         0.0.0.0:0               LISTENING       222222',
].join('\r\n');
const staleRows = [
  runningRows.replace('LISTENING       111111', 'LISTENING       333333'),
  '  TCP    127.0.0.1:23456         0.0.0.0:0               LISTENING       111111',
  '  TCP    127.0.0.1:18443         127.0.0.1:34567         ESTABLISHED     111111',
].join('\r\n');

function runProxy(t, {
  mode = '--status', record, platform = 'win32', listeners, scan, scanRows, alive = [], busyPorts = [],
  calls, removeRecord = false, taskkillFails = false, error,
}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proxy-status-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = scanRows ? path.join(temp, "checkout's 路径") : temp;
  const entry = path.join(root, 'scripts', 'https-proxy.mjs');
  const backend = path.join(root, 'dist', 'server', 'server', 'index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.copyFileSync(new URL('../scripts/https-proxy.mjs', import.meta.url), entry);
  const pidFile = path.join(root, '.agy-webui-proxy.pid');
  const contents = typeof record === 'string' ? record : JSON.stringify(record);
  if (contents !== undefined) fs.writeFileSync(pidFile, contents);

  const cert = path.join(root, 'cert-placeholder');
  const key = path.join(root, 'key-placeholder');
  if (mode !== '--status') {
    const dotenv = path.join(root, 'node_modules', 'dotenv', 'index.js');
    fs.mkdirSync(path.dirname(dotenv), { recursive: true });
    fs.writeFileSync(dotenv, 'exports.config = () => ({});');
  }
  if (mode === '--restart') {
    fs.mkdirSync(path.dirname(backend), { recursive: true });
    for (const file of [backend, cert, key]) fs.writeFileSync(file, '');
  }

  const mockCim = scanRows && `
    $ProgressPreference = 'SilentlyContinue'
    [Console]::Error.WriteLine('fixture:started')
    function Get-CimInstance {
      [CmdletBinding()]
      param($ClassName, $Filter)
      if ($ClassName -ne 'Win32_Process' -or $Filter -ne "Name='node.exe'") { throw 'unexpected query' }
      [Console]::Error.WriteLine('fixture:cim')
      $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(scanRows(entry, backend))).toString('base64')}'))
      foreach ($row in (ConvertFrom-Json $json)) { if ($row.Name -ieq 'node.exe') { $row } }
    }
  `;
  const fixture = { platform, listeners, scan, mockCim, alive, busyPorts, taskkillFails, calls };
  const preload = `
    import assert from 'node:assert/strict';
    import { Buffer } from 'node:buffer';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import path from 'node:path';
    import process from 'node:process';

    const fixture = ${JSON.stringify(fixture)};
    const calls = [];
    const run = childProcess.spawnSync;
    Object.defineProperty(process, 'platform', { value: fixture.platform });
    childProcess.execFileSync = (file, args, opts) => {
      const name = path.basename(file);
      if (name === 'taskkill.exe') {
        calls.push([name, ...args]);
        if (fixture.taskkillFails) throw new Error('fixture taskkill failed');
        return '';
      }
      calls.push(name);
      if (name === 'powershell.exe' && fixture.mockCim) {
        try {
          assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
          const script = Buffer.from(args[3], 'base64').toString('utf16le');
          const finished = "; [Console]::Error.WriteLine('fixture:finished')";
          const encoded = Buffer.from(fixture.mockCim + script + finished, 'utf16le').toString('base64');
          const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          const started = Date.now();
          const result = run(powershell, [...args.slice(0, 3), encoded], { ...opts, timeout: 25000 });
          const stderr = result.stderr?.trim().split(/\\r?\\n/) ?? [];
          if (result.error || result.status !== 0 || stderr.join('|') !== 'fixture:started|fixture:cim|fixture:finished') {
            throw new Error(JSON.stringify({
              code: result.error?.code ?? null, status: result.status, signal: result.signal,
              elapsedMs: Date.now() - started,
              phases: stderr.filter((line) => line.startsWith('fixture:')),
            }));
          }
          return result.stdout;
        } catch (err) {
          console.error('PowerShell fixture failed:', err.message);
          throw err;
        }
      }
      const out = { 'netstat.exe': fixture.listeners, 'powershell.exe': fixture.scan }[name];
      if (out !== undefined) return out;
      throw Object.assign(new Error('fixture probe unavailable'), { code: 'ETIMEDOUT' });
    };
    childProcess.spawn = () => {
      calls.push('spawn');
      throw new Error('unexpected spawn');
    };
    net.createConnection = ({ port }) => {
      calls.push(['connect', port]);
      const socket = new EventEmitter();
      socket.setTimeout = socket.destroy = () => {};
      queueMicrotask(() => socket.emit(fixture.busyPorts.includes(port) ? 'connect' : 'error'));
      return socket;
    };
    syncBuiltinESMExports();
    process.kill = (pid, signal) => {
      calls.push([pid, signal]);
      if (signal === 0 && fixture.alive.includes(pid)) return true;
      throw new Error('fixture process unavailable');
    };
    process.on('exit', () => assert.deepEqual(calls, fixture.calls));
  `;
  const preloadPath = path.join(root, 'probe-fixture.mjs');
  fs.writeFileSync(preloadPath, preload);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preloadPath).href, entry, mode], {
    cwd: root,
    env: {
      SystemRoot: process.env.SystemRoot || root,
      AGY_HTTPS_PORT: String(pidRecord.httpsPort),
      AGY_BACKEND_PORT: String(pidRecord.backendPort),
      AGY_TLS_CERT: cert,
      AGY_TLS_KEY: key,
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: scanRows ? 35000 : 8000,
  });
  assert.ifError(result.error);
  if (error) assert.match(result.stderr, error);
  else assert.equal(result.stderr, '');
  if (contents === undefined || removeRecord) assert.equal(fs.existsSync(pidFile), false);
  else assert.equal(fs.readFileSync(pidFile, 'utf8'), contents);
  return { code: result.status, lines: result.stdout.trim().split(/\r?\n/) };
}

test('Windows --status verifies recorded listeners without starting a PowerShell scan', (t) => {
  assert.deepEqual(runProxy(t, {
    record: pidRecord,
    listeners: runningRows,
    scan: '',
    calls: ['netstat.exe'],
  }), {
    code: 0,
    lines: ['[https-proxy] Running PID=111111', '[https-proxy] Running PID=222222'],
  });
});

test('Windows --status rejects a reused PID and an unrelated listener on the recorded port', (t) => {
  assert.deepEqual(runProxy(t, {
    record: pidRecord,
    listeners: staleRows,
    alive: [111111, 222222],
    calls: ['netstat.exe', 'powershell.exe'],
  }), { code: 1, lines: ['[https-proxy] Not running.'] });
});

test('Windows --status falls back to process discovery if listener probing fails', (t) => {
  assert.deepEqual(runProxy(t, {
    record: pidRecord,
    scan: '111111',
    calls: ['netstat.exe', 'powershell.exe'],
  }), { code: 0, lines: ['[https-proxy] Running PID=111111'] });
});

for (const [label, record] of [['missing', undefined], ['malformed', '{'], ['invalid', { ...pidRecord, httpsPort: 0 }]]) {
  test(`Windows --status reports no instance when the PID file is ${label} and the scan has no matches`, (t) => {
    assert.deepEqual(runProxy(t, { record, scan: '', calls: ['powershell.exe'] }), {
      code: 1,
      lines: ['[https-proxy] Not running.'],
    });
  });
}

test('non-Windows --status still checks recorded PID liveness', (t) => {
  assert.deepEqual(runProxy(t, {
    platform: 'linux',
    record: pidRecord,
    alive: [111111],
    calls: [[111111, 0], [222222, 0]],
  }), { code: 0, lines: ['[https-proxy] Running PID=111111'] });
});

const pairedTaskkill = ['taskkill.exe', '/PID', '111111', '/PID', '222222', '/T', '/F'];
const stopResult = {
  code: 0,
  lines: ['[https-proxy] Stopping AGY WebUI (PIDs=111111, 222222)', '[https-proxy] Stopped 2 process(es).'],
};
const windowsOnly = { skip: process.platform !== 'win32' };

function checkoutScanRows(entry, backend) {
  const otherRoot = path.resolve(path.dirname(entry), '..', '..', 'other', 'agy-webui');
  const otherProxy = path.join(otherRoot, 'scripts', 'https-proxy.mjs');
  const otherBackend = path.join(otherRoot, 'dist', 'server', 'server', 'index.js');
  return [
    [111111, `"${entry}" --fixture`],
    [222222, `"${backend.replaceAll('\\', '/')}"`],
    [333333, `"${otherProxy}"`],
    [444444, `"${otherBackend}"`],
    [555555, `"${otherProxy}" "${entry}"`],
    [666666, `--require "${entry}" "${otherProxy}"`],
    [777777, `"${entry}.old"`],
    [888888, entry],
    [999999, 'scripts\\https-proxy.mjs'],
    [123456, `"${entry}"`, 'other.exe'],
    [123457, `"${entry.replace("checkout's", "check\u200dout's")}"`],
    [123458, `"${entry}"\u00a0suffix`],
  ].map(([ProcessId, args, Name = 'node.exe']) => ({
    ProcessId,
    Name,
    CommandLine: `"C:\\Program Files\\nodejs\\node.exe" ${args}`,
  }));
}

test('Windows --status only finds the exact entry paths in the script argument', windowsOnly, (t) => {
  assert.deepEqual(runProxy(t, {
    scanRows: checkoutScanRows, calls: ['powershell.exe'],
  }), { code: 0, lines: ['[https-proxy] Running PID=111111', '[https-proxy] Running PID=222222'] });
});

test('Windows --stop only targets the current checkout when the scan finds same-name entries elsewhere', windowsOnly, (t) => {
  assert.deepEqual(runProxy(t, {
    mode: '--stop', scanRows: checkoutScanRows,
    calls: ['powershell.exe', pairedTaskkill, ['connect', 18443], ['connect', 13080]],
  }), stopResult);
});

test('Windows --stop leaves a same-name checkout alone without a verified PID pair', windowsOnly, (t) => {
  assert.deepEqual(runProxy(t, {
    mode: '--stop', record: pidRecord, listeners: staleRows,
    scanRows: (entry, backend) => checkoutScanRows(entry, backend).slice(2),
    calls: ['powershell.exe', 'netstat.exe'],
  }), { code: 0, lines: ['[https-proxy] No running AGY WebUI / HTTPS proxy processes found.'] });
});

for (const [label, scan] of [['finds nothing', ''], ['times out', undefined]]) {
  test(`Windows --stop stops the verified pair when process discovery ${label}`, (t) => {
    assert.deepEqual(runProxy(t, {
      mode: '--stop', record: pidRecord, scan, listeners: runningRows, removeRecord: true,
      calls: ['powershell.exe', 'netstat.exe', pairedTaskkill, ['connect', 18443], ['connect', 13080]],
    }), stopResult);
  });

  test(`Windows --stop leaves mismatched listeners and the PID file alone when discovery ${label}`, (t) => {
    assert.deepEqual(runProxy(t, {
      mode: '--stop', record: pidRecord, scan, listeners: staleRows, alive: [111111, 222222],
      calls: ['powershell.exe', 'netstat.exe'],
    }), { code: 0, lines: ['[https-proxy] No running AGY WebUI / HTTPS proxy processes found.'] });
  });
}

for (const mode of ['--stop', '--restart']) {
  for (const [source, scan, probes] of [
    ['the verified pair', '', ['powershell.exe', 'netstat.exe']],
    ['the exact path scan', '[111111,222222]', ['powershell.exe']],
  ]) {
    test(`Windows ${mode} fails without retry or success output when taskkill fails for ${source}`, (t) => {
      const result = runProxy(t, {
        mode, record: pidRecord, scan, listeners: runningRows, taskkillFails: true,
        calls: [...probes, pairedTaskkill], error: /fixture taskkill failed/,
      });
      assert.equal(result.code, 1);
      assert.doesNotMatch(result.lines.join('\n'), /Stopped/);
    });
  }
}

test('Windows --restart does not kill the unrelated owner of an occupied port', (t) => {
  assert.equal(runProxy(t, {
    mode: '--restart', record: pidRecord, scan: '', listeners: staleRows,
    busyPorts: [18443], alive: [111111, 222222],
    calls: ['powershell.exe', 'netstat.exe', ['connect', 18443], 'powershell.exe'],
    error: /Port 18443 is already in use by another process/,
  }).code, 2);
});
