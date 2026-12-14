import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import express from 'express';
import type { WebSocket } from 'ws';
import { SessionManager } from '../server/session-manager.js';
import { normalizeWorkspacePath } from '../server/config.js';
import { AcpClient } from '../server/acp-client.js';
import { WorkspaceError, type WorkspaceService } from '../server/workspace-service.js';
import { createApiRouter } from '../server/routes.js';
import { SubagentFeed, type SubagentContent } from '../client/lib/subagent-feed.js';
import type { ClientWsMessage, ServerWsMessage, SessionSnapshot } from '../shared/protocol.js';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createSubagentObserver, parseSubagentEvent,
  type SubagentObservation, type SubagentObserver, type SubagentObserverOptions,
} from '../server/subagent-observer.js';

const handler = 'subagent-observer-handler.mjs';
const marker = 'AGY_WEBUI_OBSERVER_V1';
const runtimeRoot = path.resolve(import.meta.dirname, '..');
const root = randomUUID();
const child = randomUUID();
const ids = { conversationId: child, rootConversationId: root };
const start = { ...ids, hookEventName: 'SessionStart' };
const secret = `private-fixture-${randomUUID()}`;
const ignored = { lastUserInput: secret, error: secret, cwd: secret, toolCall: { args: { prompt: secret } } };

async function fixture(t: TestContext, onChange?: (rootId: string, row: SubagentObservation) => void) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-observer-'));
  const cwd = path.join(home, 'work');
  const dataRoot = path.join(home, 'webui data');
  const options: SubagentObserverOptions = { runtimeRoot, dataRoot };
  const observers: SubagentObserver[] = [];
  t.after(async () => {
    await Promise.all(observers.map(observer => observer.close()));
    await fs.rm(home, { recursive: true, maxRetries: 5 });
  });
  await fs.mkdir(cwd);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
  };
  const changes: SubagentObservation[] = [];
  const errors: string[] = [];
  async function open() {
    const observer = await createSubagentObserver({
      ...options, onChange: row => { changes.push(row); onChange?.(row.rootConversationId, row); }, onError: stage => errors.push(stage),
    });
    observers.push(observer);
    return observer;
  }
  const observer = await open();
  const dir = observer.additionalDirectory;
  const agents = path.join(dir, '.agents');
  const state = path.join(path.dirname(dir), 'children.json');
  const marked = observer.envForAcp(env);
  async function invoke(payload?: object | string, childEnv = marked) {
    const proc = spawn(process.execPath, [handler], { cwd: agents, env: childEnv, windowsHide: true, timeout: 3000 });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => { stdout += chunk; });
    proc.stderr.on('data', chunk => { stderr += chunk; });
    const done = once(proc, 'close');
    if (payload !== undefined) proc.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    const [code] = await done;
    assert.equal(code, 0);
    assert(stdout === '{}' && !stderr, 'handler must return only the empty response');
  }
  return { home, cwd, env, changes, errors, observer, dir, agents, state, marked, invoke, open };
}

test('recognizes only explicit lifecycle events with distinct root and child UUIDs', () => {
  for (const value of [null, {}, start.hookEventName, { ...start, conversationId: root.toUpperCase() },
    { ...start, rootConversationId: undefined }, { ...start, conversationId: secret },
    { ...start, hookEventName: 'PostToolUse' }, { ...start, hookEventName: 'tool_call_update', status: 'completed' },
    { ...start, rootConversationId: [root] }, { ...start, hookEventName: ['Stop'] }]) {
    assert.equal(parseSubagentEvent(value), undefined);
  }
  assert.deepEqual(parseSubagentEvent({ ...start, ...ignored, conversationId: child.toUpperCase(), fullyIdle: true }), start);
  const stop = { ...ids, hookEventName: 'Stop' };
  assert.deepEqual(parseSubagentEvent({ ...stop, ...ignored, terminationReason: secret, fullyIdle: 'true' }), stop);
});

test('only the marked child environment enables hooks; invalid, unrelated and oversized inputs are silent', async t => {
  const { env, dir, agents, observer, invoke, marked, changes } = await fixture(t);
  assert.equal(env[marker], undefined);
  assert(marked[marker]);
  assert.deepEqual(await fs.readdir(dir), ['.agents']);
  assert.deepEqual((await fs.readdir(agents)).sort(), ['hooks.json', handler]);
  const config = await fs.readFile(path.join(agents, 'hooks.json'), 'utf8');
  const hooks = JSON.parse(config)['agy-webui-observer'];
  assert.deepEqual(Object.keys(hooks), ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
  assert(!config.includes(marked[marker]) && !config.includes(marker));
  assert(!(await fs.readFile(path.join(agents, handler), 'utf8')).includes(marked[marker]));
  await invoke(undefined, env);
  await invoke(start, env);
  await invoke(start, { ...env, [marker]: 'invalid' });
  await invoke(start, { ...env, [marker]: `${marked[marker].split(':')[0]}:${randomBytes(32).toString('hex')}` });
  await invoke(`{${secret}`);
  await invoke({ ...start, lastUserInput: 'x'.repeat(1024 * 1024) });
  await invoke({ ...start, rootConversationId: undefined });
  await invoke({ ...start, hookEventName: 'PostToolUse' });
  assert.deepEqual(changes, []);
  assert.deepEqual(observer.list(root), []);
});

test('wire format authenticates and encrypts only selected metadata, even at a reused port', async t => {
  const { invoke, env } = await fixture(t);
  const key = randomBytes(32);
  const received: Buffer[] = [];
  const server = createTcpServer(socket => socket.on('data', chunk => received.push(chunk)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const event = { ...ids, hookEventName: 'Stop', fullyIdle: false };
    await invoke({ ...event, ...ignored, terminationReason: secret }, {
      ...env, [marker]: `${address.port}:${key.toString('hex')}`,
    });
    const frame = Buffer.concat(received);
    assert(!frame.includes(child) && !frame.includes(secret));
    const decoder = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12));
    decoder.setAuthTag(frame.subarray(12, 28));
    const payload = Buffer.concat([decoder.update(frame.subarray(28)), decoder.final()]);
    assert.deepEqual(JSON.parse(payload.toString('utf8')), event);
  } finally {
    server.close();
  }
});

test('child lifecycle ignores parent completion, separates siblings and allows a subsequent invocation', async t => {
  const { invoke, changes, observer, state, errors } = await fixture(t);
  const sibling = randomUUID();
  await invoke({ ...start, ...ignored });
  await invoke(start);
  await invoke({ ...ids, hookEventName: 'PreInvocation' });
  await invoke({ ...ids, hookEventName: 'PostInvocation' });
  await invoke({ ...ids, hookEventName: 'Stop', conversationId: root, fullyIdle: true });
  await invoke({ ...ids, hookEventName: 'Stop', rootConversationId: randomUUID() });
  assert.deepEqual(changes.map(row => row.status), ['started', 'active', 'active']);
  assert.equal(observer.list(root)[0].status, 'active');
  await invoke({ ...start, conversationId: sibling });
  await invoke({ ...ids, ...ignored, hookEventName: 'Stop', terminationReason: 'USER_CANCELED', fullyIdle: false });
  const stopped = observer.list(root).find(row => row.conversationId === child)!;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.terminationReason, 'USER_CANCELED');
  assert.equal(stopped.fullyIdle, false);
  assert.equal(stopped.startedAt, changes[0].observedAt);
  assert.equal(observer.list(root).find(row => row.conversationId === sibling)?.status, 'started');
  stopped.status = 'active';
  assert.equal(observer.list(root).find(row => row.conversationId === child)?.status, 'stopped');
  await invoke({ ...ids, hookEventName: 'PreInvocation' });
  const next = observer.list(root).find(row => row.conversationId === child)!;
  assert.equal(next.status, 'active');
  assert(!('terminationReason' in next) && !('fullyIdle' in next));
  observer.markDisconnected();
  assert(observer.list(root).every(row => row.status === 'unknown'));
  await observer.close();
  assert(!JSON.stringify(changes).includes(secret));
  assert(!(await fs.readFile(state, 'utf8')).includes(secret));
  assert.deepEqual(errors, []);
});

