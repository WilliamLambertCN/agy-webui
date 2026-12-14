import { Buffer } from 'node:buffer';
import { execFileSync, spawn } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const WEBUI_DIR = path.resolve(import.meta.dirname, '..');
const WEBUI_ENTRY = path.join(WEBUI_DIR, 'dist', 'server', 'server', 'index.js');
const PID_FILE = path.join(WEBUI_DIR, '.agy-webui-proxy.pid');

const args = new Set(process.argv.slice(2));
const MODE = args.has('--stop')
  ? 'stop'
  : args.has('--restart') || args.has('--replace')
    ? 'restart'
    : args.has('--status')
      ? 'status'
      : 'start';

if (MODE !== 'status') {
  const { default: dotenv } = await import('dotenv');
  dotenv.config({ path: path.join(WEBUI_DIR, '.env') });
}

const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = Number(process.env.AGY_BACKEND_PORT || process.env.PORT || 3080);
const HTTPS_HOST = process.env.AGY_HTTPS_HOST || '0.0.0.0';
const HTTPS_PORT = Number(process.env.AGY_HTTPS_PORT || 8443);

const CERT_PATH =
  process.env.AGY_TLS_CERT?.trim() ||
  path.join(os.homedir(), '.open-kimi-web', 'tls', 'local-ca', 'server.crt');
const KEY_PATH =
  process.env.AGY_TLS_KEY?.trim() ||
  path.join(os.homedir(), '.open-kimi-web', 'tls', 'local-ca', 'server.key');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile() {
  try {
    return JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function findPidFileProcesses() {
  const data = readPidFile();
  const pids = [data?.proxyPid, data?.backendPid].filter(
    (pid) => pid !== process.pid && isPidAlive(pid)
  );
  return pids.map((pid) => ({ pid, name: 'node' }));
}

function isWindowsTargetPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && pid !== process.ppid;
}

function findWindowsAgyPids() {
  try {
    const entries = [import.meta.filename, WEBUI_ENTRY].map((entry) => entry.replaceAll('/', '\\'));
    const encodedEntries = Buffer.from(JSON.stringify(entries), 'utf8').toString('base64');
    const psScript = [
      `$entries = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedEntries}')));`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object {`,
      `  $_.CommandLine -match '^(?:"[^"]+"|[^ \\t"]+)[ \\t]+("[^"]+"|[^ \\t"]+)(?=[ \\t]|\\z)' -and`,
      '  [Array]::IndexOf($entries, $Matches[1].Trim([char]34).Replace([char]47, [char]92)) -ge 0',
      '} | Select-Object -ExpandProperty ProcessId | ConvertTo-Json -Compress',
    ].join(' ');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(isWindowsTargetPid);
  } catch {
    return [];
  }
}

function readWindowsListeners() {
  const listeners = new Set();
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return listeners;
  try {
    const out = execFileSync(path.join(systemRoot, 'System32', 'netstat.exe'), ['-ano'], {
      encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const line of out.split(/\r?\n/)) {
      const [protocol, local, , state, pid] = line.trim().split(/\s+/);
      if (protocol !== 'TCP' || state !== 'LISTENING') continue;
      listeners.add(`${pid}:${local.slice(local.lastIndexOf(':') + 1)}`);
    }
  } catch {
  }
  return listeners;
}

function findVerifiedWindowsPids() {
  const { proxyPid, backendPid, httpsPort, backendPort } = readPidFile() ?? {};
  const recorded = [[proxyPid, httpsPort], [backendPid, backendPort]];
  const valid = recorded.every(([pid, port]) =>
    isWindowsTargetPid(pid) && Number.isInteger(port) && port > 0 && port <= 65535
  );
  if (!valid || proxyPid === backendPid) return [];
  const listeners = readWindowsListeners();
  return recorded.every(([pid, port]) => listeners.has(`${pid}:${port}`))
    ? [proxyPid, backendPid]
    : [];
}

function findWindowsStatusPids() {
  const verified = findVerifiedWindowsPids();
  return verified.length > 0 ? verified : findWindowsAgyPids();
}

function reportStatus() {
  const pids = process.platform === 'win32'
    ? findWindowsStatusPids()
    : findPidFileProcesses().map(({ pid }) => pid);
  if (pids.length === 0) {
    console.log('[https-proxy] Not running.');
    return 1;
  }
  for (const pid of pids) {
    console.log(`[https-proxy] Running PID=${pid}`);
  }
  return 0;
}

function findPortOwner(port) {
  if (process.platform !== 'win32') return null;
  try {
    const psScript =
      `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;` +
      `if ($c) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"; [PSCustomObject]@{ pid=$c.OwningProcess; name=$p.Name } | ConvertTo-Json -Compress }`;
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    ).trim();
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const done = (listening) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function killWindowsPidTrees(pids) {
  const root = process.env.SystemRoot;
  const taskkill = root ? path.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
  execFileSync(taskkill, [...pids.flatMap((pid) => ['/PID', String(pid)]), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 5000,
  });
}

function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') {
    try {
      killWindowsPidTrees([pid]);
      return;
    } catch {
      // Fallback to process.kill
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited
  }
}

function stopRunningAgyProcesses() {
  if (process.platform === 'win32') {
    const scanned = findWindowsAgyPids();
    const pids = scanned.length > 0 ? scanned : findVerifiedWindowsPids();
    if (pids.length === 0) return 0;
    console.log(`[https-proxy] Stopping AGY WebUI (PIDs=${pids.join(', ')})`);
    killWindowsPidTrees(pids);
    return pids.length;
  }

  const procs = findPidFileProcesses();
  for (const p of procs) {
    console.log(`[https-proxy] Stopping existing process PID=${p.pid} (${p.name})`);
    killPidTree(p.pid);
  }
  return procs.length;
}

async function stopExistingInstances() {
  const count = stopRunningAgyProcesses();
  if (count === 0 && process.platform === 'win32') return 0;

  if (count > 0) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const busyHttps = await isPortListening(HTTPS_PORT);
      const busyBackend = await isPortListening(BACKEND_PORT);
      if (!busyHttps && !busyBackend) break;
      await delay(200);
    }
  }

  try {
    if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
  } catch {
    // ignore
  }
  return count;
}

function removePidFile() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
      if (data?.proxyPid === process.pid) {
        fs.unlinkSync(PID_FILE);
      }
    }
  } catch {
    // ignore
  }
}

