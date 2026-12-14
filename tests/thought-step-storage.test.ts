import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  hashPlannerBlockText, hashPromptText, TURN_METRICS_FILE_NAME, TurnMetricsStore, type StoredTurnMetric,
} from '../server/turn-metrics-store.js';

const sessionId = 'synthetic-thought-session';
const thoughtText = 'Synthetic thought fixture with no plaintext on disk';
const timing = {
  startedAt: '2026-01-01T00:00:00.050Z',
  completedAt: '2026-01-01T00:00:00.200Z',
  durationMs: 150,
};
const modelCall = { metrics: { ttftMs: 8.5, streamingDurationMs: 40, outputTokens: 4, thinkingOutputTokens: 0 }, shared: false };
const thought = { ...timing, blockHash: hashPlannerBlockText(sessionId, thoughtText), modelCall };
const turn = {
  sessionId, userTurnIndex: 0, textHash: hashPromptText('synthetic prompt'), sentAt: '2026-01-01T00:00:00.000Z',
  completedAt: '2026-01-01T00:00:00.500Z', durationMs: 500, waitMs: 0, status: 'completed', textBlocks: [],
  updatedAt: 1767225600500,
} satisfies StoredTurnMetric;

async function cachePath(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-thought-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, TURN_METRICS_FILE_NAME);
}

test('records a completed thought with its hash and whitelisted model call fields', () => {
  const store = new TurnMetricsStore();
  const raw = {
    ...thought,
    text: thoughtText,
    modelCall: {
      ...modelCall,
      prompt: thoughtText,
      metrics: { ...modelCall.metrics, inputTokens: -1, responseOutputTokens: 1.5, debug: thoughtText },
    },
  };
  store.recordTurn({ ...turn, thoughtBlocks: [raw] });
  assert.deepEqual(store.getSessionMetrics(sessionId), [{ ...turn, thoughtBlocks: [thought] }]);
});

test('round-trips verified thoughts through the real cache file without storing plaintext', async (t) => {
  const filePath = await cachePath(t);
  const store = new TurnMetricsStore({ filePath });
  const duplicateHash = { ...thought, modelCall: { metrics: { ttftMs: 12 }, shared: true } };
  const inputs = [thought, duplicateHash].map((block) => ({ ...block, text: thoughtText }));
  const expected = [{ ...turn, thoughtBlocks: [thought, duplicateHash] }];
  store.recordTurn({ ...turn, thoughtBlocks: inputs });

  const json = await readFile(filePath, 'utf8');
  assert.equal(json.includes(thoughtText), false);
  assert.deepEqual(JSON.parse(json), { schemaVersion: 1, entries: expected });
  assert.deepEqual(new TurnMetricsStore({ filePath }).getSessionMetrics(sessionId), expected);
});

test('cancelled and failed turns keep thought timing and drop model call data before persisting', async (t) => {
  const filePath = await cachePath(t);
  const store = new TurnMetricsStore({ filePath });
  const entries = (['cancelled', 'failed'] as const).map((status, userTurnIndex) => ({ ...turn, status, userTurnIndex }));
  for (const entry of entries) store.recordTurn({ ...entry, thoughtBlocks: [thought] });
  const expected = entries.map((entry) => ({ ...entry, thoughtBlocks: [timing] }));
  assert.deepEqual(store.getSessionMetrics(sessionId), expected);
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), { schemaVersion: 1, entries: expected });

  await writeFile(filePath, JSON.stringify({ schemaVersion: 1, entries: entries.map((entry) => ({ ...entry, thoughtBlocks: [thought] })) }));
  assert.deepEqual(new TurnMetricsStore({ filePath }).getSessionMetrics(sessionId), expected);
});

test('drops both fields on reload when a stored thought hash or model call is absent or invalid', async (t) => {
  const filePath = await cachePath(t);
  const invalid = [
    { blockHash: undefined }, { blockHash: 1 }, { blockHash: 'a'.repeat(63) },
    { blockHash: 'g'.repeat(64) }, { blockHash: 'A'.repeat(64) }, { blockHash: `${thought.blockHash}\n` },
    { modelCall: undefined }, { modelCall: [] }, { modelCall: { ...modelCall, shared: 'false' } },
    { modelCall: { shared: true, metrics: { ttftMs: -1, outputTokens: 1.5, extra: thoughtText } } },
  ].map((overrides) => ({ ...thought, ...overrides, text: thoughtText }));
  const extra = { ...thought, text: thoughtText, modelCall: { ...modelCall, extra: thoughtText } };
  await writeFile(filePath, JSON.stringify({ schemaVersion: 1, entries: [{ ...turn, thoughtBlocks: [...invalid, extra] }] }));
  assert.deepEqual(new TurnMetricsStore({ filePath }).getSessionMetrics(sessionId), [
    { ...turn, thoughtBlocks: [...invalid.map(() => timing), thought] },
  ]);
});

test('loads legacy timing-only thought blocks with the existing timing validation', async (t) => {
  const filePath = await cachePath(t);
  const legacy = [timing, { startedAt: timing.startedAt }, { startedAt: timing.startedAt, completedAt: 'bad', durationMs: -1 }];
  const invalidStart = { ...thought, startedAt: 'bad' };
  await writeFile(filePath, JSON.stringify({ schemaVersion: 1, entries: [{ ...turn, thoughtBlocks: [...legacy, invalidStart] }] }));
  assert.deepEqual(new TurnMetricsStore({ filePath }).getSessionMetrics(sessionId), [
    { ...turn, thoughtBlocks: [legacy[0], legacy[1], legacy[1]] },
  ]);
});
