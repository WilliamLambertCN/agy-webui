import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDeltaToSnapshot } from '../client/lib/session-delta.js';
import type { SessionDeltaPatch, SessionSnapshot } from '../shared/protocol.js';

const metric = { metrics: { ttftMs: 750, outputTokens: 10 }, shared: true };

function snapshot(): SessionSnapshot {
  return {
    sessionId: 'fixture', cwd: '/fixture', title: 'fixture', isRunning: true,
    usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
    messages: [{ id: 'assistant', role: 'assistant', blocks: [
      { id: 'thought', kind: 'thought', text: 'Thinking' },
      { id: 'tool', kind: 'tool', tool: { toolCallId: 'tool', name: 'read_file', title: 'fixture', status: 'in_progress' } },
    ] }],
  };
}

function thoughtMeta(value: typeof metric | null): SessionDeltaPatch {
  return { kind: 'message_meta_update', messageId: 'assistant', blockMeta: { blockId: 'thought', modelCall: value } };
}

test('thought generation metadata is updated and explicitly cleared without altering text', () => {
  const first = applyDeltaToSnapshot(snapshot(), thoughtMeta(metric));
  const thought = first.messages[0].blocks[0];
  assert.equal(thought.kind, 'thought');
  assert.deepEqual(thought.modelCall, metric);
  const cleared = applyDeltaToSnapshot(first, thoughtMeta(null)).messages[0].blocks[0];
  assert.equal(cleared.kind, 'thought');
  assert.equal(cleared.text, 'Thinking');
  assert.equal(cleared.modelCall, undefined);
});

test('tool upserts use the complete server object, including metric updates or removals', () => {
  const original = snapshot().messages[0].blocks[1];
  assert.equal(original.kind, 'tool');
  const upsert = (tool: typeof original.tool): SessionDeltaPatch => ({ kind: 'tool_upsert', messageId: 'assistant', tool });
  const withMetric = applyDeltaToSnapshot(snapshot(), upsert({ ...original.tool, modelCall: metric }));
  const block = withMetric.messages[0].blocks[1];
  assert.equal(block.kind, 'tool');
  assert.deepEqual(block.tool.modelCall, metric);
  const withoutMetric = applyDeltaToSnapshot(withMetric, upsert({ ...original.tool, status: 'completed' }));
  const updated = withoutMetric.messages[0].blocks[1];
  assert.equal(updated.kind, 'tool');
  assert.equal(updated.tool.status, 'completed');
  assert.equal(updated.tool.modelCall, undefined);
});

test('new text invalidates an earlier per-block metric until the server verifies it again', () => {
  const state = snapshot();
  state.messages[0].blocks.push({ id: 'text', kind: 'text', text: 'First', stepUsage: { modelCall: metric } });
  const result = applyDeltaToSnapshot(state, {
    kind: 'block_text_delta', messageId: 'assistant', blockId: 'text', blockKind: 'text', delta: ' more',
  });
  const block = result.messages[0].blocks[2];
  assert.equal(block.kind, 'text');
  assert.equal(block.text, 'First more');
  assert.equal(block.stepUsage, undefined);
});

test('new thought text invalidates its earlier metric but preserves its timing', () => {
  const state = snapshot();
  state.messages[0].blocks[0] = { id: 'thought', kind: 'thought', text: 'Thinking', startedAt: '2026-01-01T00:00:00Z', modelCall: metric };
  const result = applyDeltaToSnapshot(state, {
    kind: 'block_text_delta', messageId: 'assistant', blockId: 'thought', blockKind: 'thought', delta: ' more',
  });
  const block = result.messages[0].blocks[0];
  assert.equal(block.kind, 'thought');
  assert.equal(block.text, 'Thinking more');
  assert.equal(block.startedAt, '2026-01-01T00:00:00Z');
  assert.equal(block.modelCall, undefined);
});
