import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import type { AcpClient, AcpConnectionIdentity } from '../server/acp-client.js';
import type { AgyBackgroundTasksRequest } from '../server/agy-background-tasks.js';
import { normalizeWorkspacePath } from '../server/config.js';
import { SessionManager } from '../server/session-manager.js';
import type { WorkspaceService } from '../server/workspace-service.js';
import type { BackgroundCommandTask } from '../shared/background-task.js';
import type { ServerWsMessage } from '../shared/protocol.js';

const sid = 'e38bcb02-567a-4213-922d-49bc9fee0187';
const other = '2dff2ac8-417e-40b0-b66e-785f1447b23d';
const call = 'd7a03f05-c6e2-4ea3-abde-b8350c0557aa';
const source: AcpConnectionIdentity = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const command = { sessionUpdate: 'tool_call', name: 'run_command', toolCallId: call, status: 'in_progress', rawInput: { IsDaemon: true, CommandLine: 'node watch.mjs' } };
const terminal = { sessionUpdate: 'tool_call_update', toolCallId: call, status: 'completed' };
const running: BackgroundCommandTask = {
  sessionId: sid, toolCallId: call, taskId: `${sid}/task-2`, command: 'node watch.mjs', isDaemon: true,
  startedAt: Date.now(), status: 'running', nativeStatus: 2,
};
const unknown: BackgroundCommandTask = { ...running, status: 'unknown' };
const finished: BackgroundCommandTask = { ...running, status: 'finished', nativeStatus: 3, finishedAt: running.startedAt + 500, exitCode: 1 };

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3500;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for task update');
    await delay(15);
  }
}

async function fixture(t: TestContext, identity = source) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'agy-background-'));
  const state = {
    trusted: true, source: identity as AcpConnectionIdentity | undefined, id: sid, replay: false,
    read: async (_request: AgyBackgroundTasksRequest): Promise<BackgroundCommandTask[] | undefined> => [],
  };
  const connections: AgyBackgroundTasksRequest[] = [];
  const closed: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    getConnectionIdentity: () => state.source,
    request: async (method: string, params: { sessionId: string }) => {
      if (method === 'session/close') closed.push(params.sessionId);
      if (method === 'session/load' && state.replay) update(command);
      if (method === 'session/list') return { sessions: [{ sessionId: sid, cwd }] };
      return { sessionId: state.id };
    },
    notify: async () => {},
  });
  const workspace = { path: cwd, normalizedPath: normalizeWorkspacePath(cwd), name: 'fixture', exists: true };
  const workspaces = {
    listTrusted: () => state.trusted ? [workspace] : [],
    assertTrusted(value: string) {
      if (!state.trusted || value !== cwd) throw new Error('untrusted');
      return workspace;
    },
  };
  const manager = new SessionManager(client as unknown as AcpClient, workspaces as unknown as WorkspaceService, {
    initialMetaWaitMs: 0, textIdleFinalizeMs: 0, maxIdleSessions: 1, bootId: 'background-fixture',
    brainRoots: [path.join(cwd, 'brain')], readBackgroundTasks: async request => {
      connections.push(request);
      return state.read(request);
    },
  });
  const frames: ServerWsMessage[] = [];
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send: (text: string) => frames.push(JSON.parse(text)) }) as unknown as WebSocket;
  manager.registerSocket(ws);
  function update(payload: object, sessionId = sid) {
    client.emit('notification', { method: 'session/update', params: { sessionId, update: payload } });
  }
  function deltas() {
    return frames.flatMap(frame => frame.type === 'session_delta' && frame.patch.kind === 'background_tasks_update' ? [frame.patch.backgroundTasks] : []);
  }
  function connect(next?: AcpConnectionIdentity) {
    state.source = next;
    client.emit('status', { connected: !!next, version: next?.version ?? '' });
  }
  t.after(async () => {
    connect();
    await manager.closeSession(sid);
    await manager.closeSession(other);
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, state, client, manager, connections, closed, frames, ws, update, deltas, connect,
    create: () => manager.createSession(cwd), snapshot: () => manager.getCachedSnapshot(sid),
    read: () => manager.loadOrGetSession(sid, cwd),
  };
}

test('native tasks: HTTP, subscription snapshot and skipSnapshot distinguish empty, unavailable and unsupported', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.create()).backgroundTasks, []);
  await f.manager.subscribe(f.ws, sid, true);
  assert.deepEqual(f.deltas(), [[]]);
  f.state.read = async () => { throw new Error('unreadable'); };
  assert.equal((await f.read()).backgroundTasks, null);
  assert.deepEqual(f.deltas(), [[], null]);
  f.state.read = async () => undefined;
  await f.read();
  assert.equal(f.deltas().length, 2);
  f.state.read = async () => [finished];
  await f.manager.subscribe(f.ws, sid, false);
  const last = f.frames.at(-1);
  assert(last?.type === 'session_snapshot');
  assert.deepEqual(last.snapshot.backgroundTasks, [finished]);
  f.connect({ ...source, processPerSession: true });
  const count = f.connections.length;
  assert.equal((await f.read()).backgroundTasks, null);
  assert.equal(f.connections.length, count);
});

test('native tasks: a replayed tool never establishes live evidence or blocks eviction', async t => {
  const f = await fixture(t);
  f.state.replay = true;
  f.state.read = async () => [unknown];
  const replay = await f.read();
  assert.deepEqual(replay.backgroundTasks, [unknown]);
  assert.equal(f.connections.at(-1)?.currentConnection?.()?.activeToolCallIds.size, 0);
  f.update({ sessionUpdate: 'tool_call_update', toolCallId: call, status: 'in_progress' });
  assert.equal(f.manager.hasAnyActiveWork(), false);
  f.state.id = other;
  await f.create();
  assert.equal(f.snapshot(), null);
  assert.deepEqual(f.closed, [sid]);
});

