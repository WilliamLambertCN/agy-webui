import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readAgyContextEstimate,
  withNativeDriverWarning,
  type AgyEstimateDatabase,
  type AgyEstimateRequest,
  type OpenAgyEstimateDatabase,
} from '../server/agy-context-estimate.js';

const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const sessionId = '00000000-0000-4000-8000-000000000001';
const request = { source, sessionId, conversationsDir: 'fixture', checkpointStep: 3 };
const expected = { estimated: true, step: 3, used: 16_962, size: 512_000, percentage: 3.3 };

function varint(value: number): Buffer {
  const out = [];
  while (value >= 128) {
    out.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...out, value]);
}

function message(...fields: [number, number | Uint8Array][]): Buffer {
  return Buffer.concat(fields.flatMap(([tag, value]) => typeof value === 'number'
    ? [varint(tag * 8), varint(value)]
    : [varint(tag * 8 + 2), varint(value.length), value]));
}

const padding = (size: number) => Buffer.alloc(size, 0x61);
const originalGroups = [[1, 3163], [6, 606], [5, 11234], [2, 8299], [7, 190]];
const plannerUsage = message([2, 16736], [3, 53]);
const compactionUsage = message([2, 3185], [5, 14514], [3, 433], [9, 108], [10, 325]);
const metadata = message([9, compactionUsage], [28, message([2, compactionUsage])]);
const summary = message([5, padding(1190)], [30, message([1, padding(136)])], [30, message([1, padding(8)])]);

function generation(groups = originalGroups, size = 512000, indices: number | Uint8Array = varint(1), usage = plannerUsage) {
  const breakdown = message(...groups.map(([type, tokens]): [number, Buffer] => [1, message([2, type], [4, tokens])]));
  const context = message([1, 23492], [3, breakdown], [4, size]);
  return message([2, indices], [1, message([4, usage], [9, message([10, context])])]);
}

function payload(checkpoint = summary, meta = metadata, type = 23, status = 3) {
  return message([1, type], [4, status], [5, meta], [30, checkpoint]);
}

function rows() {
  return {
    meta: { cascade_id: sessionId },
    checkpoint: { idx: 3, step_type: 23, status: 3, step_format: 0, step_payload: payload() },
    planner: { idx: 1, step_type: 15, status: 3, step_format: 0, metadata: message([9, plannerUsage]) },
    generator: { idx: 0, data: generation() },
  };
}

function openFixture(data: ReturnType<typeof rows>): AgyEstimateDatabase {
  return {
    exec() {},
    prepare(sql) {
      if (sql.includes('FROM trajectory_meta')) return { get: () => data.meta };
      if (sql.includes('FROM gen_metadata')) return { get: () => data.generator };
      if (sql.includes('step_payload')) return { get: () => data.checkpoint };
      if (sql.includes('step_type = 15')) return { get: () => data.planner };
      throw new Error('Unknown query');
    },
    close() {},
  };
}

async function estimate(data: ReturnType<typeof rows>) {
  return readAgyContextEstimate(request, () => openFixture(data));
}

test('reproduces the independent 1.5.30 estimate with native denominator and a numeric-only result', async () => {
  const data = rows();
  let closed = 0;
  const operations: string[] = [];
  const result = await readAgyContextEstimate(request, (file, options) => {
    operations.push(file, String(options.readOnly));
    return { ...openFixture(data), exec: sql => operations.push(sql), close: () => closed++ };
  });
  assert.deepEqual(operations, [path.join('fixture', sessionId + '.db'), 'true', 'PRAGMA query_only = ON; BEGIN']);
  assert.equal(closed, 1);
  assert.deepEqual(result, expected);
});

test('requires the exact agent, version, protocol, session mode, UUID and valid checkpoint index before opening', async () => {
  const invalid: Partial<AgyEstimateRequest>[] = [
    { source: undefined }, { source: { ...source, name: 'other' } }, { source: { ...source, version: '1.5.31' } },
    { source: { ...source, protocolVersion: 2 } }, { source: { ...source, processPerSession: true } },
    { sessionId: 'not-a-uuid' }, { checkpointStep: -1 }, { checkpointStep: 1.5 }, { checkpointStep: Number.NaN },
  ];
  let opens = 0;
  for (const fields of invalid) {
    assert.equal(await readAgyContextEstimate({ ...request, ...fields }, () => { opens++; return openFixture(rows()); }), undefined);
  }
  assert.equal(opens, 0);
});

