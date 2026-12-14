import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';

const windowsOnly = { skip: process.platform !== 'win32' };

function writeBatch(file, lines) {
  fs.writeFileSync(file, `${lines.join('\r\n')}\r\n`);
}

function runLauncher(t, { arg = '', status = 0, selection = '', actionExit = 7 } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-start-windows-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const scripts = path.join(temp, 'checkout with spaces!', 'scripts');
  const stubs = path.join(temp, 'stub commands');
  const launcher = path.join(scripts, 'start-agy-webui.bat');
  const proxy = path.join(scripts, 'https-proxy.mjs');
  const log = path.join(temp, 'calls.txt');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(stubs);
  fs.copyFileSync(new URL('../scripts/start-agy-webui.bat', import.meta.url), launcher);
  fs.writeFileSync(proxy, 'throw new Error("Unexpected real Node invocation in the fixture");\n');
  fs.writeFileSync(log, '');

  writeBatch(path.join(stubs, 'node.cmd'), [
    '@echo off',
    'if not "%~1"=="%FIXTURE_PROXY%" exit /b 90',
    'if not "%~3"=="" exit /b 91',
    '>>calls.txt echo node %~2',
    'if "%~2"=="--status" (',
    '  echo Fixture status: %FIXTURE_STATUS%',
    '  exit /b %FIXTURE_STATUS%',
    ')',
    'exit /b %FIXTURE_ACTION_EXIT%',
  ]);
  writeBatch(path.join(stubs, 'choice.cmd'), [
    '@echo off',
    '>>calls.txt echo choice',
    'if not "%~1 %~2 %~3 %~4"=="/C RSQ /N /M" exit /b 92',
    'set "selection="',
    'set /p "selection=%~5"',
    'if /I "%selection%"=="R" exit /b 1',
    'if /I "%selection%"=="S" exit /b 2',
    'if /I "%selection%"=="Q" exit /b 3',
    'if not defined selection exit /b 0',
    'exit /b 255',
  ]);

  const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), [
    '/d', '/s', '/c', `""%FIXTURE_LAUNCHER%" ${arg}"`,
  ], {
    cwd: temp,
    env: {
      SystemRoot: process.env.SystemRoot,
      Path: stubs,
      PATHEXT: '.CMD',
      FIXTURE_LAUNCHER: launcher,
      FIXTURE_PROXY: proxy,
      FIXTURE_STATUS: String(status),
      FIXTURE_ACTION_EXIT: String(actionExit),
    },
    input: `${selection}\r\n`,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 8000,
  });
  assert.ifError(result.error);
  const calls = fs.readFileSync(log, 'utf8').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  return { ...result, calls };
}

test('Windows launcher starts without a menu when status reports no instance', windowsOnly, (t) => {
  const result = runLauncher(t, { status: 1, actionExit: 0 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ['node --status', 'node']);
  assert.match(result.stdout, /Starting AGY WebUI/);
});

for (const [selection, action] of [['r', '--restart'], ['S', '--stop'], ['q', '']]) {
  test(`Windows menu handles ${selection.toUpperCase()}`, windowsOnly, (t) => {
    const result = runLauncher(t, { selection });
    assert.equal(result.status, action ? 7 : 0, result.stderr);
    const calls = ['node --status', 'choice'];
    if (action) calls.push(`node ${action}`);
    assert.deepEqual(result.calls, calls);
    assert.match(result.stdout, /already running\.[\s\S]+\[R\][^\n]+\n[^\n]+\[S\][^\n]+\n[^\n]+\[Q\]/);
  });
}

for (const [arg, flag, expected] of [['--status', '--status', 1], ['--STOP', '--stop', 7], ['--restart', '--restart', 7]]) {
  test(`Windows ${arg} bypasses the menu and returns the proxy exit code`, windowsOnly, (t) => {
    const result = runLauncher(t, { arg, status: 1 });
    assert.equal(result.status, expected, result.stderr);
    assert.deepEqual(result.calls, [`node ${flag}`]);
  });
}

test('Windows launcher does not start when the status probe fails', windowsOnly, (t) => {
  const result = runLauncher(t, { status: 9 });
  assert.equal(result.status, 9, result.stderr);
  assert.deepEqual(result.calls, ['node --status']);
});

for (const [selection, expected] of [['', 0], ['choice error', 255]]) {
  test(`Windows choice exit code ${expected} leaves the running instance alone`, windowsOnly, (t) => {
    const result = runLauncher(t, { selection });
    assert.equal(result.status, expected, result.stderr);
    assert.deepEqual(result.calls, ['node --status', 'choice']);
  });
}

test('Windows launcher rejects an unknown option without invoking the proxy', windowsOnly, (t) => {
  const result = runLauncher(t, { arg: '--unknown' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
  assert.deepEqual(result.calls, []);
});
