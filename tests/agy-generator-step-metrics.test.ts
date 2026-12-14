import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  readAgyGeneratorMetrics, readAgyGeneratorStepMetrics, type AgyGeneratorStepMetricsRequest,
} from '../server/agy-generator-step-metrics.js';
import { PlannerStepTargets } from '../server/planner-step-usage.js';

const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const sessionId = '00000000-0000-4000-8000-000000000001';
const request = { source, sessionId, conversationsDir: 'fixture', stepIndices: [1] };

type Field = [number, number | bigint | Buffer];

function varint(value: number | bigint): Buffer {
  let n = BigInt.asUintN(64, BigInt(value));
  const out = [];
  while (n >= 128n) {
    out.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return Buffer.from([...out, Number(n)]);
}

function message(...fields: Field[]): Buffer {
  return Buffer.concat(fields.flatMap(([tag, value]) => Buffer.isBuffer(value)
    ? [varint(tag * 8 + 2), varint(value.length), value]
    : [varint(tag * 8), varint(value)]));
}

const sampleChat = message([4, message([3, 12])], [12, message([2, 250_000_000])]);
const link = (step: number, chat = sampleChat, ...extra: Field[]) => message([2, step], [1, chat], ...extra);

async function openDatabase(file: string) {
  if (isBuiltin('node:sqlite')) {
    const { DatabaseSync } = await import('node:sqlite');
    return new DatabaseSync(file);
  }
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(file);
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => db.prepare<(string | number | Buffer | null)[], Record<string, unknown>>(sql),
    close: () => db.close(),
  };
}

async function fixture(t: TestContext) {
  const conversationsDir = mkdtempSync(path.join(tmpdir(), 'agy-gen-steps-'));
  const db = await openDatabase(path.join(conversationsDir, sessionId + '.db'));
  t.after(() => {
    db.close();
    rmSync(conversationsDir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT);
    CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER, data BLOB)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(sessionId, 'different-trajectory');
  const addStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)');
  const addRecord = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
  return {
    db,
    step: (idx: number, type = 15, status = 3, format = 0) => addStep.run(idx, type, status, format, null, null),
    planner: (idx: number, ...ids: string[]) => addStep.run(idx, 15, 3, 0, plannerPayload(...ids), null),
    tool: (idx: number, id: string, status = 3) => addStep.run(idx, 132, status, 0, null, message([4, toolCall(id)])),
    record: (idx: number, data: Buffer | null) => addRecord.run(idx, data),
    read: (stepIndices: Iterable<number> = [1]) => readAgyGeneratorStepMetrics({ ...request, conversationsDir, stepIndices }),
    batch: (toolCallIds: Iterable<string>, stepIndices?: Iterable<number>) =>
      readAgyGeneratorMetrics({ source, sessionId, conversationsDir, toolCallIds, stepIndices }),
  };
}

function toolCall(id: string) {
  return message([1, Buffer.from(id)]);
}

function plannerPayload(...ids: string[]) {
  const calls = ids.map((id): Field => [7, toolCall(id)]);
  return message([1, 15], [4, 3], [20, message(...calls)]);
}

test('requires the verified ACP identity, shared process, session UUID and a nonempty set of valid indices before opening', async () => {
  const invalid: Partial<AgyGeneratorStepMetricsRequest>[] = [
    { source: undefined }, { source: { ...source, name: 'other' } }, { source: { ...source, version: '1.5.31' } },
    { source: { ...source, protocolVersion: 2 } }, { source: { ...source, processPerSession: true } },
    { source: { ...source, processPerSession: undefined } as unknown as typeof source },
    { sessionId: `../${sessionId}` }, { stepIndices: [] }, { stepIndices: [1, -1] },
    { stepIndices: [1.5] }, { stepIndices: [NaN] }, { stepIndices: [0x1_0000_0000] },
  ];
  let opens = 0;
  for (const patch of invalid) {
    const result = await readAgyGeneratorStepMetrics({ ...request, ...patch }, () => { opens++; throw new Error(); });
    assert.equal(result.size, 0);
  }
  assert.equal(opens, 0);
});