test('rejects cross-session, stale, malformed, incomplete, intent-only and unsupported records', async () => {
  const cases: ((v: ReturnType<typeof rows>) => void)[] = [
    v => v.meta.cascade_id = '00000000-0000-4000-8000-000000000002',
    v => v.checkpoint.idx = 2,
    v => v.checkpoint.status = 1,
    v => v.checkpoint.step_type = 15,
    v => v.checkpoint.step_format = 1,
    v => v.checkpoint.step_payload = payload(summary, metadata, 15),
    v => v.checkpoint.step_payload = payload(summary, metadata, 23, 2),
    v => v.checkpoint.step_payload = payload(message([9, 1], [5, padding(10)])),
    v => v.checkpoint.step_payload = payload(message()),
    v => v.checkpoint.step_payload = message([1, 23], [4, 3], [30, summary]),
    v => v.checkpoint.step_payload = Buffer.from([0x08, 0x80]),
    v => v.checkpoint.step_payload = Buffer.from([0x0a, 0xff, 1]),
    v => v.checkpoint.step_payload = Buffer.concat([payload(), Buffer.from([0x0f])]),
    v => v.generator.data = generation([], 512000),
    v => v.generator.data = generation([[1, 0]]),
    v => v.generator.data = generation(originalGroups, 0),
    v => v.generator.data = generation(originalGroups, 100, 2),
    v => v.generator.data = generation(originalGroups, 100, Buffer.from([1, 3])),
    v => v.generator.data = generation(originalGroups, 100, Buffer.from([0x80])),
    v => v.generator.data = message([2, 1], [1, message()]),
    v => v.generator.data = Buffer.concat([generation(), message([1, message()])]),
    v => v.planner.status = 2,
    v => v.planner.step_format = 1,
    v => v.planner.metadata = message([9, message([2, padding(1)])]),
    v => { v.planner.metadata = message(); v.generator.data = generation(originalGroups, 100, 1, message()); },
  ];
  for (const [index, change] of cases.entries()) {
    const data = rows();
    change(data);
    assert.equal(await estimate(data), undefined, `case ${index}`);
  }
});

test('uses planner input with both caches and stable largest-remainder allocation; accepts unpacked step indices', async () => {
  const data = rows();
  data.generator.data = generation([[1, 1], [7, 1], [5, 1]], 1000, 1);
  data.planner.metadata = message([9, message([2, 1], [4, 1], [5, 2], [3, 501])]);
  assert.equal((await estimate(data))?.used, 3 + 325 + 36);
  data.generator.data = generation([[7, 1], [1, 1], [5, 1]], 1000, 1);
  assert.equal((await estimate(data))?.used, 2 + 325 + 36);
});

test('uses the same generation when step usage is absent and handles the chat-only overhead branch', async () => {
  const data = rows();
  data.planner.metadata = message([3, 5]);
  assert.deepEqual(await estimate(data), expected);
  data.generator.data = generation([[7, 600]]);
  assert.equal((await estimate(data))?.used, 16736 - 600 + 325 + 36);
});

test('uses the last retry with usage, subtracts thinking, and ignores summary request input', async () => {
  const data = rows();
  const last = message([2, 99999], [3, 90], [9, 60]);
  data.checkpoint.step_payload = payload(summary, message(
    [9, compactionUsage], [28, message([2, compactionUsage])], [28, message([2, last])], [28, message()],
  ));
  assert.equal((await estimate(data))?.used, 16601 + 30 + 36);
});

test('fallback summary measures only the three native fields; carried lengths are summed before division', async () => {
  const data = rows();
  const artifact = message([1, padding(1)], [3, padding(2)]);
  const agent = message([4, message([1, padding(1)], [2, padding(2)], [3, padding(100)])],
    [5, message([1, padding(1)], [2, padding(1)], [3, padding(1)], [3, padding(2)])]);
  const task = message([1, padding(1)], [2, padding(1)], [3, padding(1)], [4, padding(1)], [7, padding(1)]);
  for (const flag of [16, 17]) {
    data.checkpoint.step_payload = payload(message([4, padding(3)], [5, padding(4)], [6, padding(2)], [flag, 1],
      [19, padding(4)], [14, artifact], [20, agent], [21, task]));
    assert.equal((await estimate(data))?.used, 16601 + 2 + 5);
  }
  data.checkpoint.step_payload = payload(message([5, padding(16)], [19, padding(100)], [30, message([1, padding(9)])]), message([9, compactionUsage]));
  assert.equal((await estimate(data))?.used, 16601 + 4 + 2);
});