test('restart rotates the marker, keeps stopped metadata, and treats stale activity as unknown', async t => {
  const { invoke, env, marked, observer, state, open, errors } = await fixture(t);
  const second = randomUUID();
  await Promise.all([
    invoke({ ...ids, hookEventName: 'PreInvocation' }),
    invoke({ ...ids, hookEventName: 'Stop', conversationId: second, terminationReason: 'ERROR' }),
  ]);
  await observer.close();
  const saved = JSON.parse(await fs.readFile(state, 'utf8'));
  assert.equal(saved.length, 2);
  await fs.writeFile(state, JSON.stringify(saved.map((row: object) => ({ ...row, ...ignored }))));
  const resumed = await open();
  assert.equal(resumed.additionalDirectory, observer.additionalDirectory);
  const next = resumed.envForAcp(env);
  assert(next[marker] !== marked[marker]);
  await invoke({ ...ids, hookEventName: 'Stop' }, marked);
  const records = resumed.list(root);
  assert(!JSON.stringify(records).includes(secret));
  assert.equal(records.find(row => row.conversationId === child)?.status, 'unknown');
  assert.equal(records.find(row => row.conversationId === second)?.status, 'stopped');
  await invoke({ ...ids, hookEventName: 'PostInvocation' }, next);
  assert.equal(resumed.list(root).find(row => row.conversationId === child)?.status, 'active');
  resumed.forget(root);
  await resumed.close();
  assert.deepEqual((await open()).list(root), []);
  assert.deepEqual(errors, []);
});

test('refuses to attach a contaminated workspace; corrupt state emits only a fixed diagnostic', async t => {
  const { observer, dir, open, errors, state } = await fixture(t);
  await observer.close();
  await fs.writeFile(state, `{${secret}`);
  await (await open()).close();
  assert.deepEqual(errors, ['read']);
  const unrelated = path.join(dir, 'unrelated');
  await fs.writeFile(unrelated, secret);
  await assert.rejects(open, /Unexpected item/);
  assert((await fs.readFile(unrelated, 'utf8')) === secret);
});

const bin = process.env.AGY_OBSERVER_TEST_BIN;
const rootPrompt = 'fixture-parent';
const childPrompt = 'fixture-child';
const progress = 'fixture-progress';
const answer = 'fixture-answer';
const steer = 'fixture-queued';
const afterStop = 'fixture-resume';
const firstReply = 'fixture-reply-one';
const nextReply = 'fixture-reply-two';

async function waitUntil(ready: () => boolean) {
  const limit = Date.now() + 15000;
  while (!ready()) {
    assert(Date.now() < limit, 'fixture timed out');
    await delay(40);
  }
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function acp(cwd: string, env: NodeJS.ProcessEnv, url: string, args: string[] = []) {
  const proc = spawn(bin!, ['acp', '--disable-telemetry', `--cloud_code_endpoint=${url}`, ...args], {
    cwd, env: {
      ...env, AGY_ACP_ENABLE_GATEWAY_AUTH: '1', AGY_LLM_GATEWAY_URL: url,
      AGY_LLM_GATEWAY_MODELS: 'gemini-3.1-pro-preview', AGY_LLM_GATEWAY_API_KEY: 'fixture-value',
    },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  type Result = { sessionId: string; agentInfo: { name: string; version: string }; protocolVersion: number; stopReason: string };
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
  const events = new EventEmitter();
  let serial = 0;
  const pending = new Map<number, (value?: { result: Result; error?: { code: number } }) => void>();
  const updates: { sessionId: string; kind: string; flags: string[] }[] = [];
  function abort() {
    for (const finish of pending.values()) finish();
  }
  proc.on('error', abort);
  proc.stdin.on('error', abort);
  proc.on('close', abort);
  createInterface({ input: proc.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (!msg.method) pending.get(msg.id)?.(msg);
    else if (msg.id != null) {
      if (events.listenerCount('serverRequest') && msg.method === 'session/request_permission') {
        const respond = (result: unknown) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        events.emit('serverRequest', { ...msg, respond });
        return;
      }
      const error = { code: -32601, message: 'unsupported' };
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error })}\n`);
    } else if (msg.params?.update) {
      events.emit('notification', msg);
      const { sessionId, update } = msg.params;
      const flags = [rootPrompt, childPrompt, progress, answer, steer, firstReply, afterStop, nextReply].filter(k => update.content?.text?.includes(k));
      updates.push({ sessionId, kind: update.sessionUpdate, flags });
    }
  });
  function request(method: string, params: Record<string, unknown>) {
    const id = ++serial;
    return new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timeout`)), 40000);
      pending.set(id, msg => {
        clearTimeout(timer);
        pending.delete(id);
        if (!msg || msg.error) reject(new Error(`${method} ${msg?.error?.code ?? 'closed'}`));
        else resolve(msg.result);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async function init() {
    const result = await request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agy-webui', version: '0.1.4' },
    });
    assert.equal(result.agentInfo.version, '1.5.30');
    assert.equal(result.agentInfo.name, 'Antigravity ACP Server');
    assert.equal(result.protocolVersion, 1);
  }
  async function close() {
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 3000);
    await closed;
    clearTimeout(timer);
  }
  const session = { cwd, mcpServers: [] };
  return {
    init, close, updates, events, request,
    flags: (id: string) => updates.filter(u => u.sessionId === id).flatMap(u => u.flags),
    create: (additionalDirectories?: string[]) => request('session/new', { ...session, additionalDirectories }),
    load: (sessionId: string, additionalDirectories?: string[]) => request('session/load', { ...session, sessionId, additionalDirectories }),
    prompt: (sessionId: string, text: string) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
  };
}

function fixtureUsage(output: number) {
  return { promptTokenCount: 1024, candidatesTokenCount: output, cachedContentTokenCount: 100 + output, totalTokenCount: 1024 + output };
}