test('native tasks: only live command IDs protect the session before DB publication and sync commands stay absent', async t => {
  const f = await fixture(t);
  await f.create();
  f.update({ ...command, name: 'read_file', toolCallId: 'read' });
  f.update(command, other);
  assert.equal(f.manager.hasAnyActiveWork(), false);
  f.update(command);
  assert(f.manager.hasAnyActiveWork());
  const snap = await f.manager.loadOrGetSession(sid, f.cwd, true);
  assert.deepEqual(snap.backgroundTasks, []);
  const request = f.connections.at(-1)!;
  assert.equal(request.source, source);
  assert.equal(request.conversationsDir, path.join(f.cwd, 'conversations'));
  const live = request.currentConnection?.();
  assert(live && live.connectedAt > 0 && live.sessionId === sid && live.source === source);
  assert.deepEqual([...live.activeToolCallIds], [call]);
  f.state.id = other;
  await f.create();
  assert(f.snapshot());
  assert.equal(f.connections.at(-1)?.currentConnection?.()?.activeToolCallIds.size, 0);
  f.update(terminal);
  assert(!f.manager.hasAnyActiveWork());
  assert.deepEqual(f.snapshot()?.backgroundTasks, []);
  assert.equal(live.activeToolCallIds.size, 0);
});

test('native tasks: poll while idle, delay and bound terminal reads, publish only real changes', async t => {
  const f = await fixture(t);
  await f.create();
  await f.manager.subscribe(f.ws, sid, true);
  f.state.read = async () => [running];
  f.update(command);
  await until(() => f.deltas().at(-1)?.[0]?.status === 'running');
  assert.equal(f.snapshot()?.isRunning, false);
  assert(f.manager.hasAnyActiveWork());
  let tails = 0;
  const ended = Date.now();
  f.state.read = async () => ++tails === 1 ? [unknown] : [finished];
  f.update(terminal);
  assert(!f.manager.hasAnyActiveWork());
  assert.deepEqual(f.deltas().at(-1), [unknown]);
  assert.equal(tails, 0);
  await until(() => f.deltas().at(-1)?.[0]?.status === 'finished');
  assert(Date.now() - ended >= 450);
  assert.deepEqual(f.deltas(), [[], [running], [unknown], [finished]]);
  await delay(600);
  assert.equal(tails, 2);
});

test('native tasks: a terminal command without task_details has finite tail reads', async t => {
  const f = await fixture(t);
  await f.create();
  const before = f.connections.length;
  f.update(command);
  f.update(terminal);
  await delay(1650);
  assert(f.connections.length > before && f.connections.length <= before + 3);
  const count = f.connections.length;
  await delay(550);
  assert.equal(f.connections.length, count);
  assert(!f.manager.hasAnyActiveWork());
  assert.deepEqual(f.snapshot()?.backgroundTasks, []);
});

test('native tasks: disconnect, restart and cancellation discard live evidence and preserve historical truth', async t => {
  const f = await fixture(t);
  await f.create();
  await f.manager.subscribe(f.ws, sid, true);
  const past = { ...finished, taskId: `${sid}/task-1`, toolCallId: other };
  f.state.read = async () => [running, past];
  f.update(command);
  await f.read();
  assert.deepEqual(f.deltas().at(-1), [running, past]);
  f.connect();
  assert.deepEqual(f.deltas().at(-1), [unknown, past]);
  assert(!f.manager.hasAnyActiveWork());
  f.connect({ ...source });
  assert.deepEqual((await f.read()).backgroundTasks, [unknown, past]);
  f.update(command);
  await f.read();
  f.client.emit('processStarted');
  assert(!f.manager.hasAnyActiveWork());
  assert.deepEqual(f.snapshot()?.backgroundTasks, [unknown, past]);
  f.connect({ ...source });
  f.update(command);
  await f.read();
  await f.manager.cancelTurn(sid);
  assert(!f.manager.hasAnyActiveWork());
  assert.deepEqual(f.snapshot()?.backgroundTasks, [unknown, past]);
});

for (const transition of ['revoke', 'close', 'replace', 'disconnect', 'terminal'] as const) {
  test(`native tasks: concurrent reads coalesce and late data cannot revive a task after ${transition}`, async t => {
    const f = await fixture(t);
    await f.create();
    await f.manager.subscribe(f.ws, sid, true);
    f.update(command);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    f.state.read = async () => { await pending; return [running]; };
    const before = f.connections.length;
    const both = Promise.allSettled([f.read(), f.read()]);
    await until(() => f.connections.length > before);
    assert.equal(f.connections.length, before + 1);
    const stale = f.connections.at(-1)!;
    if (transition === 'revoke') f.state.trusted = false;
    if (transition === 'disconnect') f.connect();
    if (transition === 'terminal') f.update(terminal);
    if (transition === 'replace') f.state.source = { ...source };
    if (transition === 'close') {
      await f.manager.closeSession(sid);
      f.state.read = async () => [];
      await f.create();
    }
    finish();
    const results = await both;
    if (transition === 'revoke' || transition === 'close') assert(results.every(item => item.status === 'rejected'));
    assert.equal(stale.currentConnection?.()?.activeToolCallIds.size ?? 0, 0);
    assert(!f.manager.hasAnyActiveWork());
    assert(!f.deltas().some(rows => rows?.some(row => row.status === 'running')));
    assert.notEqual(f.snapshot()?.backgroundTasks?.[0]?.status, 'running');
  });
}
