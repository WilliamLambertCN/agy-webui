import assert from 'node:assert/strict';
import test from 'node:test';
import { matchStoredThoughtMetrics } from '../server/thought-metrics-match.js';
import { hashPlannerBlockText } from '../server/turn-metrics-store.js';

const sessionId = 'fixture-session';
const metric = { metrics: { ttftMs: 1234 }, shared: false };
const record = (text: string) => ({ blockHash: hashPlannerBlockText(sessionId, text), modelCall: metric });

test('restores only a unique thought whose session and exact text match the cached record', () => {
  const first = { text: 'first thought' };
  const second = { text: 'second thought' };
  const stored = [record(first.text), record(second.text)];
  assert.deepEqual([...matchStoredThoughtMetrics(sessionId, stored, [second, first])], [[second, metric], [first, metric]]);
  assert.equal(matchStoredThoughtMetrics('another-session', stored, [first, second]).size, 0);
  assert.equal(matchStoredThoughtMetrics(sessionId, stored, [{ text: 'first thought ' }]).size, 0);
});

test('rejects duplicate stored hashes or duplicate thought text instead of guessing', () => {
  const first = { text: 'same thought' };
  const duplicate = { text: 'same thought' };
  assert.equal(matchStoredThoughtMetrics(sessionId, [record(first.text)], [first, duplicate]).size, 0);
  assert.equal(matchStoredThoughtMetrics(sessionId, [record(first.text), record(first.text)], [first]).size, 0);
  assert.equal(matchStoredThoughtMetrics(sessionId, [{ blockHash: record(first.text).blockHash }], [first]).size, 0);
});