async function mockGateway(approval = false, withMetrics = false) {
  const childGate = gate();
  const parentGate = gate();
  const state = { launched: false, childBlocked: false, parentBlocked: false, childInputs: [] as string[][], rootInputs: [] as string[][] };
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!req.url?.includes('streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function send(part: object, final = true, output = 91) {
      const candidate = { content: { role: 'model', parts: [part] }, finishReason: final ? 'STOP' : undefined };
      const usageMetadata = withMetrics && final ? fixtureUsage(output) : undefined;
      res.write(`data: ${JSON.stringify({ candidates: [candidate], usageMetadata })}\n\n`);
      if (final) res.end();
    }
    const hasTools = JSON.parse(raw).tools?.length;
    const markers = [progress, answer, steer, firstReply, afterStop, nextReply].filter(k => raw.includes(k));
    if (hasTools && raw.includes(rootPrompt)) state.rootInputs.push(markers);
    if (hasTools && raw.includes(rootPrompt) && !state.launched) {
      state.launched = true;
      send({ functionCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: childPrompt, Role: 'fixture' } } });
    } else if (hasTools && raw.includes(childPrompt) && !raw.includes(rootPrompt)) {
      state.childInputs.push(markers);
      if (markers.includes(afterStop)) return send({ text: nextReply }, true, 37);
      if (markers.includes(steer)) return send({ text: firstReply }, true, 23);
      if (approval && !state.childBlocked) {
        state.childBlocked = true;
        await childGate.wait;
        if (withMetrics) send({ thought: true, text: 'fixture-plan' }, false);
        send({ functionCall: { name: 'run_command', args: {
          CommandLine: 'node -e "console.log(1234)"', IsDaemon: false, WaitMsBeforeAsync: 10000, toolSummary: 'fixture check',
        } } }, true, 44);
        return;
      }
      if (withMetrics) send({ thought: true, text: 'fixture-thought' }, false);
      send({ text: progress }, false);
      state.childBlocked = true;
      await childGate.wait;
      send({ text: answer }, true, markers.includes(progress) ? 26 : 15);
    } else {
      if (hasTools && raw.includes(rootPrompt)) {
        state.parentBlocked = true;
        await parentGate.wait;
      }
      send({ text: 'fixture-end' });
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url, state, childGate, parentGate,
    close: () => { model.closeAllConnections(); model.close(); },
  };
}

test('AGY 1.5.30: owner streams the loaded child while a second ACP process replays a snapshot', { skip: !bin }, async t => {
  const { cwd, marked, env, dir, observer, changes, errors } = await fixture(t);
  const gateway = await mockGateway();
  const parent = acp(cwd, marked, gateway.url);
  let reader: ReturnType<typeof acp> | undefined;
  let turn: Promise<unknown> | undefined;
  try {
    await parent.init();
    const { sessionId } = await parent.create([dir]);
    let finished = false;
    turn = parent.prompt(sessionId, rootPrompt).finally(() => { finished = true; });
    await Promise.race([turn, waitUntil(() => gateway.state.childBlocked && gateway.state.parentBlocked)]);
    assert(!finished);
    assert(parent.updates.some(u => u.sessionId === sessionId && u.kind === 'tool_call_update'));
    const [running] = observer.list(sessionId);
    assert.equal(running?.status, 'active');
    const id = running.conversationId;
    reader = acp(cwd, env, gateway.url);
    await reader.init();
    await parent.load(id);
    await reader.load(id);
    assert.deepEqual(parent.flags(id), [progress]);
    assert.deepEqual(reader.flags(id), [progress]);
    gateway.childGate.release();
    await waitUntil(() => observer.list(sessionId)[0]?.status === 'stopped' && parent.flags(id).includes(answer));
    assert(!finished);
    assert.deepEqual(parent.flags(id), [progress, answer]);
    assert.deepEqual(reader.flags(id), [progress]);
    assert.deepEqual(changes.map(row => row.hookEventName), ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
    assert.equal(changes.at(-1)?.terminationReason, 'NO_TOOL_CALL');
    assert(!parent.flags(sessionId).includes(answer));
    reader.updates.length = 0;
    await reader.load(id);
    assert.deepEqual(reader.flags(id), [progress]);
    parent.updates.length = 0;
    const loads = await Promise.allSettled([parent.load(id), parent.load(id)]);
    assert(loads.some(result => result.status === 'rejected') || parent.flags(id).filter(v => v === progress).length > 1);
    gateway.parentGate.release();
    await turn;
    assert.deepEqual(errors, []);
  } finally {
    gateway.childGate.release();
    gateway.parentGate.release();
    await turn?.catch(() => {});
    await Promise.all([reader?.close(), parent.close()]);
    gateway.close();
  }
});

for (const mode of ['load', 'argv', 'same-process']) {
  test(`AGY 1.5.30: existing session with ${mode}`, { skip: !bin }, async t => {
    const { cwd, marked, dir, observer } = await fixture(t);
    const gateway = await mockGateway();
    gateway.childGate.release();
    gateway.parentGate.release();
    let client = acp(cwd, marked, gateway.url);
    try {
      await client.init();
      const { sessionId } = await client.create();
      await client.prompt(sessionId, 'fixture-seed');
      if (mode !== 'same-process') {
        await client.close();
        client = acp(cwd, marked, gateway.url, mode === 'argv' ? ['--add-dir', dir] : []);
        await client.init();
      }
      await client.load(sessionId, mode === 'argv' ? undefined : [dir]);
      await client.prompt(sessionId, rootPrompt);
      assert(gateway.state.childBlocked);
      assert.equal(observer.list(sessionId)[0]?.status, 'stopped');
    } finally {
      await client.close();
      gateway.close();
    }
  });
}

function socket(manager: SessionManager) {
  const frames: ServerWsMessage[] = [];
  const raw = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, send: (text: string) => frames.push(JSON.parse(text)),
    close() { this.readyState = 3; raw.emit('close'); },
  });
  const ws = raw as unknown as WebSocket;
  manager.registerSocket(ws);
  return { ws, frames };
}

function managed(observer: SubagentObserver, cwd: string, events: EventEmitter,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>, agySettingsPath?: string, brainRoots: string[] = []) {
  const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
  const access = { trusted: true, revoked: new Set<WebSocket>(), multiProcess: false, source, cancelled: [] as string[] };
  const workspace = { path: cwd, normalizedPath: normalizeWorkspacePath(cwd), name: 'fixture' };
  const workspaces = {
    listTrusted: () => access.trusted ? [workspace] : [],
    assertTrusted: (value: string) => {
      if (!access.trusted || value !== cwd) throw new WorkspaceError('fixture untrusted', 403);
      return workspace;
    },
  } as unknown as WorkspaceService;
  const getConnectionIdentity = () => access.multiProcess ? { ...access.source, processPerSession: true } : access.source;
  const transport = new AcpClient({ agyBin: 'unused' });
  Object.assign(transport, {
    getConnectionIdentity, sendRawRequest: request,
    writeJson: (value: { method: string; params: { sessionId: string } }) => {
      assert.equal(value.method, 'session/cancel');
      access.cancelled.push(value.params.sessionId);
    },
  });
  const client = Object.assign(events, { request, notify: async () => {}, getConnectionIdentity,
    promptSubagent: transport.promptSubagent.bind(transport), cancelSubagent: transport.cancelSubagent.bind(transport),
  });
  const manager = new SessionManager(client as unknown as AcpClient, workspaces, {
    observer, brainRoots, initialMetaWaitMs: 0, textIdleFinalizeMs: 0, agySettingsPath,
    isSocketAuthorized: ws => !access.revoked.has(ws),
  });
  return { manager, access };
}