test('joins only unique ACP step-N blocks by explicit indices, independent of record, chunk and request order', async t => {
  const { step, record, read } = await fixture(t);
  const targets = new PlannerStepTargets();
  const text = (id: string) => ({ id, kind: 'text' as const, text: 'same text' });
  const a = text('first');
  targets.record('m', a, 'step-130');
  targets.record('m', a, 'step-130');
  targets.record('m', text('other'), 'step-0');
  targets.record('m', text('split-1'), 'step-2');
  targets.record('m', text('split-2'), 'step-2');
  targets.record('m', text('invalid'), 'step-03');
  const mixed = text('mixed');
  targets.record('m', mixed, 'step-4');
  targets.record('m', mixed, 'step-5');
  for (const i of [0, 2, 3, 4, 5, 130]) step(i);
  const privateId = Buffer.from('fixture-id');
  const usage = message([2, 10], [3, 30], [4, 7], [5, 40], [6, 2], [7, privateId], [9, 25], [10, 5], [11, privateId], [12, privateId]);
  const chat = message([1, privateId], [4, usage], [11, message([1, 1], [2, 500_000])], [12, message([1, 2], [2, 500_000_000])]);
  record(90, link(0, sampleChat, [4, privateId]));
  record(1, message([1, chat], [2, varint(130)], [4, privateId]));
  for (const i of [2, 3, 4, 5]) record(i, link(i));
  record(130, message([1, sampleChat]));
  const matches = await read(targets.uniqueTargets().keys());
  assert.equal(matches.size, 2);
  assert.deepEqual(matches.get(130), {
    generationIndex: 1, stepIndices: [130], shared: false, totalOutputTpsMayIncludeThinking: 12,
    metrics: {
      inputTokens: 10, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 7,
      thinkingOutputTokens: 25, responseOutputTokens: 5, ttftMs: 1_000.5, streamingDurationMs: 2_500,
    },
  });
  assert.deepEqual(matches.get(0), {
    generationIndex: 90, stepIndices: [0], shared: false, totalOutputTpsMayIncludeThinking: 48,
    metrics: { outputTokens: 12, streamingDurationMs: 250 },
  });
});

test('one generation spanning multiple steps is explicitly shared, including steps outside the requested subset', async t => {
  const { step, record, read } = await fixture(t);
  step(1);
  step(400);
  step(2, 14);
  record(0, message([2, Buffer.concat([varint(400), varint(2)])], [1, sampleChat], [2, 1]));
  const matches = await read([1, 2, 400]);
  assert.equal(matches.size, 2);
  assert.strictEqual(matches.get(400), matches.get(1));
  assert.equal(matches.has(2), false);
  assert.equal(matches.get(1)?.generationIndex, 0);
  assert.deepEqual(matches.get(1)?.stepIndices, [400, 2, 1]);
  const subset = await read([400]);
  assert.equal(subset.size, 1);
  assert.equal(subset.get(400)?.shared, true);
  assert.deepEqual(subset.get(400), matches.get(400));
});

test('requires exactly one matching cascade and a unique DONE planner row in the supported format', async t => {
  const { db, step, record, read } = await fixture(t);
  step(1);
  step(2, 14);
  step(3, 15, 2);
  step(4, 15, 3, 1);
  step(5);
  step(5);
  step(7);
  for (let i = 1; i <= 6; i++) record(i, link(i));
  record(7, link(7, sampleChat, [2, 8]));
  assert.deepEqual([...(await read([1, 2, 3, 4, 5, 6, 7])).keys()], [1]);
  db.exec('INSERT INTO trajectory_meta SELECT * FROM trajectory_meta');
  assert.equal((await read()).size, 0);
  db.exec('DELETE FROM trajectory_meta');
  assert.equal((await read()).size, 0);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('other', sessionId);
  assert.equal((await read()).size, 0);
});

