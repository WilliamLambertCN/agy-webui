import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  readAgyBackgroundTasks, type AgyBackgroundTasksRequest, type AgyLiveCommands,
} from '../server/agy-background-tasks.js';

const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const sessionId = '00000000-0000-4000-8000-000000000001';
const otherSession = '00000000-0000-4000-8000-000000000002';
const toolCallId = 'aaaa0000-0000-4000-8000-000000000003';
const secondCall = 'bbbb0000-0000-4000-8000-000000000004';
const thirdCall = 'cccc0000-0000-4000-8000-000000000005';
const taskId = `${sessionId}/task-2`;
const command = 'node -e "console.log(42)"';
const summary = '检查后台命令';
const request = { source, sessionId, conversationsDir: 'fixture' };
const live = { source, sessionId, connectedAt: 1_700_000_000_000, activeToolCallIds: new Set([toolCallId]) };
const startedAt = 1_700_000_001_082;
const finishedAt = 1_700_000_009_423;
const expected = { sessionId, taskId, toolCallId, command, summary, isDaemon: false, startedAt };

type Field = [number, number | string | Buffer];

function varint(value: number): Buffer {
  const out = [];
  while (value >= 128) {
    out.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...out, value]);
}

function msg(...fields: Field[]) {
  return Buffer.concat(fields.flatMap(([tag, value]) => {
    if (typeof value === 'number') return [varint(tag * 8), varint(value)];
    const bytes = Buffer.from(value);
    return [varint(tag * 8 + 2), varint(bytes.length), bytes];
  }));
}

const start = msg([1, 1_700_000_001], [2, 82_343_300]);
const end = msg([1, 1_700_000_009], [2, 423_322_300]);
const details = msg([1, taskId], [2, 'file:///fixture/task-2.log'], [4, command], [7, summary], [8, start]);
const commandCall = msg([1, toolCallId], [2, 'run_command']);

function result(...fields: Field[]) {
  const terminal = msg([1, command], [2, '/fixture'], [4, 'Command exited with code 0.'], ...fields);
  return msg([2, msg([3, msg([10, msg([3, terminal])])])]);
}

interface Fields {
  idx?: number;
  type?: number;
  status?: number;
  daemon?: boolean;
  id?: string;
  name?: string;
  task?: Buffer | null;
  metadata?: Buffer;
  output?: Buffer;
  payload?: Buffer;
}

function row({ idx = 2, type = 132, status = 2, daemon = false, id = toolCallId, name = 'run_command',
  task, metadata, output = result(), payload }: Fields = {}) {
  const input = JSON.stringify({ CommandLine: command, WaitMsBeforeAsync: 650, IsDaemon: daemon, toolSummary: summary });
  const call = msg([1, id], [2, name], [3, input]);
  const scope = msg([20, msg([4, sessionId])]);
  const meta = metadata ?? Buffer.concat([msg([4, call]), scope, status === 3 ? msg([8, end]) : Buffer.alloc(0)]);
  const taskDetails = task === undefined ? msg([1, `${sessionId}/task-${idx}`], [2, `file:///fixture/task-${idx}.log`],
    [4, command], ...(daemon ? [[6, 1] as Field] : []), [7, summary], [8, start]) : task;
  const body = payload ?? msg([1, type], [4, status], [5, meta], [140, output], ...(taskDetails ? [[148, taskDetails] as Field] : []));
  return { idx, step_type: type, status, step_format: 0, metadata: meta, task_details: taskDetails, step_payload: body };
}

type Row = ReturnType<typeof row>;

async function database(filename: string) {
  if (isBuiltin('node:sqlite')) {
    const { DatabaseSync } = await import('node:sqlite');
    return new DatabaseSync(filename);
  }
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(filename);
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => db.prepare<(string | number | Buffer | null)[], Record<string, unknown>>(sql),
    close: () => db.close(),
  };
}