async function managedFixture(t: TestContext, settings?: object) {
  const events = new EventEmitter();
  const { cwd, observer, invoke } = await fixture(t, id => manager.publishSubagents(id));
  const agySettingsPath = settings && path.join(cwd, 'settings.json');
  if (agySettingsPath) await fs.writeFile(agySettingsPath, JSON.stringify(settings));
  const loaded = gate();
  const resume = gate();
  const state = { loads: 0, listedCwd: cwd, responseCwd: cwd };
  function chunk(text: string) {
    events.emit('notification', { method: 'session/update', params: {
      sessionId: child, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    } });
  }
  const { manager, access } = managed(observer, cwd, events, async method => {
    if (method === 'session/new') return { sessionId: root };
    if (method === 'session/list') return { sessions: [{ sessionId: root, cwd }, { sessionId: child, cwd: state.listedCwd }] };
    if (method === 'session/load') {
      state.loads++;
      chunk(progress);
      loaded.release();
      await resume.wait;
      return { sessionId: child, cwd: state.responseCwd };
    }
    throw new Error(`unexpected method: ${method}`);
  }, agySettingsPath);
  await manager.createSession(cwd);
  const first = socket(manager);
  await manager.subscribe(first.ws, root);
  await invoke(start);
  return { first, manager, access, loaded, resume, chunk, events, state, cwd, observer, invoke };
}

test('child views share replay, authorize root and socket, isolate updates and reset on ACP reconnect', async t => {
  const { first, manager, access, loaded, resume, chunk, events, state, observer } = await managedFixture(t);
  const second = socket(manager);
  assert.equal(manager.getCachedSnapshot(root)?.subagents?.[0].conversationId, child);
  assert(first.frames.some(f => f.type === 'session_delta' && f.patch.kind === 'subagents_update'));
  assert(manager.hasAnyActiveWork());
  assert.deepEqual((await manager.listSessions()).map(s => s.sessionId), [root]);
  await manager.subscribe(second.ws, child);
  assert.equal(second.frames.at(-1)?.type, 'error');
  await assert.rejects(manager.subagentSnapshot(randomUUID(), child), /找不到此子会话/);
  await assert.rejects(manager.subagentSnapshot(root, randomUUID()), /找不到此子会话/);
  await assert.rejects(manager.loadOrGetSession(child), /只读/);
  await assert.rejects(manager.sendPrompt(child, 'forbidden'), /只读/);
  assert.equal(state.loads, 0);
  await manager.subscribe(second.ws, root, true);
  const replay = Promise.all([manager.subscribe(first.ws, child), manager.subscribe(second.ws, child), manager.subagentSnapshot(root, child)]);
  await loaded.wait;
  assert(!JSON.stringify(first.frames).includes(progress));
  manager.unsubscribe(second.ws, root);
  resume.release();
  const [, , snapshot] = await replay;
  assert.equal(snapshot.sessionId, child);
  assert.equal(state.loads, 1);
  assert.equal(first.frames.at(-1)?.type, 'subagent_snapshot');
  assert(!JSON.stringify(second.frames).includes(progress));
  chunk(answer);
  assert.equal(first.frames.at(-1)?.type, 'subagent_delta');
  assert(JSON.stringify(first.frames).includes(answer));
  assert(!JSON.stringify(manager.getCachedSnapshot(root)).includes(answer));
  assert(!JSON.stringify(second.frames).includes(answer));
  await manager.subscribe(first.ws, child);
  assert.equal(state.loads, 1);
  events.emit('status', { connected: false, version: 'fixture' });
  assert.equal(observer.list(root)[0].status, 'unknown');
  assert(!manager.hasAnyActiveWork());
  events.emit('processStarted');
  events.emit('status', { connected: true, version: 'fixture' });
  access.multiProcess = true;
  await manager.subscribe(first.ws, child);
  assert.equal(state.loads, 2);
  const latest = first.frames.at(-1);
  assert(latest?.type === 'subagent_snapshot' && !latest.live);
  assert(!JSON.stringify(latest).includes(answer));
  access.revoked.add(first.ws);
  chunk(secret);
  assert.equal(first.ws.readyState, 3);
  assert(!JSON.stringify(first.frames).includes(secret));
});

test('workspaces are verified before, during and after child replay; permission requests stay isolated', async t => {
  const { manager, state, cwd, first, loaded, resume, access, events, chunk } = await managedFixture(t);
  state.listedCwd = path.join(cwd, 'different');
  await assert.rejects(manager.subagentSnapshot(root, child), /工作区不匹配/);
  assert.equal(state.loads, 0);
  state.listedCwd = cwd;
  state.responseCwd = path.join(cwd, 'different');
  await manager.listSessions();
  const load = manager.subscribe(first.ws, child);
  await loaded.wait;
  resume.release();
  await load;
  assert.equal(first.frames.at(-1)?.type, 'subagent_error');
  assert(!JSON.stringify(first.frames).includes(progress));
  state.responseCwd = cwd;
  await manager.subscribe(first.ws, child);
  assert.equal(first.frames.at(-1)?.type, 'subagent_snapshot');
  let response: unknown;
  events.emit('serverRequest', { id: 10, method: 'session/request_permission', params: { sessionId: child }, respond: (value: unknown) => { response = value; } });
  assert.deepEqual(response, { outcome: { outcome: 'cancelled' } });
  access.trusted = false;
  chunk(secret);
  assert(!JSON.stringify(first.frames).includes(secret));
  assert.throws(() => manager.listSubagents(root), /untrusted/);
  await assert.rejects(manager.subagentSnapshot(root, child), /untrusted/);
});

test('revoked trust while a child load is pending prevents publishing the replay', async t => {
  const { manager, first, loaded, resume, access } = await managedFixture(t);
  const pending = manager.subscribe(first.ws, child);
  await loaded.wait;
  access.trusted = false;
  resume.release();
  await pending;
  assert(!JSON.stringify(first.frames).includes(progress));
  assert(!first.frames.some(f => f.type === 'subagent_snapshot'));
});

async function routes(t: TestContext, manager: SessionManager) {
  const app = express();
  app.use(express.json());
  const requireAuth: express.RequestHandler = (req, res, next) => {
    if (req.headers.authorization !== 'fixture') { res.sendStatus(401); return; }
    next();
  };
  app.use('/api', createApiRouter({ sessions: manager, auth: { requireAuth }, webuiVersion: 'fixture', config: {} } as unknown as Parameters<typeof createApiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/sessions/${root}/subagents`;
  const headers = { authorization: 'fixture' };
  const post = async (id: string, action: string, body: object, auth = true) => fetch(`${base}/${id}/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? headers : {}) }, body: JSON.stringify(body),
  });
  return { base, headers, address, post };
}