function getClientIp(req) {
  const addr = req.socket?.remoteAddress || '127.0.0.1';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function readAuthTokenInfo() {
  const tokenFile = path.join(WEBUI_DIR, '.agy-webui.token');
  if (process.env.AUTH_TOKEN && process.env.AUTH_TOKEN.trim()) {
    return { token: process.env.AUTH_TOKEN.trim(), source: 'AUTH_TOKEN' };
  }
  if (fs.existsSync(tokenFile)) {
    try {
      const val = fs.readFileSync(tokenFile, 'utf8').trim();
      if (val) return { token: val, source: tokenFile };
    } catch {
      // ignore
    }
  }
  return { token: '', source: tokenFile };
}

async function waitForAuthTokenInfo(maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const info = readAuthTokenInfo();
    if (info.token) return info;
    await delay(100);
  }
  return readAuthTokenInfo();
}

function listLanUrls(port) {
  const urls = [`https://127.0.0.1:${port}`, `https://localhost:${port}`];
  for (const entries of Object.values(os.networkInterfaces())) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`https://${info.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}

async function checkStartPrerequisites() {
  if (!fs.existsSync(WEBUI_ENTRY)) {
    console.error(`[https-proxy] Missing built agy-webui entry: ${WEBUI_ENTRY}`);
    console.error('[https-proxy] Run "npm run build" first.');
    process.exit(1);
  }
  if (!fs.existsSync(CERT_PATH) || !fs.existsSync(KEY_PATH)) {
    console.error(`[https-proxy] Missing TLS cert/key: ${CERT_PATH} / ${KEY_PATH}`);
    console.error('[https-proxy] Set AGY_TLS_CERT and AGY_TLS_KEY in .env or environment.');
    process.exit(1);
  }

  for (const port of [HTTPS_PORT, BACKEND_PORT]) {
    if (await isPortListening(port)) {
      const owner = findPortOwner(port);
      console.error(
        `[https-proxy] Port ${port} is already in use by another process` +
          (owner ? ` (PID=${owner.pid}, ${owner.name})` : '') +
          '.'
      );
      process.exit(2);
    }
  }
}

async function startProxy() {
  await checkStartPrerequisites();

  const tlsOptions = {
    cert: fs.readFileSync(CERT_PATH),
    key: fs.readFileSync(KEY_PATH),
  };

  let child = null;

  const server = https.createServer(tlsOptions, (req, res) => {
    const headers = { ...req.headers };
    const clientIp = getClientIp(req);
    headers['x-forwarded-for'] = headers['x-forwarded-for']
      ? `${headers['x-forwarded-for']}, ${clientIp}`
      : clientIp;
    headers['x-forwarded-proto'] = 'https';
    if (req.headers.host) {
      headers['x-forwarded-host'] = req.headers.host;
    }

    const proxyReq = http.request(
      {
        hostname: BACKEND_HOST,
        port: BACKEND_PORT,
        path: req.url,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      res.end(`agy-webui backend unavailable: ${err.message}`);
    });

    req.pipe(proxyReq);
  });

  server.on('error', (err) => {
    console.error(`[https-proxy] HTTPS server error: ${err.message}`);
    if (child && !child.killed) child.kill();
    removePidFile();
    process.exit(1);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = net.connect(BACKEND_PORT, BACKEND_HOST, () => {
      const clientIp = getClientIp(req);
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const lower = k.toLowerCase();
        if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-for' || lower === 'x-forwarded-host') {
          continue;
        }
        lines.push(`${k}: ${v}`);
      }
      lines.push(`X-Forwarded-For: ${clientIp}`);
      lines.push('X-Forwarded-Proto: https');
      if (req.headers.host) {
        lines.push(`X-Forwarded-Host: ${req.headers.host}`);
      }
      lines.push('', '');
      upstream.write(lines.join('\r\n'));
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    upstream.on('error', cleanup);
    clientSocket.on('error', cleanup);
    upstream.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on('close', () => {
      if (!upstream.destroyed) upstream.end();
    });
  });

  await new Promise((resolve) => {
    server.listen(HTTPS_PORT, HTTPS_HOST, resolve);
  });

  child = spawn(process.execPath, [WEBUI_ENTRY, '--host', BACKEND_HOST, '--port', String(BACKEND_PORT)], {
    cwd: WEBUI_DIR,
    stdio: 'inherit',
    windowsHide: true,
  });

  fs.writeFileSync(
    PID_FILE,
    JSON.stringify({ proxyPid: process.pid, backendPid: child.pid, httpsPort: HTTPS_PORT, backendPort: BACKEND_PORT }, null, 2),
    'utf8'
  );

  child.on('exit', (code, signal) => {
    console.error(`[https-proxy] agy-webui exited (code=${code}, signal=${signal})`);
    removePidFile();
    process.exit(code ?? 1);
  });

  const tokenInfo = await waitForAuthTokenInfo();

  console.log('');
  console.log('============================================================');
  console.log('[agy-webui HTTPS] Running');
  for (const u of listLanUrls(HTTPS_PORT)) {
    console.log(`  -> ${u}`);
  }
  console.log(`  TLS cert: ${CERT_PATH}`);
  if (tokenInfo.token) {
    console.log(`  Auth Token (${tokenInfo.source}):`);
    console.log(`    ${tokenInfo.token}`);
  } else {
    console.log(`  Token file: ${tokenInfo.source}`);
  }
  console.log('============================================================');
  console.log('');

  function shutdown() {
    server.close();
    if (child && !child.killed) {
      killPidTree(child.pid);
    }
    removePidFile();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  if (MODE === 'status') {
    process.exitCode = reportStatus();
    return;
  }

  if (MODE === 'stop') {
    const count = await stopExistingInstances();
    if (count === 0) {
      console.log('[https-proxy] No running AGY WebUI / HTTPS proxy processes found.');
    } else {
      console.log(`[https-proxy] Stopped ${count} process(es).`);
    }
    process.exit(0);
  }

  if (MODE === 'restart') {
    await stopExistingInstances();
  }

  await startProxy();
}

main().catch((err) => {
  console.error('[https-proxy] Fatal error:', err);
  if (MODE !== 'status') removePidFile();
  process.exit(1);
});
