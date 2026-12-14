import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatBlock, ChatMessage } from '../shared/protocol.js';
import { SessionGenerationReplay } from '../server/session-generation-replay.js';
import { hashPlannerBlockText, type StoredTurnMetric } from '../server/turn-metrics-store.js';

const identity = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const sessionId = '00000000-0000-4000-8000-000000000005';
const saved = (stepIndex: number, text: string, outputTokens: number) => ({
  stepIndex, blockHash: hashPlannerBlockText(sessionId, text),
  usage: { modelCall: { metrics: { outputTokens, ttftMs: 100 + stepIndex }, shared: false } },
});
const running = saved(5, 'Running.', 13);
const done = saved(7, '\n\nDone.', 14);
const completed = (...plannerSteps: ReturnType<typeof saved>[]) => ({
  sessionId, userTurnIndex: 0, status: 'completed', plannerSteps,
}) as StoredTurnMetric;

function history(turns: StoredTurnMetric[], source = identity, session = sessionId) {
  const message: ChatMessage = { id: 'assistant', role: 'assistant', blocks: [] };
  const replay = new SessionGenerationReplay(source, { sessionId: session, turns });
  function text(messageId: unknown, delta: string, connection = source) {
    const update = { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: delta } };
    const last = message.blocks.at(-1);
    let block: Extract<ChatBlock, { kind: 'text' }>;
    if (last?.kind === 'text' && !replay.startsNewTextStep(connection, last, update)) block = last;
    else {
      block = { kind: 'text', id: `text-${message.blocks.length}`, text: '' };
      message.blocks.push(block);
    }
    block.text += delta;
    replay.targets.record(message.id, block, messageId);
    replay.observe(connection, update, [{ kind: 'block_text_delta', messageId: message.id, blockKind: 'text', blockId: block.id, delta }]);
    return block;
  }
  function restore(replies = [message]) {
    if (replay.accepts(source)) replay.restore(session, turns, () => replies);
    return message.blocks.filter(block => block.kind === 'text').map(block => [block.text, block.stepUsage?.modelCall?.metrics.outputTokens]);
  }
  return { message, text, restore };
}

test('reloading adjacent native text steps restores 13 and 14 tokens across different chunk boundaries', () => {
  const turns = [completed(running, done)];
  const reload = history(turns);
  const first = reload.text('step-5', 'Run');
  assert.equal(reload.text('step-5', 'ning.'), first);
  const second = reload.text('step-7', '\n\n');
  assert.equal(reload.text('step-7', 'Done.'), second);
  const expected = [['Running.', 13], ['\n\nDone.', 14]];
  assert.deepEqual(reload.restore(), expected);
  assert.notEqual(first.id, second.id);
  const reopened = history(JSON.parse(JSON.stringify(turns)));
  reopened.text('step-5', 'Running.');
  reopened.text('step-7', '\n\nDone.');
  assert.deepEqual(reopened.restore(), expected);
});

test('identical text and embedded newlines follow exact step IDs on replay', () => {
  const text = 'One\n\ntwo';
  const f = history([completed(saved(5, text, 13), saved(7, text, 14))]);
  for (const step of ['step-5', 'step-7']) {
    const first = f.text(step, 'One');
    assert.equal(f.text(step, '\n\ntwo'), first);
  }
  assert.deepEqual(f.restore(), [[text, 13], [text, 14]]);
});

test('an incomplete first step with mixed IDs never borrows a matching full-block hash', () => {
  for (const id of ['step-7', 'step-8', undefined, 'step-07']) {
    const f = history([completed(running, done)]);
    const first = f.text('step-5', 'Run');
    assert.equal(f.text(id, 'ning.'), first);
    assert.deepEqual(f.restore(), [['Running.', undefined]]);
  }
});

test('ambiguous, incomplete or cross-turn cache records cannot establish a replay boundary', () => {
  for (const turns of [
    [], [completed(running)], [completed(running, running, done)], [completed(running, done, done)],
    [completed(running), { ...completed(done), userTurnIndex: 1 }],
    [{ ...completed(running, done), status: 'cancelled' } as StoredTurnMetric],
  ]) {
    const f = history(turns);
    assert.equal(f.text('step-5', 'Running.'), f.text('step-7', '\n\nDone.'));
    assert.deepEqual(f.restore(), [['Running.\n\nDone.', undefined]]);
  }
});

test('replay checks both hashes, reply ownership and duplicate live step claims before restoring calls', () => {
  const turns = [completed(running, done)];
  const changed = history(turns);
  changed.text('step-5', 'Running.');
  changed.text('step-7', '\n\nDone. ');
  assert.deepEqual(changed.restore(), [['Running.', 13], ['\n\nDone. ', undefined]]);
  const unrelated = history(turns);
  unrelated.text('step-5', 'Running.');
  unrelated.text('step-7', '\n\nDone.');
  assert.deepEqual(unrelated.restore([]), [['Running.', undefined], ['\n\nDone.', undefined]]);
  const repeated = history(turns);
  repeated.text('step-5', 'Running.');
  repeated.message.blocks.push({ id: 'thought', kind: 'thought', text: 'Another block.' });
  repeated.text('step-5', 'Running.');
  repeated.text('step-7', '\n\nDone.');
  assert.deepEqual(repeated.restore(), [['Running.', undefined], ['Running.\n\nDone.', undefined]]);
});

test('replay refuses text boundaries for a new connection, unverified source or different session', () => {
  const turns = [completed(running, done)];
  for (const f of [history(turns, { ...identity, version: '1.5.31' }), history(turns, identity, 'different-session')]) {
    assert.equal(f.text('step-5', 'Running.'), f.text('step-7', '\n\nDone.'));
    assert.deepEqual(f.restore(), [['Running.\n\nDone.', undefined]]);
  }
  const changed = history(turns);
  assert.equal(changed.text('step-5', 'Running.'), changed.text('step-7', '\n\nDone.', { ...identity }));
  assert.deepEqual(changed.restore(), [['Running.\n\nDone.', undefined]]);
});