test('subagent routes require authentication, trusted roots and observed associations', async t => {
  const { manager, state, resume, access, events } = await managedFixture(t);
  const { base, headers, address } = await routes(t, manager);
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(`${base}/${child}`)).status, 401);
  const list = await fetch(base, { headers });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await list.json(), { subagents: manager.listSubagents(root) });
  assert.equal((await fetch(`${base}/${randomUUID()}`, { headers })).status, 404);
  assert.equal(state.loads, 0);
  resume.release();
  const view = await fetch(`${base}/${child}`, { headers });
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('cache-control'), 'no-store');
  assert((await view.text()).includes(progress));
  const results = ask(events);
  const pending = manager.getAllPendingInteractions().permissions[0];
  const resolve = (id: string, authenticated = true) => fetch('http://127.0.0.1:' + address.port + '/api/sessions/' + id + '/permissions/' + pending.requestId, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(authenticated ? headers : {}) },
    body: JSON.stringify({ outcome: 'selected', optionId: 'deny' }),
  });
  assert.equal((await resolve(child, false)).status, 401);
  assert.deepEqual(await (await resolve(root)).json(), { ok: true, resolved: false });
  assert.deepEqual(results, []);
  assert.deepEqual(await (await resolve(child)).json(), { ok: true, resolved: true });
  assert.deepEqual(results, [{ outcome: { outcome: 'selected', optionId: 'deny' } }]);
  access.trusted = false;
  assert.equal((await fetch(`${base}/${child}`, { headers })).status, 403);
});

test('client replaces replay, ignores unrelated streams and waits for root resubscription on reconnect', () => {
  const sent: ClientWsMessage[] = [];
  const received: SubagentContent[] = [];
  const feed = new SubagentFeed();
  const send = (msg: ClientWsMessage) => { sent.push(msg); return true; };
  feed.connection(true, send);
  const stop = feed.watch(root, child, value => received.push(value));
  assert.deepEqual(sent, [{ type: 'subscribe', sessionId: child }]);
  const snapshot = { sessionId: child, messages: [{ id: 'm', role: 'assistant', blocks: [{ kind: 'text', id: 'b', text: progress }] }] } as SessionSnapshot;
  const patch = { kind: 'block_text_delta', blockKind: 'text', messageId: 'm', blockId: 'b', delta: answer } as const;
  feed.receive({ type: 'subagent_snapshot', rootId: root, snapshot, live: true });
  feed.receive({ type: 'subagent_delta', rootId: randomUUID(), sessionId: child, patch });
  feed.receive({ type: 'subagent_delta', rootId: root, sessionId: randomUUID(), patch });
  assert.equal(received.length, 2);
  feed.receive({ type: 'subagent_delta', rootId: root, sessionId: child, patch });
  assert(JSON.stringify(received.at(-1)).includes(progress + answer));
  feed.receive({ type: 'subagent_control', rootId: root, sessionId: child, control: { mode: 'queue', key: 'initial' } });
  const ready = received.at(-1);
  assert(ready?.phase === 'ready');
  assert.deepEqual(ready.snapshot.subagentControl, { mode: 'queue', key: 'initial' });
  feed.connection(false);
  feed.receive({ type: 'subagent_control', rootId: root, sessionId: child, control: { mode: 'queue', key: 'stale' } });
  assert.equal(received.at(-1)?.phase, 'offline');
  feed.connection(true, send);
  feed.receive({ type: 'acp_status', connected: true, version: 'fixture' });
  feed.receive({ type: 'session_snapshot', snapshot });
  assert.equal(sent.length, 1);
  feed.receive({ type: 'session_snapshot', snapshot: { ...snapshot, sessionId: root } });
  assert.equal(sent.length, 2);
  feed.receive({ type: 'subagent_snapshot', rootId: root, snapshot, live: true });
  assert(!JSON.stringify(received.at(-1)).includes(answer));
  feed.receive({ type: 'acp_status', connected: false, version: 'fixture' });
  feed.receive({ type: 'acp_status', connected: true, version: 'fixture' });
  assert.equal(sent.length, 3);
  feed.receive({ type: 'subagent_error', rootId: root, sessionId: child, message: 'fixture' });
  assert.equal(received.at(-1)?.phase, 'error');
  stop();
  assert.deepEqual(sent.at(-1), { type: 'unsubscribe', sessionId: child });
  feed.receive({ type: 'subagent_snapshot', rootId: root, snapshot, live: true });
  assert.equal(received.at(-1)?.phase, 'error');
});

test('AGY 1.5.30: manager deduplicates simultaneous WS and HTTP reads while parent and child run', { skip: !bin }, async t => {
  const { cwd, marked, dir, observer, errors } = await fixture(t, id => manager.publishSubagents(id));
  const gateway = await mockGateway();
  const owner = acp(cwd, marked, gateway.url, ['--add-dir', dir]);
  let loads = 0;
  const { manager } = managed(observer, cwd, owner.events, async (method, params) => {
    if (method === 'session/load') loads++;
    return owner.request(method, params);
  });
  let turn: Promise<unknown> | undefined;
  try {
    await owner.init();
    const { sessionId } = await manager.createSession(cwd);
    const one = socket(manager);
    const two = socket(manager);
    await Promise.all([manager.subscribe(one.ws, sessionId), manager.subscribe(two.ws, sessionId)]);
    let finished = false;
    turn = manager.sendPrompt(sessionId, rootPrompt).finally(() => { finished = true; });
    await Promise.race([turn, waitUntil(() => gateway.state.childBlocked && gateway.state.parentBlocked)]);
    assert(!finished);
    const [row] = manager.listSubagents(sessionId);
    assert.equal(row?.status, 'active');
    const id = row.conversationId;
    const [, , snapshot] = await Promise.all([manager.subscribe(one.ws, id), manager.subscribe(two.ws, id), manager.subagentSnapshot(sessionId, id)]);
    assert.equal(loads, 1);
    assert.equal(snapshot.sessionId, id);
    assert.equal(JSON.stringify(snapshot.messages).split(progress).length, 2);
    for (const peer of [one, two]) {
      const replay = peer.frames.filter(frame => frame.type === 'subagent_snapshot');
      assert.equal(replay.length, 1);
      assert.equal(replay[0].live, true);
      assert.equal(JSON.stringify(replay).split(progress).length, 2);
    }
    gateway.childGate.release();
    await waitUntil(() => manager.listSubagents(sessionId)[0]?.status === 'stopped' && owner.flags(id).includes(answer));
    assert(!finished);
    assert.equal(manager.listSubagents(sessionId)[0].terminationReason, 'NO_TOOL_CALL');
    for (const peer of [one, two]) {
      const frames = peer.frames.filter(frame => frame.type === 'subagent_delta');
      assert.equal(JSON.stringify(frames).split(answer).length, 2);
      assert(!JSON.stringify(peer.frames.filter(frame => frame.type === 'session_delta')).includes(answer));
    }
    assert.equal((await manager.subagentSnapshot(sessionId, id)).isRunning, false);
    assert.equal(loads, 1);
    gateway.parentGate.release();
    await turn;
    assert.deepEqual(errors, []);
  } finally {
    gateway.childGate.release();
    gateway.parentGate.release();
    await turn?.catch(() => {});
    await owner.close();
    gateway.close();
  }
});

function fixtureBrain(home: string) {
  return path.join(home, '.gemini', 'antigravity-cli', 'brain');
}

function modelCalls(snapshot: SessionSnapshot) {
  return snapshot.messages.flatMap(message => message.blocks.flatMap(block => {
    const call = block.kind === 'text' ? block.stepUsage?.modelCall : block.kind === 'tool' ? block.tool.modelCall :
      block.kind === 'thought' ? block.modelCall : undefined;
    if (!call) return [];
    assert.equal(message.role, 'assistant');
    return [{ kind: block.kind, ...call }];
  }));
}

