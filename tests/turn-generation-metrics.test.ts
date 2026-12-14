import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ChatBlock, ChatMessage, SessionDeltaPatch } from '../shared/protocol.js';
import type { AgyGeneratorStepMetrics } from '../server/agy-generator-step-metrics.js';
import { TurnGenerationMetrics } from '../server/turn-generation-metrics.js';

const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const sessionId = '00000000-0000-4000-8000-000000000005';
const planner = (step_index: number, content: string) => ({ step_index, type: 'PLANNER_RESPONSE', status: 'DONE', content });
const chunk = (messageId: unknown, text: string) => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
const generation = (generationIndex: number, outputTokens: number, ...stepIndices: number[]): AgyGeneratorStepMetrics => ({
  generationIndex, stepIndices, shared: stepIndices.length > 1, metrics: { outputTokens, ttftMs: 100 + generationIndex },
});

async function stream(t: TestContext, identity = source, scope: 'turn' | 'child' = 'turn') {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-text-generation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, sessionId, '.system_generated', 'logs');
  await mkdir(folder, { recursive: true });
  const append = (...rows: object[]) => appendFile(path.join(folder, 'transcript_full.jsonl'), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  const message: ChatMessage = { id: 'assistant', role: 'assistant', blocks: [], requestMetrics: [{ outputTokens: 43 }] };
  const patches: SessionDeltaPatch[] = [];
  const byStep = new Map([[5, generation(1, 13, 5)], [7, generation(2, 14, 7)]]);
  const byToolCallId = new Map([['command', generation(0, 16, 3, 4)]]);
  let current = true;
  let onText: (() => void) | undefined;
  const metrics = new TurnGenerationMetrics({
    source: identity, sessionId, root, isCurrent: () => current,
    read: async () => ({ byStep, byToolCallId }),
    emit(patch) {
      patches.push(patch);
      if (patch.kind === 'message_meta_update' && patch.blockMeta?.stepUsage?.modelCall) onText?.();
    },
  }, scope);
  t.after(() => metrics.abort());
  assert.equal(await metrics.ready, -1);
  metrics.start(-1);
  await append({ step_index: 0, type: 'USER_INPUT', status: 'DONE' });
  function text(id: unknown, delta: string) {
    const update = chunk(id, delta);
    const last = message.blocks.at(-1);
    let block: Extract<ChatBlock, { kind: 'text' }>;
    if (last?.kind === 'text' && !metrics.startsNewTextStep(last, update)) block = last;
    else {
      block = { id: `text-${message.blocks.length}`, kind: 'text', text: '' };
      message.blocks.push(block);
    }
    block.text += delta;
    metrics.observe(message, update, { kind: 'block_text_delta', blockKind: 'text', messageId: message.id, blockId: block.id, delta });
    return block;
  }
  function waitForTextMetric() {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Expected a live text metric')), 4000);
      onText = () => { clearTimeout(timer); resolve(); };
    });
  }
  return { append, message, patches, byStep, metrics, text, waitForTextMetric, disconnect: () => { current = false; } };
}

test('a background command and both adjacent text generations retain separate native metrics during streaming and at finish', async t => {
  const { append, message, metrics, patches, text, waitForTextMetric } = await stream(t);
  const command: Extract<ChatBlock, { kind: 'tool' }> = {
    id: 'tool', kind: 'tool', tool: { toolCallId: 'command', name: 'run_command', title: 'fixture', status: 'in_progress' },
  };
  message.blocks.push(command);
  function tool(sessionUpdate: string) {
    metrics.observe(message, { sessionUpdate, toolCallId: 'command' }, { kind: 'tool_upsert', messageId: message.id, tool: command.tool });
  }
  await append(planner(5, 'Running.'));
  tool('tool_call');
  const first = text('step-5', 'Run');
  assert.equal(text('step-5', 'ning.'), first);
  await waitForTextMetric();
  assert.equal(first.stepUsage?.modelCall?.metrics.outputTokens, 13);
  command.tool = { ...command.tool, status: 'completed' };
  tool('tool_call_update');
  await append({ step_index: 6, type: 'TOOL_RESULT' }, planner(7, 'Finished.'));
  const second = text('step-7', '\n\nFin');
  assert.equal(text('step-7', 'ished.'), second);
  await metrics.finish();
  assert.deepEqual(message.blocks.map(block => block.kind === 'text' ? [block.text, block.stepUsage?.modelCall?.metrics.outputTokens]
    : block.kind === 'tool' ? [block.tool.status, block.tool.modelCall?.metrics.outputTokens] : []), [
    ['completed', 16], ['Running.', 13], ['\n\nFinished.', 14],
  ]);
  assert.deepEqual(metrics.verifiedSteps.map(step => step.stepIndex), [5, 7]);
  assert.deepEqual(patches.flatMap(patch => patch.kind === 'message_meta_update'
    ? [[patch.blockMeta?.blockId, patch.blockMeta?.stepUsage?.modelCall?.metrics.outputTokens]] : []), [[first.id, 13], [second.id, 14]]);
  assert.deepEqual(message.requestMetrics, [{ outputTokens: 43 }]);
});