test('driver errors never yield cached values and handles close on failures', async () => {
  let closed = 0;
  const unavailable: OpenAgyEstimateDatabase = async () => { throw new Error('Unavailable'); };
  const broken = () => ({ ...openFixture(rows()), prepare() { throw new Error('Missing schema'); }, close() { closed++; } });
  assert.deepEqual(await estimate(rows()), expected);
  assert.equal(await readAgyContextEstimate(request, unavailable), undefined);
  assert.equal(await readAgyContextEstimate(request, broken), undefined);
  assert.equal(closed, 1);
});

test('missing native package or binding warns only once without leaking driver details', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const detail = `/private-fixture/${sessionId}.db`;
  const failures = [
    Object.assign(new Error(detail), { code: 'ERR_MODULE_NOT_FOUND' }),
    Object.assign(new Error(detail), { code: 'MODULE_NOT_FOUND' }),
    Object.assign(new Error(detail), { code: 'ERR_DLOPEN_FAILED' }),
    Object.assign(new Error(`Could not locate the bindings file. Tried:\n${detail}`), { tries: [detail] }),
  ];
  for (const [index, failure] of failures.entries()) {
    const open = withNativeDriverWarning(async () => { throw failure; });
    const read = () => readAgyContextEstimate(request, open);
    assert.deepEqual(await Promise.all([read(), read()]), [undefined, undefined]);
    assert.equal(await read(), undefined);
    assert.equal(warn.mock.callCount(), index + 1);
    const args = warn.mock.calls[index].arguments;
    assert.equal(args.length, 1);
    assert.match(args[0], /better-sqlite3.*估算暂不可用.*可选依赖.*安装脚本/);
    assert.doesNotMatch(args[0], /fixture|\.db|Tried|[/\\]/);
    assert.ok(!args[0].includes(sessionId));
  }
});

test('database and path errors stay silent and do not prevent later estimates', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const errors = ['ENOENT', 'EACCES', 'SQLITE_BUSY', 'SQLITE_CANTOPEN', 'SQLITE_NOTADB', 'SQLITE_ERROR'];
  let attempt = 0;
  const open = withNativeDriverWarning(() => {
    const code = errors[attempt++];
    if (code) throw Object.assign(new Error('Database unavailable'), { code });
    return openFixture(rows());
  });
  for (let i = 0; i < errors.length; i++) assert.equal(await readAgyContextEstimate(request, open), undefined);
  assert.deepEqual(await readAgyContextEstimate(request, open), expected);
  assert.equal(warn.mock.callCount(), 0);
});