function verifyCalls(snapshot: SessionSnapshot, outputs: number[]) {
  const calls = modelCalls(snapshot);
  assert.deepEqual(calls.map(call => call.metrics.outputTokens), outputs);
  for (const { kind, metrics, shared } of calls) {
    assert.equal(shared, kind === 'tool');
    assert(metrics.ttftMs! > 0 && metrics.streamingDurationMs! > 0);
    assert.equal(metrics.cacheReadTokens, 100 + metrics.outputTokens!);
    assert.equal(metrics.cacheWriteTokens, undefined);
    assert(Number.isFinite(metrics.outputTokens! * 1000 / metrics.streamingDurationMs!));
  }
  return calls;
}

async function reloadCalls(f: Awaited<ReturnType<typeof fixture>>, url: string, rootId: string, id: string) {
  const reader = acp(f.cwd, f.env, url);
  const { manager } = managed(f.observer, f.cwd, reader.events, reader.request, undefined, [fixtureBrain(f.home)]);
  try {
    await reader.init();
    await manager.loadOrGetSession(rootId, f.cwd);
    const { ws, frames } = socket(manager);
    await manager.subscribe(ws, rootId);
    await manager.subscribe(ws, id);
    const replay = frames.find(frame => frame.type === 'subagent_snapshot');
    assert(replay && replay.rootId === rootId && replay.snapshot.sessionId === id);
    assert(!frames.some(frame => frame.type === 'subagent_delta'));
    return modelCalls(replay.snapshot);
  } finally {
    await reader.close();
  }
}

test('AGY 1.5.30: continuation queues and resumes in the loaded child before the root settles', { skip: !bin }, async t => {
  const f = await fixture(t, (id, row) => manager.publishSubagents(id, row));
  const { cwd, marked, dir, observer, errors } = f;
  const gateway = await mockGateway(false, true);
  const owner = acp(cwd, marked, gateway.url, ['--add-dir', dir]);
  const requests: { method: string; sessionId: unknown }[] = [];
  const { manager, access } = managed(observer, cwd, owner.events, (method, params) => {
    requests.push({ method, sessionId: params.sessionId });
    return owner.request(method, params);
  }, undefined, [fixtureBrain(f.home)]);
  let turn: Promise<unknown> | undefined;
  try {
    await owner.init();
    const { sessionId } = await manager.createSession(cwd);
    const { ws, frames } = socket(manager);
    await manager.subscribe(ws, sessionId);
    turn = manager.sendPrompt(sessionId, rootPrompt);
    await Promise.race([turn, waitUntil(() => gateway.state.childBlocked && gateway.state.parentBlocked)]);
    const id = observer.list(sessionId)[0].conversationId;
    const snapshot = () => manager.subagentSnapshot(sessionId, id);
    const control = () => frames.filter(frame => frame.type === 'subagent_control').at(-1)?.control;
    await manager.subscribe(ws, id);
    const original = (await snapshot()).subagentControl;
    assert(original?.mode === 'queue', JSON.stringify(original));
    assert.equal(manager.sendSubagentPrompt(sessionId, id, original.key, steer), 'queue');
    assert.equal(control()?.mode, 'queued');
    assert.throws(() => manager.sendSubagentPrompt(sessionId, id, original.key, steer), WorkspaceError);
    await delay(120);
    assert(!JSON.stringify((await snapshot()).messages).includes(steer));
    gateway.childGate.release();
    await waitUntil(() => control()?.mode === 'continue');
    const idle = control();
    assert(idle?.mode === 'continue');
    assert.equal(manager.sendSubagentPrompt(sessionId, id, idle.key, afterStop), 'continue');
    await waitUntil(() => control()?.mode === 'continue');
    const transcript = (await snapshot()).messages.map(m => [m.role, m.blocks.map(b => b.kind === 'text' ? b.text.trim() : '').join('')]);
    assert.deepEqual(transcript, [
      ['assistant', progress + answer], ['user', steer], ['assistant', firstReply], ['user', afterStop], ['assistant', nextReply],
    ]);
    assert.deepEqual(gateway.state.childInputs, [[], [progress, answer, steer], [progress, answer, steer, firstReply, afterStop]]);
    assert(!JSON.stringify(manager.getCachedSnapshot(sessionId)?.messages).includes(steer));
    assert.equal(requests.filter(r => r.method === 'session/new').length, 1);
    assert.deepEqual(requests.filter(r => r.method === 'session/load').map(r => r.sessionId), [id]);
    assert.deepEqual(requests.filter(r => r.method === 'session/prompt').map(r => r.sessionId), [sessionId, id, id]);
    const live = new SubagentFeed();
    let latest: SessionSnapshot | undefined;
    live.connection(true, () => true);
    live.watch(sessionId, id, content => { if (content.phase === 'ready') latest = content.snapshot; });
    let received = 0;
    await waitUntil(() => {
      while (received < frames.length) live.receive(frames[received++]);
      return Boolean(latest && modelCalls(latest).length === 3);
    });
    const calls = verifyCalls(await snapshot(), [15, 23, 37]);
    assert.deepEqual(calls.map(call => call.kind), ['text', 'text', 'text']);
    assert.deepEqual(modelCalls(latest!), calls);
    const initial = frames.find(frame => frame.type === 'subagent_snapshot');
    assert(initial && !modelCalls(initial.snapshot).length);
    assert(manager.getCachedSnapshot(sessionId)?.isRunning);
    assert(!modelCalls(manager.getCachedSnapshot(sessionId)!).some(call => call.metrics.outputTokens !== 91));
    gateway.parentGate.release();
    await turn;
    assert.deepEqual(await reloadCalls(f, gateway.url, sessionId, id), calls);
    access.source = { ...access.source };
    assert.deepEqual(modelCalls(await snapshot()), []);
    assert.equal(control()?.mode, 'disabled');
    assert(gateway.state.rootInputs.some(markers => markers.includes(firstReply) && markers.includes(nextReply)));
    assert.deepEqual(errors, []);
  } finally {
    gateway.childGate.release();
    gateway.parentGate.release();
    await turn?.catch(() => {});
    await owner.close();
    gateway.close();
  }
});

async function writingFixture(t: TestContext, historical = false) {
  const events = new EventEmitter();
  const { cwd, observer, invoke } = await fixture(t, (id, row) => manager.publishSubagents(id, row));
  const rootGate = gate();
  const childGate = gate();
  const started = gate();
  const sent: unknown[] = [];
  const loads: unknown[] = [];
  const { manager, access } = managed(observer, cwd, events, async (method, params) => {
    if (method === 'session/new') return { sessionId: root };
    if (method === 'session/list') return { sessions: [{ sessionId: root, cwd }, { sessionId: child, cwd }] };
    if (method === 'session/load') {
      loads.push(params.sessionId);
      return { sessionId: params.sessionId, cwd };
    }
    assert.equal(method, 'session/prompt');
    if (params.sessionId === root) {
      started.release();
      await rootGate.wait;
      return { stopReason: 'end_turn' };
    }
    sent.push(params);
    await childGate.wait;
    return { stopReason: access.cancelled.length ? 'cancelled' : 'end_turn' };
  });
  await manager.createSession(cwd);
  const { ws, frames } = socket(manager);
  await manager.subscribe(ws, root);
  if (historical) await invoke(start);
  const turn = manager.sendPrompt(root, rootPrompt);
  t.after(async () => { childGate.release(); rootGate.release(); await turn; });
  await started.wait;
  if (!historical) await invoke(start);
  await invoke({ ...ids, hookEventName: 'PreInvocation' });
  assert.throws(() => manager.sendSubagentPrompt(root, child, randomUUID(), 'forged'), WorkspaceError);
  assert.equal(loads.length, 0);
  await manager.subscribe(ws, child);
  const control = async () => (await manager.subagentSnapshot(root, child)).subagentControl;
  const current = await control();
  const key = current && 'key' in current ? current.key : '';
  return { invoke, access, manager, events, ws, frames, sent, loads, key, control, childGate, rootGate, turn };
}