test('a newline within one streamed step stays in its text block', async t => {
  const { append, text, metrics, message } = await stream(t);
  await append(planner(5, 'One\n\ntwo'));
  const first = text('step-5', 'One');
  assert.equal(text('step-5', '\n\n'), first);
  assert.equal(text('step-5', 'two'), first);
  await metrics.finish();
  assert.equal(message.blocks.length, 1);
  assert.equal(first.stepUsage?.modelCall?.metrics.outputTokens, 13);
});

test('adjacent identical text needs neither a separator nor an already published metric to split in a turn or child', async t => {
  for (const scope of ['turn', 'child'] as const) {
    const { append, text, metrics } = await stream(t, source, scope);
    const first = text('step-5', 'Same');
    const second = text('step-7', 'Same');
    assert.notEqual(first, second);
    await append(planner(5, 'Same'), planner(7, 'Same'));
    if (scope === 'child') await metrics.childLoaded();
    await metrics.finish();
    assert.deepEqual([first, second].map(block => block.stepUsage?.modelCall?.metrics.outputTokens), [13, 14]);
  }
});

test('different steps sharing one native generation still display its metric only once', async t => {
  const { append, text, metrics, byStep } = await stream(t);
  const shared = generation(1, 27, 5, 7);
  byStep.set(5, shared).set(7, shared);
  await append(planner(5, 'One'), planner(7, 'Two'));
  const blocks = [text('step-5', 'One'), text('step-7', 'Two')];
  await metrics.finish();
  const calls = blocks.flatMap(block => block.stepUsage?.modelCall ? [block.stepUsage.modelCall] : []);
  assert.deepEqual(calls, [{ shared: true, metrics: shared.metrics }]);
});

test('an unknown or malformed chunk cannot establish a step boundary or rescue an ambiguous match', async t => {
  const { append, text, metrics } = await stream(t);
  await append(planner(5, 'OneTwoThree'));
  const first = text('step-5', 'One');
  for (const id of [undefined, null, 7, 'reply-7', 'step-07', 'step--1', 'step-9007199254740992']) {
    assert.equal(metrics.startsNewTextStep(first, chunk(id, 'Two')), false);
  }
  const next = chunk('step-7', 'Two');
  assert.equal(metrics.startsNewTextStep(first, { ...next, sessionUpdate: 'agent_thought_chunk' }), false);
  assert.equal(metrics.startsNewTextStep(first, { ...next, content: { type: 'image' } }), false);
  assert.equal(metrics.startsNewTextStep(first, { ...next, content: { type: 'text', text: 7 } }), false);
  assert.equal(metrics.startsNewTextStep({ ...first }, next), false);
  assert.equal(text(undefined, 'Two'), first);
  assert.equal(text('step-7', 'Three'), first);
  await metrics.finish();
  assert.equal(first.stepUsage, undefined);
});

test('unverified connections, disconnect and finished streams do not introduce block boundaries', async t => {
  for (const identity of [{ ...source, version: '1.5.31' }, { ...source, processPerSession: true }, { ...source, protocolVersion: 2 }]) {
    const { text, metrics } = await stream(t, identity);
    assert.equal(text('step-5', 'One'), text('step-7', 'Two'));
    await metrics.finish();
  }
  const { metrics, text, disconnect } = await stream(t);
  const first = text('step-5', 'One');
  disconnect();
  assert.equal(metrics.startsNewTextStep(first, chunk('step-7', 'Two')), false);
  const done = await stream(t);
  const last = done.text('step-5', 'One');
  await done.metrics.finish();
  assert.equal(done.metrics.startsNewTextStep(last, chunk('step-7', 'Two')), false);
});