async function openFixtureDatabase(filename: string) {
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

function populate(db: Awaited<ReturnType<typeof openFixtureDatabase>>) {
  const v = rows();
  db.exec(`CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(sessionId, '00000000-0000-4000-8000-000000000099');
  db.prepare('INSERT INTO steps VALUES (1,15,3,0,?,NULL)').run(v.planner.metadata);
  db.prepare('INSERT INTO steps VALUES (3,23,3,0,NULL,?)').run(v.checkpoint.step_payload);
  db.prepare('INSERT INTO gen_metadata VALUES (0,?)').run(v.generator.data);
}

test('SQLite executes the actual queries in one query-only snapshot and refuses newer or ambiguous rows', async () => {
  for (const mutation of ['', 'INSERT INTO steps (idx,step_type) VALUES (4,14)',
    'INSERT INTO trajectory_meta SELECT * FROM trajectory_meta', 'DELETE FROM gen_metadata',
    'UPDATE trajectory_meta SET cascade_id=trajectory_id', 'INSERT INTO gen_metadata VALUES(1,NULL)',
    'UPDATE steps SET step_format=2 WHERE idx=3', 'DELETE FROM steps WHERE idx=1']) {
    const db = await openFixtureDatabase(':memory:');
    populate(db);
    if (mutation) db.exec(mutation);
    let queryOnly = false;
    const result = await readAgyContextEstimate(request, () => ({
      exec: sql => db.exec(sql), prepare: sql => db.prepare(sql),
      close() {
        queryOnly = db.prepare('PRAGMA query_only').get()?.query_only === 1;
        db.close();
      },
    }));
    assert.equal(queryOnly, true);
    assert.deepEqual(result, mutation ? undefined : expected);
  }
});

test('only the last planner in this generation can override its usage, even when older planners have counts', async t => {
  const db = await openFixtureDatabase(':memory:');
  t.after(() => db.close());
  populate(db);
  db.exec('UPDATE steps SET idx=5 WHERE idx=3');
  const alternative = message([2, 400]);
  const fallback = generation([[1, 1], [7, 1]], 1000, Buffer.from([1, 2, 3]), alternative);
  db.prepare('INSERT INTO gen_metadata VALUES (1,?)').run(fallback);
  db.exec('INSERT INTO steps VALUES (2,15,3,0,NULL,NULL),(3,14,3,0,NULL,NULL)');
  const read = async () => readAgyContextEstimate({ ...request, checkpointStep: 5 }, () => ({
    prepare: sql => db.prepare(sql),
    exec: sql => db.exec(sql),
    close: () => db.exec('ROLLBACK; PRAGMA query_only=OFF'),
  }));
  const update = db.prepare('UPDATE steps SET metadata=? WHERE idx=2');
  for (const missing of [null, message(), message([9, message([2, 0], [3, 0])])]) {
    update.run(missing);
    assert.deepEqual(await read(), { estimated: true, step: 5, used: 561, size: 1000, percentage: 56.1 });
  }
  update.run(message([9, message([2, 800])]));
  assert.equal((await read())?.used, 761);
  update.run(null);
  db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(generation([[1, 1]], 1000, Buffer.from([1, 2]), message()));
  assert.equal(await read(), undefined);
  for (const indices of [[1], [3], [3, 2], [2, 2], [2, 4], []]) {
    db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(generation(originalGroups, 512000, Buffer.from(indices)));
    assert.equal(await read(), undefined);
  }
  db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(fallback);
  db.exec('INSERT INTO steps VALUES (4,15,3,0,NULL,NULL)');
  assert.equal(await read(), undefined);
});

test('default reader observes committed WAL frames only and releases snapshots on success and failure', async () => {
  const conversationsDir = mkdtempSync(path.join(tmpdir(), 'agy-estimate-wal-'));
  const file = path.join(conversationsDir, sessionId + '.db');
  const read = () => readAgyContextEstimate({ ...request, conversationsDir });
  try {
    assert.equal(await read(), undefined);
    assert.equal(existsSync(file), false);
    const db = await openFixtureDatabase(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0');
      populate(db);
      db.exec('UPDATE steps SET status=1 WHERE idx=3; PRAGMA wal_checkpoint(TRUNCATE)');
      const baseline = readFileSync(file);
      db.exec('BEGIN IMMEDIATE; UPDATE steps SET status=3 WHERE idx=3');
      assert.equal(await read(), undefined);
      db.exec('COMMIT');
      const walBytes = statSync(file + '-wal').size;
      assert.ok(walBytes > 32);
      assert.deepEqual(await read(), expected);
      assert.ok(readFileSync(file).equals(baseline));
      assert.equal(statSync(file + '-wal').size, walBytes);
      db.exec('UPDATE trajectory_meta SET cascade_id=trajectory_id');
      assert.equal(await read(), undefined);
      assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0);
      assert.equal(statSync(file + '-wal').size, 0);
    } finally {
      db.close();
    }
    assert.equal(existsSync(file + '-wal'), false);
  } finally {
    rmSync(conversationsDir, { recursive: true, force: true });
  }
  assert.equal(existsSync(conversationsDir), false);
});

test('default reader rejects an aliased database even with a matching cascade id', async t => {
  const conversationsDir = mkdtempSync(path.join(tmpdir(), 'agy-estimate-path-'));
  t.after(() => rmSync(conversationsDir, { recursive: true, force: true }));
  const target = path.join(conversationsDir, 'elsewhere.db');
  const db = await openFixtureDatabase(target);
  try {
    populate(db);
  } finally {
    db.close();
  }
  try {
    symlinkSync(target, path.join(conversationsDir, sessionId + '.db'), 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return t.skip('Creating a file symlink requires additional privileges');
  }
  assert.equal(await readAgyContextEstimate({ ...request, conversationsDir }), undefined);
});