test('continuation HTTP validates auth, exact ownership, plain text, permission, single use and targeted cancel', async t => {
  const { manager, events, key, sent, loads, access, control, childGate, invoke } = await writingFixture(t);
  const { post } = await routes(t, manager);
  const body = { key, text: steer };
  assert.equal((await post(child, 'prompt', body, false)).status, 401);
  assert.equal((await post(child, 'cancel', body, false)).status, 401);
  assert.equal((await post(randomUUID(), 'prompt', body)).status, 404);
  assert.throws(() => manager.sendSubagentPrompt(randomUUID(), child, key, steer), WorkspaceError);
  for (const text of [123, null, ' ', ' /compact', 'a'.repeat(16001)]) {
    assert.equal((await post(child, 'prompt', { key, text })).status, 400);
  }
  const approval = ask(events);
  assert.equal((await control())?.mode, 'disabled');
  assert.equal((await post(child, 'prompt', body)).status, 409);
  const [request] = manager.getAllPendingInteractions().permissions;
  assert(manager.respondPermission(child, request.requestId, 'selected', 'deny'));
  assert.deepEqual(approval, [{ outcome: { outcome: 'selected', optionId: 'deny' } }]);
  const results = await Promise.all([post(child, 'prompt', body), post(child, 'prompt', body)]);
  assert.deepEqual(results.map(response => response.status).sort(), [202, 409]);
  assert.deepEqual(sent, [{ sessionId: child, prompt: [{ type: 'text', text: steer }] }]);
  const queued = await control();
  assert(queued?.mode === 'queued' && queued.queuedText === steer);
  assert.equal((await post(child, 'prompt', { key: queued.key, text: afterStop })).status, 409);
  assert.equal((await post(child, 'cancel', body)).status, 409);
  const sibling = randomUUID();
  await invoke({ ...start, conversationId: sibling });
  const own = ask(events);
  const other = ask(events, sibling);
  assert.equal((await post(child, 'cancel', { key: queued.key })).status, 202);
  assert.equal((await post(child, 'cancel', { key: queued.key })).status, 409);
  assert.equal((await control())?.mode, 'cancelling');
  assert.deepEqual(own, [cancelled]);
  assert.deepEqual(other, []);
  assert.deepEqual(access.cancelled, [child]);
  assert.deepEqual(loads, [child]);
  childGate.release();
  await delay(0);
  assert.equal((await control())?.mode, 'disabled');
  assert(manager.getCachedSnapshot(root)?.isRunning);
});

test('continuation cannot revive old children or reuse a different process or unsupported ACP version', async t => {
  const old = await writingFixture(t, true);
  assert.equal((await old.control())?.mode, 'disabled');
  const { manager, key, access, control, sent, events } = await writingFixture(t);
  const deny = async () => {
    assert.equal((await control())?.mode, 'disabled');
    assert.throws(() => manager.sendSubagentPrompt(root, child, key, steer), WorkspaceError);
  };
  access.multiProcess = true;
  await deny();
  access.multiProcess = false;
  access.source.version = '1.5.31';
  await deny();
  access.source.version = '1.5.30';
  access.source = { ...access.source };
  await deny();
  events.emit('status', { connected: false });
  assert.throws(() => manager.sendSubagentPrompt(root, child, key, steer), WorkspaceError);
  assert.deepEqual(sent, []);
});

test('continuation needs normal idle stop and rejects stale keys, untrusted roots and post-turn writes', async t => {
  const { manager, invoke, key, control, sent, rootGate, turn } = await writingFixture(t);
  const stop = { ...ids, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' };
  for (const event of [stop, { ...stop, fullyIdle: false }, { ...stop, fullyIdle: true, terminationReason: 'ERROR' }]) {
    await invoke(event);
    assert.equal((await control())?.mode, 'disabled');
  }
  await invoke({ ...stop, fullyIdle: true });
  const idle = await control();
  assert(idle?.mode === 'continue');
  assert.throws(() => manager.sendSubagentPrompt(root, child, key, steer), WorkspaceError);
  rootGate.release();
  await turn;
  assert.equal((await control())?.mode, 'disabled');
  assert.throws(() => manager.sendSubagentPrompt(root, child, idle.key, steer), WorkspaceError);
  assert.deepEqual(sent, []);
  const revoked = await writingFixture(t);
  revoked.access.trusted = false;
  assert.throws(() => revoked.manager.sendSubagentPrompt(root, child, revoked.key, steer), /untrusted/);
  assert.deepEqual(revoked.sent, []);
});

test('root cancellation targets the pending child; reconnect never forwards an earlier request', async t => {
  const { manager, access, events, key, sent, control, childGate } = await writingFixture(t);
  manager.sendSubagentPrompt(root, child, key, steer);
  const queued = await control();
  assert(queued?.mode === 'queued');
  await manager.cancelTurn(root);
  assert.deepEqual(access.cancelled, [child]);
  assert.equal((await control())?.mode, 'cancelling');
  events.emit('processStarted');
  assert.throws(() => manager.cancelSubagentPrompt(root, child, queued.key), WorkspaceError);
  childGate.release();
  await delay(0);
  assert.equal((await control())?.mode, 'disabled');
  assert.equal(sent.length, 1);
});

function ask(events: EventEmitter, sessionId: string = child) {
  const replies: unknown[] = [];
  events.emit('serverRequest', {
    id: 6543, method: 'session/request_permission',
    params: {
      sessionId, toolCall: { name: 'run_command', kind: 'execute', title: 'Fixture', rawInput: { CommandLine: 'node -v' } },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
    },
    respond: (value: unknown) => replies.push(value),
  });
  return replies;
}

const cancelled = { outcome: { outcome: 'cancelled' } };

test('child approval uses only the offered option on the exact child, survives viewer reconnect, and closes on stop', async t => {
  const { first, manager, events, invoke } = await managedFixture(t, { toolPermission: 'always-proceed', permissions: { allow: ['command(node -v)'] } });
  assert.deepEqual(ask(events, randomUUID()), [cancelled]);
  const sibling = randomUUID();
  await invoke({ ...start, conversationId: sibling });
  const replies = ask(events);
  const second = ask(events, sibling);
  assert.deepEqual(replies, []);
  assert.deepEqual(second, []);
  const pending = manager.getAllPendingInteractions().permissions;
  assert.equal(pending.length, 2);
  assert.equal(pending[0].sessionId, child);
  assert.equal(pending[0].rootSessionId, root);
  assert(first.frames.some(frame => frame.type === 'permission_requested' && frame.permission.sessionId === child));
  first.ws.close();
  const later = socket(manager);
  await manager.subscribe(later.ws, root);
  const latest = later.frames.at(-1);
  assert(latest?.type === 'session_snapshot');
  assert.deepEqual(latest.snapshot.pendingPermissions, JSON.parse(JSON.stringify(pending)));
  const { requestId } = pending[0];
  assert(!manager.respondPermission(root, requestId, 'selected', 'allow'));
  assert(!manager.respondPermission(sibling, requestId, 'selected', 'allow'));
  assert(!manager.respondPermission(child, requestId, 'selected', 'allow_always'));
  assert.deepEqual(replies, []);
  assert(manager.respondPermission(child, requestId, 'selected', 'allow'));
  assert(!manager.respondPermission(child, requestId, 'selected', 'deny'));
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'allow' } }]);
  assert(later.frames.some(frame => frame.type === 'permission_resolved' && frame.sessionId === child));
  await invoke({ ...start, conversationId: sibling, hookEventName: 'Stop' });
  assert.deepEqual(second, [cancelled]);
  assert.deepEqual(ask(events, sibling), [cancelled]);
  assert.deepEqual(manager.getAllPendingInteractions().permissions, []);
});

