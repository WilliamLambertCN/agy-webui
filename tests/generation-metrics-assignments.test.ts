import assert from 'node:assert/strict';
import test from 'node:test';
import { assignGenerationMetrics } from '../server/generation-metrics-assignments.js';
import type { AgyGeneratorStepMetrics } from '../server/agy-generator-step-metrics.js';

const shared: AgyGeneratorStepMetrics = {
  generationIndex: 3, stepIndices: [3, 4, 5], shared: true, metrics: { ttftMs: 250, outputTokens: 10 },
};
const separate: AgyGeneratorStepMetrics = {
  generationIndex: 4, stepIndices: [6], shared: false, metrics: { ttftMs: 750, outputTokens: 20 },
};

test('one shared generation appears once, preferring text over tools and tools over thought', () => {
  const result = assignGenerationMetrics([
    { target: 'thought', kind: 'thought', generation: shared },
    { target: 'tool-one', kind: 'tool', generation: shared },
    { target: 'tool-two', kind: 'tool', generation: shared },
    { target: 'reply', kind: 'text', generation: separate },
  ]);
  assert.deepEqual([...result], [
    ['tool-one', { metrics: shared.metrics, shared: true }],
    ['reply', { metrics: separate.metrics, shared: false }],
  ]);
  const withSharedText = assignGenerationMetrics([
    { target: 'tool', kind: 'tool', generation: shared },
    { target: 'text', kind: 'text', generation: shared },
  ]);
  assert.deepEqual([...withSharedText], [['text', { metrics: shared.metrics, shared: true }]]);
  assert.equal(assignGenerationMetrics([]).size, 0);
});