function populate(db: Awaited<ReturnType<typeof database>>, rows: Row[]) {
  db.exec(`CREATE TABLE trajectory_meta (cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER,
      metadata BLOB, task_details BLOB, step_payload BLOB)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(sessionId);
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) insert.run(r.idx, r.step_type, r.status, r.step_format, r.metadata, r.task_details, r.step_payload);
}

async function read(rows: Row[], currentConnection?: () => AgyLiveCommands | undefined, mutation?: string) {
  const db = await database(':memory:');
  populate(db, rows);
  if (mutation) db.exec(mutation);
  let closed = false;
  let queryOnly = false;
  const tasks = await readAgyBackgroundTasks({ ...request, currentConnection }, () => ({
    exec: sql => db.exec(sql), prepare: sql => db.prepare(sql),
    close() {
      queryOnly = db.prepare('PRAGMA query_only').get()?.query_only === 1;
      db.close();
      closed = true;
    },
  }));
  assert.ok(closed && queryOnly);
  return tasks;
}

test('only real background run_command tasks appear, including daemons; local log URIs and command output stay private', async () => {
  const rows = [row({ idx: 0, type: 14, task: null, metadata: msg([1, start]) }), row({ daemon: true }),
    row({ idx: 4, id: secondCall, task: null, status: 3, output: result([3, 0]) }),
    row({ idx: 6, id: thirdCall, name: 'invoke_subagent' })];
  assert.deepEqual(await read(rows, () => live), [{ ...expected, isDaemon: true, nativeStatus: 2, status: 'running' }]);
  assert.deepEqual(await read([row({ task: null, daemon: true })], () => live), []);
  assert.deepEqual(await read([row({ task: Buffer.alloc(0) })], () => live), []);
  assert.deepEqual(await read([row({ type: 15 })]), []);
  assert.deepEqual(await read([row({ name: 'manage_task' })]), []);
});

test('a running row requires an exact current connection, session, recent start and live ACP call', async () => {
  const running = { ...expected, nativeStatus: 2 };
  assert.deepEqual(await read([row()], () => live), [{ ...running, status: 'running' }]);
  assert.deepEqual(await read([row()]), [{ ...running, status: 'unknown' }]);
  for (const change of [undefined, { source: { ...source } }, { connectedAt: startedAt + 1 }, { connectedAt: 0 },
    { connectedAt: Number.NaN }, { sessionId: otherSession }, { activeToolCallIds: new Set([secondCall]) }]) {
    const result = await read([row()], () => change && { ...live, ...change });
    assert.deepEqual(result, [{ ...running, status: 'unknown' }]);
  }
});

test('checks liveness after the snapshot closes, including a same-version ACP restart during the read', async () => {
  const db = await database(':memory:');
  populate(db, [row()]);
  let current = live;
  const tasks = await readAgyBackgroundTasks({ ...request, currentConnection: () => current }, () => ({
    exec: sql => db.exec(sql), prepare: sql => db.prepare(sql),
    close() { db.close(); current = { ...live, source: { ...source } }; },
  }));
  assert.equal(tasks?.[0].status, 'unknown');
});

test('explicit zero and nonzero exit codes survive; absent fields and output text never imply success', async () => {
  const finished = { ...expected, nativeStatus: 3, status: 'finished', finishedAt };
  for (const exitCode of [0, 1, 127]) {
    const tasks = await read([row({ status: 3, output: result([3, exitCode]) })], () => live);
    assert.deepEqual(tasks, [{ ...finished, exitCode }]);
  }
  for (const output of [msg(), result(), msg([2, msg([1, 'Command exited with code 0.'])])]) {
    const tasks = await read([row({ status: 3, output })]);
    assert.deepEqual(tasks, [finished]);
    assert.equal(Object.hasOwn(tasks![0], 'exitCode'), false);
  }
});

test('blocks unknown ACP identities, modes, versions, and malformed session IDs before opening SQLite', async () => {
  const invalid: Partial<AgyBackgroundTasksRequest>[] = [
    { source: undefined }, { source: { ...source, name: 'another ACP' } }, { source: { ...source, version: '1.5.31' } },
    { source: { ...source, protocolVersion: 2 } }, { source: { ...source, processPerSession: true } },
    { sessionId: `../${sessionId}` }, { sessionId: 'invalid' }, { sessionId: [sessionId] as unknown as string },
  ];
  let opened = 0;
  for (const change of invalid) {
    const result = await readAgyBackgroundTasks({ ...request, ...change }, () => { opened++; throw new Error('unexpected open'); });
    assert.equal(result, undefined);
  }
  assert.equal(opened, 0);
  for (const sql of ['DELETE FROM trajectory_meta', 'INSERT INTO trajectory_meta SELECT * FROM trajectory_meta',
    `UPDATE trajectory_meta SET cascade_id='${otherSession}'`, 'DROP TABLE steps']) {
    assert.equal(await read([row()], () => live, sql), undefined);
  }
});

test('rejects duplicate task or tool claims across scan slices, including synchronous and unrelated tools', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now += 100);
  const unique = row({ idx: 9, id: thirdCall, status: 3, output: result([3, 0]) });
  for (const duplicate of [row({ idx: 5, id: secondCall, task: details }), row({ idx: 5 }),
    row({ idx: 5, id: secondCall, task: details, name: 'invoke_subagent' }),
    row({ idx: 5, id: toolCallId.toUpperCase(), task: null }), row({ idx: 5, name: 'manage_task' }),
    row({ idx: 5, type: 90, id: toolCallId.toUpperCase(), task: null, name: 'read_file' })]) {
    const tasks = await read([row(), duplicate, unique], () => live);
    assert.deepEqual(tasks?.map(t => t.toolCallId), [thirdCall]);
  }
  const two = await read([row(), unique], () => live);
  assert.deepEqual(two?.map(t => [t.taskId, t.status]), [[`${sessionId}/task-9`, 'finished'], [taskId, 'running']]);
});

test('malformed metadata in an older non-tool step invalidates both empty and populated snapshots', async () => {
  const malformed = row({ idx: 0, type: 14, task: null, metadata: Buffer.from([0x08, 0x80]) });
  assert.equal(await read([malformed]), undefined);
  assert.equal(await read([malformed, row()], () => live), undefined);
});

test('rejects corrupted, ambiguous, or cross-session protobuf fields and contradictory copies', async () => {
  const extra = (blob: Buffer, ...fields: Field[]) => Buffer.concat([blob, msg(...fields)]);
  const normal = row();
  const badRows = [
    { ...normal, step_format: 1 }, row({ status: 9 }), row({ id: 'not-a-uuid' }), row({ id: `${toolCallId} ` }),
    row({ metadata: msg() }), row({ metadata: msg([4, commandCall], [4, commandCall]) }),
    row({ metadata: msg([4, extra(commandCall, [1, toolCallId])]) }),
    row({ metadata: msg([4, extra(commandCall, [2, 'read_file'])]) }),
    row({ metadata: msg([4, commandCall], [20, msg([4, otherSession])]) }),
    row({ metadata: msg([4, extra(commandCall, [3, '{"CommandLine":"another"}'])]) }),
    row({ task: Buffer.from([0x0a, 0xff, 0x01]) }), row({ task: extra(details, [1, taskId]) }),
    row({ task: extra(details, [6, 2]) }), row({ task: extra(details, [6, 1]) }),
    row({ task: msg([1, taskId], [4, Buffer.from([0xff])], [8, start]) }),
    row({ task: msg([1, taskId], [4, command]) }), row({ task: msg([4, command], [8, start]) }),
    row({ task: msg([1, taskId], [8, start]) }), row({ task: msg([1, taskId], [4, command], [8, msg([1, 1], [2, 1_000_000_000])]) }),
    row({ payload: Buffer.from([0x08, 0x80]) }), row({ payload: msg([1, 132], [4, 2]) }),
    { ...normal, metadata: extra(normal.metadata, [1, start]) }, { ...normal, task_details: extra(details, [6, 0]) },
    { ...normal, step_payload: extra(normal.step_payload, [148, details]) },
    row({ output: result([3, 0]) }), row({ metadata: msg([4, commandCall], [8, end]) }),
    row({ status: 3, metadata: msg([4, commandCall], [8, msg([1, 1])]) }),
    row({ status: 3, output: result([3, '0']) }), row({ status: 3, output: result([3, 0], [3, 1]) }),
  ];
  for (const id of [`${otherSession}/task-2`, `${taskId}/extra`, `${sessionId}/task-02`, `${sessionId}/task-`, 'task-2']) {
    badRows.push(row({ task: msg([1, id], [4, command], [8, start]) }));
  }
  for (const [i, bad] of badRows.entries()) assert.equal(await read([bad], () => live), undefined, `case ${i}`);
});

test('yields while scanning ordinary steps, keeps one WAL snapshot and observes a mid-scan disconnect', async t => {
  const conversationsDir = mkdtempSync(path.join(tmpdir(), 'agy-background-task-'));
  const file = path.join(conversationsDir, `${sessionId}.db`);
  try {
    const writer = await database(file);
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0');
      populate(writer, [row(), row({ idx: 3, type: 14, task: null, metadata: msg([1, start]) })]);
      const reader = await database(file);
      let current: AgyLiveCommands | undefined = live;
      let now = 0;
      t.mock.method(performance, 'now', () => now += 100);
      const events: string[] = [];
      const write = nextTurn().then(() => {
        writer.exec('DELETE FROM steps WHERE idx=2');
        current = undefined;
        events.push('disconnect');
      });
      const snapshot = await readAgyBackgroundTasks({ ...request, currentConnection: () => current }, () => ({
        exec: sql => reader.exec(sql),
        prepare(sql) {
          if (sql.includes('FROM steps')) events.push('scan');
          return reader.prepare(sql);
        },
        close() { reader.close(); events.push('close'); },
      }));
      await write;
      assert.deepEqual(events, ['scan', 'disconnect', 'close']);
      assert.deepEqual(snapshot, [{ ...expected, nativeStatus: 2, status: 'unknown' }]);
      assert.deepEqual(await readAgyBackgroundTasks({ ...request, conversationsDir }), []);
    } finally { writer.close(); }
  } finally { rmSync(conversationsDir, { recursive: true, force: true }); }
});

test('default read-only driver sees committed background transitions in WAL and never creates a missing database', async () => {
  const conversationsDir = mkdtempSync(path.join(tmpdir(), 'agy-background-task-'));
  const file = path.join(conversationsDir, `${sessionId}.db`);
  const snapshot = () => readAgyBackgroundTasks({ ...request, conversationsDir, currentConnection: () => live });
  try {
    assert.equal(await snapshot(), undefined);
    assert.equal(existsSync(file), false);
    const db = await database(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0');
      populate(db, [row({ task: null })]);
      assert.deepEqual(await snapshot(), []);
      const update = db.prepare('UPDATE steps SET status=?, task_details=?, metadata=?, step_payload=? WHERE idx=2');
      for (const next of [row(), row({ status: 3, output: result([3, 1]) })]) {
        db.exec('BEGIN IMMEDIATE');
        update.run(next.status, next.task_details, next.metadata, next.step_payload);
        const before = await snapshot();
        assert.equal(before?.[0]?.status, next.status === 2 ? undefined : 'running');
        db.exec('COMMIT');
        const after = await snapshot();
        assert.equal(after?.[0].status, next.status === 2 ? 'running' : 'finished');
        assert.equal(after?.[0].exitCode, next.status === 2 ? undefined : 1);
      }
    } finally { db.close(); }
  } finally { rmSync(conversationsDir, { recursive: true, force: true }); }
});