test('child approval honors explicit CLI denies even when turbo is enabled', async t => {
  const { manager, events } = await managedFixture(t, { toolPermission: 'always-proceed', permissions: { deny: ['command(*)'] } });
  assert.deepEqual(ask(events), [{ outcome: { outcome: 'selected', optionId: 'deny' } }]);
  assert.deepEqual(manager.getAllPendingInteractions().permissions, []);
});

test('child approval closes on cancellation, workspace changes, revocation and ACP loss', async t => {
  const { manager, events, access, invoke, state, cwd } = await managedFixture(t);
  const request = () => manager.getAllPendingInteractions().permissions[0].requestId;
  const responses = ask(events);
  assert(manager.respondPermission(child, request(), 'cancelled'));
  assert.deepEqual(responses, [cancelled]);
  const waiting = ask(events);
  await manager.cancelTurn(root);
  assert.deepEqual(waiting, [cancelled]);
  const disconnected = ask(events);
  const stale = request();
  events.emit('status', { connected: false, version: 'fixture' });
  assert.deepEqual(manager.getAllPendingInteractions().permissions, []);
  events.emit('processStarted');
  events.emit('status', { connected: true, version: 'fixture' });
  assert(!manager.respondPermission(child, stale, 'selected', 'allow'));
  assert.deepEqual(disconnected, []);
  assert.deepEqual(ask(events), [cancelled]);
  await invoke({ ...start, hookEventName: 'PreInvocation' });
  const changed = ask(events);
  state.listedCwd = path.join(cwd, 'other');
  await manager.listSessions();
  assert.deepEqual(changed, [cancelled]);
  assert.deepEqual(ask(events), [cancelled]);
  state.listedCwd = cwd;
  await manager.listSessions();
  const revoked = ask(events);
  const id = request();
  access.trusted = false;
  assert.throws(() => manager.respondPermission(child, id, 'selected', 'allow'), /untrusted/);
  assert.deepEqual(revoked, [cancelled]);
});

for (const scenario of ['plain', 'observed', 'child-allow', 'child-deny']) {
  test(`AGY 1.5.30: approval routing ${scenario}`, { skip: !bin }, async t => {
    const f = await fixture(t, (id, event) => manager.publishSubagents(id, event));
    const { cwd, marked, dir, env, observer } = f;
    const opened = scenario.startsWith('child-');
    const gateway = await mockGateway(true, opened);
    const owner = scenario === 'plain' ? acp(cwd, env, gateway.url) : acp(cwd, marked, gateway.url, ['--add-dir', dir]);
    const { manager } = managed(observer, cwd, owner.events, owner.request, undefined, opened ? [fixtureBrain(f.home)] : []);
    const executions: { id: string; status: string }[] = [];
    owner.events.on('notification', ({ params: { sessionId, update } }) => {
      if (update.kind === 'execute') executions.push({ id: sessionId, status: update.status });
    });
    let turn: Promise<unknown> | undefined;
    try {
      await owner.init();
      const { sessionId } = await manager.createSession(cwd);
      const one = socket(manager);
      const two = socket(manager);
      await Promise.all([manager.subscribe(one.ws, sessionId), manager.subscribe(two.ws, sessionId)]);
      turn = manager.sendPrompt(sessionId, rootPrompt);
      await waitUntil(() => gateway.state.childBlocked && gateway.state.parentBlocked);
      const target = opened ? manager.listSubagents(sessionId)[0].conversationId : sessionId;
      if (opened) await manager.subscribe(one.ws, target);
      gateway.childGate.release();
      await waitUntil(() => manager.getAllPendingInteractions().permissions.length > 0);
      const [pending] = manager.getAllPendingInteractions().permissions;
      assert.equal(pending.sessionId, target);
      assert.equal(pending.rootSessionId, opened ? sessionId : undefined);
      assert(pending.options.some(o => o.optionId === 'allow' && o.kind === 'allow_once'));
      assert(pending.options.some(o => o.optionId === 'deny' && o.kind === 'reject_once'));
      assert(JSON.stringify(pending.toolCall).includes('console.log(1234)'));
      if (opened) {
        await waitUntil(() => one.frames.some(frame => frame.type === 'subagent_delta' && frame.sessionId === target &&
          frame.patch.kind === 'tool_upsert' && frame.patch.tool.modelCall?.metrics.outputTokens === 44));
        const waiting = verifyCalls(await manager.subagentSnapshot(sessionId, target), [44]);
        assert.equal(waiting[0].kind, 'tool');
        assert(!two.frames.some(frame => frame.type === 'subagent_delta'));
        manager.unsubscribe(one.ws, target);
        assert(!manager.respondPermission(sessionId, pending.requestId, 'selected', 'allow'));
      }
      for (const peer of [one, two]) {
        assert(peer.frames.some(f => f.type === 'permission_requested' && f.permission.sessionId === target));
      }
      const allow = scenario === 'child-allow';
      assert(manager.respondPermission(target, pending.requestId, 'selected', allow ? 'allow' : 'deny'));
      assert(!manager.respondPermission(target, pending.requestId, 'selected', 'allow'));
      await waitUntil(() => executions.some(entry => entry.id === target && entry.status === (allow ? 'completed' : 'failed')));
      for (const peer of [one, two]) {
        assert.equal(peer.frames.filter(f => f.type === 'permission_resolved' && f.sessionId === target).length, 1);
      }
      assert.equal(manager.getAllPendingInteractions().permissions.length, 0);
      if (allow) await waitUntil(() => observer.list(sessionId)[0]?.status === 'stopped' && gateway.state.childInputs.length >= 2);
      gateway.parentGate.release();
      await turn;
      if (opened) {
        const expected = gateway.state.childInputs.map((markers, index) => index === 0 ? 44 : markers.includes(progress) ? 26 : 15);
        const reloaded = await reloadCalls(f, gateway.url, sessionId, target);
        const calls = verifyCalls(await manager.subagentSnapshot(sessionId, target), expected);
        assert.deepEqual(reloaded, calls);
      }
    } finally {
      gateway.childGate.release();
      gateway.parentGate.release();
      await owner.close();
      await turn?.catch(() => {});
      gateway.close();
    }
  });
}