test('even invalid competing rows invalidate a step in either order without losing independent links', async t => {
  const { step, record, read } = await fixture(t);
  for (let i = 1; i <= 8; i++) step(i);
  record(0, link(1, sampleChat, [2, 2]));
  record(1, link(2));
  record(2, link(2));
  record(3, link(3, sampleChat, [7, message()]));
  record(4, link(3));
  record(5, link(4));
  record(6, link(4, sampleChat, [5, Buffer.from('failed')]));
  record(7, link(5, sampleChat, [2, varint(5)]));
  record(8, link(6));
  record(9, link(6, Buffer.from([0x80])));
  record(10, link(7, message([14, 1])));
  record(11, link(7));
  record(12, link(8));
  const matches = await read([1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([...matches.keys()].sort(), [1, 8]);
  assert.equal(matches.get(1)?.shared, true);
});

test('excludes injected, failed, non-chat, retried and ambiguous-attempt generations', async t => {
  const { step, record, read } = await fixture(t);
  const retry = message([2, message([3, 90])], [4, Buffer.from('trace')], [7, message([1, 5])]);
  for (let i = 1; i <= 8; i++) step(i);
  record(1, link(1, sampleChat, [7, message()]));
  record(2, link(2, sampleChat, [5, Buffer.from('error')]));
  record(3, message([2, 3], [7, message()]));
  record(4, link(4, Buffer.concat([sampleChat, message([14, 1])])));
  record(5, link(5, Buffer.concat([sampleChat, message([17, retry])])));
  record(6, link(6, message([14, 0], [17, retry], [17, retry])));
  record(7, link(7, sampleChat, [1, sampleChat]));
  record(8, link(8, Buffer.concat([sampleChat, message([14, 0])])));
  assert.deepEqual([...(await read([1, 2, 3, 4, 5, 6, 7, 8])).keys()], [8]);
});

test('matches the single successful attempt shape from AGY 1.5.30, including a shared tool generation', async t => {
  const { step, record, read } = await fixture(t);
  const chat = (usage: Buffer, seconds: number, nanos: number, streamNanos: number) => message(
    [4, usage], [11, message([1, seconds], [2, nanos])], [12, message([2, streamNanos])],
    [17, message([2, usage], [4, Buffer.from('fixture-trace')])],
  );
  step(1);
  step(3);
  step(4, 132);
  step(5);
  record(0, link(1, chat(message([2, 16689], [3, 31], [6, 24], [9, 27], [10, 4]), 3, 350176300, 457864000)));
  const tool = chat(message([2, 17310], [3, 286], [6, 24], [9, 201], [10, 85]), 4, 19489500, 473070400);
  record(1, message([2, Buffer.from([3, 4])], [1, tool]));
  const cached = message([2, 2376], [3, 35], [5, 15261], [6, 24], [9, 26], [10, 9]);
  record(2, link(5, chat(cached, 3, 112306900, 581486300)));
  const replies = await read([1, 5]);
  assert.equal(replies.size, 2);
  assert.deepEqual(replies.get(1), {
    generationIndex: 0, stepIndices: [1], shared: false, totalOutputTpsMayIncludeThinking: 31000 / 457.864,
    metrics: { inputTokens: 16689, outputTokens: 31, thinkingOutputTokens: 27, responseOutputTokens: 4,
      ttftMs: 3350.1763, streamingDurationMs: 457.864 },
  });
  assert.deepEqual(replies.get(5), {
    generationIndex: 2, stepIndices: [5], shared: false, totalOutputTpsMayIncludeThinking: 35000 / 581.4863,
    metrics: { inputTokens: 2376, outputTokens: 35, cacheReadTokens: 15261, thinkingOutputTokens: 26,
      responseOutputTokens: 9, ttftMs: 3112.3069, streamingDurationMs: 581.4863 },
  });
  const tools = await read([3, 4]);
  assert.equal(tools.size, 1);
  assert.equal(tools.get(3)?.shared, true);
  assert.deepEqual(tools.get(3)?.stepIndices, [3, 4]);
});

test('accepts one byte-matched usage-only attempt for AGY 1.5.30 tool and text generations', async t => {
  const { planner, tool, record, batch } = await fixture(t);
  const usage = message([2, 40], [3, 12]);
  const chat = message([4, usage], [11, message([1, 1])], [12, message([2, 250_000_000])], [17, message([2, usage])]);
  planner(1, 'call');
  tool(2, 'call');
  planner(3);
  record(0, link(1, Buffer.concat([chat, message([14, 0])]), [2, 2]));
  record(1, link(3, chat));
  const { byStep, byToolCallId } = await batch(['call'], [1, 3]);
  const metrics = { inputTokens: 40, outputTokens: 12, ttftMs: 1_000, streamingDurationMs: 250 };
  assert.deepEqual(byStep.get(1)?.metrics, metrics);
  assert.strictEqual(byToolCallId.get('call'), byStep.get(1));
  assert.deepEqual(byStep.get(3)?.metrics, metrics);
  assert.equal(byStep.get(3)?.totalOutputTpsMayIncludeThinking, 48);
});

test('rejects divergent, incomplete, repeated and error-bearing attempt details even with valid parent timing', async t => {
  const { step, record, read } = await fixture(t);
  const usage = message([3, 12], [7, Buffer.from('first')]);
  const mismatch = message([3, 12], [7, Buffer.from('other')]);
  const trace = Buffer.from('fixture-trace');
  const attempt = message([2, usage], [4, trace]);
  const usageOnly = message([2, usage]);
  const details = [
    message([17, attempt], [14, 1]), message([17, attempt], [17, attempt]),
    message([17, usageOnly], [14, 1]), message([17, usageOnly], [17, usageOnly]),
    message([17, usageOnly], [14, 0], [14, 0]), message([17, usageOnly], [4, usage]),
    message([17, message([2, usage], [2, usage])]), message([17, message([2, usage], [99, 1])]),
    message([17, message()]), message([17, message([2, 1])]), message([17, message([4, trace])]),
    message([17, message([2, usage], [4, message()])]), message([17, message([2, usage], [4, 1])]),
    message([17, message([2, mismatch])]), message([17, message([2, mismatch], [4, trace])]),
    ...[message([3, Buffer.from('failed')]), message([5, 1]), message([7, message()]),
      message([4, trace]), message([2, usage]), message([99, 1])].map(extra => message([17, Buffer.concat([attempt, extra])])),
  ];
  details.forEach((detail, i) => {
    step(i);
    record(i, link(i, Buffer.concat([message([4, usage], [11, message([1, 1])]), detail])));
  });
  assert.equal((await read(details.keys())).size, 0);
});

test('preserves present zeroes, sub-millisecond durations and partial fields without deriving missing counts or cache rates', async t => {
  const { step, record, read } = await fixture(t);
  const chats = [
    message([11, message([2, 1])]),
    message([4, message([3, 0], [4, 0], [5, 0])], [11, message()], [12, message([1, 1])]),
    message([4, message([3, 7])], [12, message([2, 0])]),
    message([4, message([9, 2], [10, 5])], [12, message([1, 2])]),
    message([4, message([5, Number.MAX_SAFE_INTEGER])]),
    message([4, message([3, 14])]),
    message([4, message()]),
    message([11, message([1, 315_576_000_000])]),
  ];
  chats.forEach((chat, i) => { step(i); record(i, link(i, chat)); });
  const matches = await read(chats.keys());
  assert.deepEqual(matches.get(0)?.metrics, { ttftMs: 0.000001 });
  assert.deepEqual(matches.get(1)?.metrics, { outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, ttftMs: 0, streamingDurationMs: 1_000 });
  assert.equal(matches.get(1)?.totalOutputTpsMayIncludeThinking, 0);
  assert.deepEqual(matches.get(2)?.metrics, { outputTokens: 7, streamingDurationMs: 0 });
  assert.deepEqual(matches.get(3)?.metrics, { thinkingOutputTokens: 2, responseOutputTokens: 5, streamingDurationMs: 2_000 });
  assert.deepEqual(matches.get(4)?.metrics, { cacheReadTokens: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(matches.get(5)?.metrics, { outputTokens: 14 });
  assert.equal(matches.has(6), false);
  assert.deepEqual(matches.get(7)?.metrics, { ttftMs: 315_576_000_000_000 });
  for (const i of [0, 2, 3, 4, 5, 7]) assert.equal(matches.get(i)?.totalOutputTpsMayIncludeThinking, undefined);
});

test('rejects negative, out-of-range, duplicate and malformed durations and unsafe usage without poisoning other steps', async t => {
  const { step, record, read } = await fixture(t);
  const invalid = [
    message([11, message([1, -1])]), message([12, message([1, 315_576_000_001])]),
    message([12, message([2, -1])]), message([11, message([2, 1_000_000_000])]),
    message([11, message([1, 1], [1, 1])]), message([12, message([2, 1], [2, 2])]),
    message([11, message([1, message()])]), message([12, Buffer.from([8, 128])]),
    message([11, 123]), message([12, message()], [12, message()]),
    message([4, message([3, 1n << 53n])]), message([4, message([3, 1], [3, 2])]),
    message([4, message([5, -1])]), message([4, message([2, message()])]),
  ];
  invalid.forEach((bad, i) => { step(i); record(i, link(i, Buffer.concat([bad, message([3, 1])]))); });
  step(99);
  record(99, link(99));
  assert.deepEqual([...(await read([...invalid.keys(), 99])).keys()], [99]);
});

test('an unreadable association or duplicate generation index fails the entire snapshot closed', async t => {
  const { db, step, record, read } = await fixture(t);
  step(1);
  record(1, link(1));
  for (const bad of [null, Buffer.from([0x80]), message([2, Buffer.from([0x80])]), message([2, -1])]) {
    record(2, bad);
    assert.equal((await read()).size, 0);
    db.exec('DELETE FROM gen_metadata WHERE idx=2');
  }
  assert.equal((await read()).size, 1);
  record(1, link(2));
  assert.equal((await read()).size, 0);
});

test('reads committed WAL state only, releases snapshots and returns no stale metrics on failure', async t => {
  const { db, step, record, read } = await fixture(t);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0');
  step(1, 15, 2);
  record(1, link(1));
  db.exec('BEGIN IMMEDIATE; UPDATE steps SET status=3');
  assert.equal((await read()).size, 0);
  db.exec('COMMIT');
  assert.equal((await read()).get(1)?.totalOutputTpsMayIncludeThinking, 48);
  record(2, null);
  assert.equal((await read()).size, 0);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0);
});

test('yields between records while keeping one WAL snapshot until the scan finishes', async t => {
  const { db, step, record, read } = await fixture(t);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0');
  step(1);
  record(0, link(2));
  record(1, link(1));
  let committed = false;
  let clock = 0;
  const timer = t.mock.method(performance, 'now', () => {
    if (!clock) setImmediate(() => {
      record(2, link(1));
      committed = true;
    });
    return clock += 10;
  });
  const first = await read();
  timer.mock.restore();
  assert.equal(committed, true);
  assert.equal(first.get(1)?.generationIndex, 1);
  assert.equal((await read()).size, 0);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0);
});

test('two tool IDs and their thought-only planner share one generation while final text has its own', async t => {
  const { planner, tool, record, batch } = await fixture(t);
  planner(1, 'call-a', 'call-b');
  tool(3, 'call-b');
  tool(2, 'call-a');
  planner(4);
  const history = message([1, Buffer.from('call-a call-b unrelated')], [4, message([3, 99])]);
  record(9, link(4, history, [9, Buffer.from('call-a')]));
  record(15, message([2, Buffer.from([3, 1, 2])], [1, sampleChat]));
  const result = await batch(['call-b', 'unrelated', 'call-a', 'CALL-A', 'call', ' call-b'], [4, 3, 2, 1]);
  assert.equal(result.byStep.size, 2);
  assert.equal(result.byToolCallId.size, 2);
  const shared = result.byStep.get(1);
  assert.equal(shared?.generationIndex, 15);
  assert.equal(shared?.shared, true);
  assert.deepEqual(shared?.stepIndices, [3, 1, 2]);
  assert.strictEqual(result.byToolCallId.get('call-a'), shared);
  assert.strictEqual(result.byToolCallId.get('call-b'), shared);
  assert.equal(result.byStep.get(4)?.metrics.outputTokens, 99);
  const only = await batch(['call-a']);
  assert.equal(only.byStep.size, 0);
  assert.deepEqual(only.byToolCallId.get('call-a'), shared);
});

test('a uniquely linked tool exposes the completed model response during approval, execution and after denial', async t => {
  const { db, planner, tool, record, batch } = await fixture(t);
  planner(1, 'running');
  tool(2, 'running', 2);
  const usage = message([2, 171], [3, 16], [9, 5], [10, 11]);
  const chat = message([4, usage], [11, message([2, 222_739_900])], [12, message([2, 552_734_200])], [17, message([2, usage])]);
  record(0, link(1, chat, [2, 2]));
  const running = await batch(['running'], [1, 2]);
  const generation = running.byToolCallId.get('running');
  assert.deepEqual(generation, {
    generationIndex: 0, stepIndices: [1, 2], shared: true, totalOutputTpsMayIncludeThinking: 16_000 / 552.7342,
    metrics: { inputTokens: 171, outputTokens: 16, thinkingOutputTokens: 5, responseOutputTokens: 11,
      ttftMs: 222.7399, streamingDurationMs: 552.7342 },
  });
  assert.strictEqual(running.byStep.get(1), generation);
  assert.equal(running.byStep.has(2), false);
  const onlyTool = await batch(['running']);
  assert.equal(onlyTool.byStep.size, 0);
  assert.deepEqual(onlyTool.byToolCallId.get('running'), generation);
  for (const status of [9, 6, 7]) {
    db.exec(`UPDATE steps SET status=${status} WHERE idx=2`);
    assert.deepEqual(await batch(['running']), onlyTool);
    assert.deepEqual(await batch(['running'], [1, 2]), running);
    assert.equal((await batch(['other'], [1, 2])).byStep.size, 0);
  }
  db.exec('UPDATE steps SET status=3 WHERE idx=2');
  assert.deepEqual(await batch(['running'], [1, 2]), running);
});

test('an in-progress step requires a unique requested native tool ID and a DONE planner', async t => {
  const { db, planner, tool, record, batch, read } = await fixture(t);
  planner(1, 'active', 'done');
  tool(2, 'active', 2);
  tool(3, 'done');
  record(0, link(1, sampleChat, [2, 2], [2, 3]));
  const both = ['active', 'done'];
  const empty = { byStep: new Map(), byToolCallId: new Map() };
  assert.equal((await read([1, 2])).size, 0);
  for (const ids of [['done'], ['ACTIVE', 'done'], ['active', 'active', 'done']]) {
    assert.deepEqual(await batch(ids, [1, 2]), empty);
  }
  const valid = await batch(both, [1]);
  assert.equal(valid.byToolCallId.size, 2);
  assert.strictEqual(valid.byToolCallId.get('active'), valid.byToolCallId.get('done'));
  for (const mutation of ['status=2 WHERE idx=1', 'status=4 WHERE idx=2', 'status=99 WHERE idx=2',
    'step_format=1 WHERE idx=2', 'step_type=14 WHERE idx=2']) {
    db.exec(`UPDATE steps SET ${mutation}`);
    assert.deepEqual(await batch(both, [1]), empty, mutation);
    db.exec('UPDATE steps SET status=3 WHERE idx=1; UPDATE steps SET status=2, step_format=0, step_type=132 WHERE idx=2');
  }
  db.exec('UPDATE steps SET metadata=NULL WHERE idx=2');
  assert.deepEqual(await batch(both, [1]), empty);
});

test('in-progress and denied tools cannot expose another planner or bypass conflicting or failed generations', async t => {
  const { db, planner, tool, record, batch } = await fixture(t);
  const ids = ['wrong-planner', 'tool-conflict', 'planner-conflict', 'failed', 'independent'];
  ids.forEach((id, i) => { planner(i * 2, id); tool(i * 2 + 1, id, 2); });
  planner(10);
  record(0, link(10, sampleChat, [2, 1]));
  record(1, link(2, sampleChat, [2, 3]));
  record(2, link(3, sampleChat, [7, message()]));
  record(3, link(4, sampleChat, [5, Buffer.from('error')]));
  record(4, link(4, sampleChat, [2, 5]));
  record(5, link(6, sampleChat, [2, 7], [5, Buffer.from('error')]));
  record(6, link(8, sampleChat, [2, 9]));
  const read = () => batch(ids, [0, 2, 4, 6, 8, 10]);
  const result = await read();
  assert.deepEqual([...result.byStep.keys()], [8]);
  assert.deepEqual([...result.byToolCallId.keys()], ['independent']);
  db.exec('UPDATE steps SET status=7 WHERE step_type=132');
  assert.deepEqual(await read(), result);
});

test('tool matching requires unique declarations and executions, even when competing rows are incomplete', async t => {
  const { db, planner, tool, record, batch } = await fixture(t);
  planner(1, 'a', 'b', 'c', 'd', 'd', 'e', 'f');
  for (const [i, id] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) tool(i + 2, id);
  record(0, message([2, Buffer.from([1, 2, 3, 4, 5, 6, 7])], [1, sampleChat]));
  planner(8, 'a');
  tool(9, 'b');
  db.exec('UPDATE steps SET status=2 WHERE idx IN (8,9)');
  db.prepare('UPDATE steps SET metadata=? WHERE idx=6').run(message([4, toolCall('e')], [4, toolCall('e')]));
  const matches = await batch(['a', 'b', 'c', 'c', 'd', 'e', 'f']);
  assert.deepEqual([...matches.byToolCallId.keys()], ['f']);
});

test('requires both endpoints to belong exclusively to the same successful generation', async t => {
  const { planner, tool, record, batch } = await fixture(t);
  const ids = ['split', 'extra-tool', 'extra-planner', 'no-usage', 'repeated', 'missing', 'retry', 'valid'];
  ids.forEach((id, i) => { planner(i * 2, id); tool(i * 2 + 1, id); });
  record(0, link(0));
  record(1, link(1));
  record(2, link(2, sampleChat, [2, 3]));
  record(3, link(3, sampleChat, [7, message()]));
  record(4, link(4, sampleChat, [2, 5]));
  record(5, link(4, sampleChat, [5, Buffer.from('error')]));
  record(6, link(6, message(), [2, 7]));
  record(7, link(8, sampleChat, [2, 9], [2, 9]));
  record(8, link(10));
  record(9, link(12, Buffer.concat([sampleChat, message([14, 1])]), [2, 13]));
  record(10, link(14, sampleChat, [2, 15]));
  const result = await batch(ids);
  assert.deepEqual([...result.byToolCallId.keys()], ['valid']);
});

test('only exact native paths count; absent or conflicting fields never fall back to embedded history', async t => {
  const { db, planner, tool, record, batch } = await fixture(t);
  planner(1, 'native');
  tool(2, 'native');
  record(0, link(1, sampleChat, [2, 2], [9, plannerPayload('native')]));
  const writePayload = db.prepare('UPDATE steps SET step_payload=? WHERE idx=1');
  const writeMeta = db.prepare('UPDATE steps SET metadata=? WHERE idx=2');
  const calls = message([7, toolCall('native')]);
  const read = async () => (await batch(['native'])).byToolCallId.size;
  assert.equal(await read(), 1);
  for (const payload of [null, message(), message([1, 15], [4, 3], [19, calls]),
    message([1, 15], [4, 2], [20, calls]), message([1, 14], [4, 3], [20, calls]),
    message([1, 15], [4, 3], [20, calls], [20, calls]), plannerPayload('Native'), plannerPayload('native-extra')]) {
    writePayload.run(payload);
    assert.equal(await read(), 0);
  }
  writePayload.run(plannerPayload('native'));
  for (const metadata of [null, message(), message([29, toolCall('native')]), message([4, message()]),
    message([4, toolCall('other')]), message([4, message([1, Buffer.from('native')], [1, Buffer.from('other')])]),
    message([4, message([1, Buffer.from([0xff])])]), Buffer.from([0x80])]) {
    writeMeta.run(metadata);
    assert.equal(await read(), 0);
  }
});

test('tool lookups require a verified identity, exact cascade, DONE planner and supported tool status and format', async t => {
  let opens = 0;
  for (const patch of [{ source: undefined }, { source: { ...source, version: '1.5.31' } },
    { source: { ...source, protocolVersion: 2 } }, { source: { ...source, processPerSession: true } },
    { sessionId: 'invalid' }, { toolCallIds: ['', ' ', ' tool'] }]) {
    await readAgyGeneratorMetrics({ source, sessionId, conversationsDir: 'fixture', toolCallIds: ['tool'], ...patch }, () => {
      opens++;
      throw new Error('unexpected open');
    });
  }
  assert.equal(opens, 0);
  const { db, planner, tool, record, batch } = await fixture(t);
  planner(1, 'tool');
  tool(2, 'tool');
  record(7, link(1, sampleChat, [2, 2]));
  const size = async () => (await batch(['tool'])).byToolCallId.size;
  for (const mutation of ['status=2 WHERE idx=1', 'status=1 WHERE idx=2', 'step_format=1 WHERE idx=2',
    'step_format=1 WHERE idx=1', 'step_type=14 WHERE idx=2']) {
    db.exec(`UPDATE steps SET ${mutation}`);
    assert.equal(await size(), 0);
    db.exec('UPDATE steps SET status=3, step_format=0; UPDATE steps SET step_type=132 WHERE idx=2');
  }
  assert.equal(await size(), 1);
  db.exec('UPDATE trajectory_meta SET cascade_id=trajectory_id');
  assert.equal(await size(), 0);
});

test('tool lookup and generation lookup share a yielding WAL snapshot and release it on corrupt associations', async t => {
  const { db, planner, tool, record, batch } = await fixture(t);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0');
  planner(1, 'tool');
  tool(2, 'tool');
  record(0, link(1, sampleChat, [2, 2]));
  let committed = false;
  let clock = 0;
  const timer = t.mock.method(performance, 'now', () => {
    if (!clock) setImmediate(() => {
      record(1, link(2));
      committed = true;
    });
    return clock += 10;
  });
  const first = await batch(['tool'], [1]);
  timer.mock.restore();
  assert.equal(committed, true);
  assert.equal(first.byToolCallId.size, 1);
  assert.strictEqual(first.byToolCallId.get('tool'), first.byStep.get(1));
  assert.equal((await batch(['tool'])).byToolCallId.size, 0);
  record(2, Buffer.from([0x80]));
  assert.equal((await batch(['tool'], [1])).byStep.size, 0);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0);
});

test('opens only the requested database read-only and closes after a schema failure', async () => {
  const operations: string[] = [];
  const matches = await readAgyGeneratorStepMetrics(request, (file, options) => {
    operations.push(file, String(options.readOnly));
    return {
      exec(sql) { operations.push(sql); },
      prepare() { throw new Error('unavailable'); },
      close() { operations.push('closed'); },
    };
  });
  assert.equal(matches.size, 0);
  assert.deepEqual(operations, [path.join('fixture', sessionId + '.db'), 'true', 'PRAGMA query_only = ON; BEGIN', 'closed']);
});
