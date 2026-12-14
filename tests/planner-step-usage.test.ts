import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  ChildPlannerSteps, PlannerStepObservation, PlannerThoughtStepObservation, type PlannerThoughtStepScope,
} from '../server/planner-step-usage.js';
import type { ChatBlock } from '../shared/protocol.js';

const sessionId = '00000000-0000-4000-8000-000000000001';
const source = { name: 'Antigravity ACP Server', version: '1.5.30', protocolVersion: 1, processPerSession: false };
const scope = { sessionId, source };
const thought = (id = 'thought'): Extract<ChatBlock, { kind: 'thought' }> => ({ id, kind: 'thought', text: '' });
const user = (step_index: number, status = 'DONE') => ({ step_index, type: 'USER_INPUT', status });
const planner = (step_index: number, thinking: unknown = 'synthetic thought', fields = {}) => ({
  step_index, type: 'PLANNER_RESPONSE', status: 'DONE', thinking, ...fields,
});

async function transcript(t: TestContext, baseline: object[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-planner-thought-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, sessionId, '.system_generated', 'logs');
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, 'transcript_full.jsonl');
  const append = (...rows: object[]) => appendFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8');
  if (baseline.length) await append(...baseline);
  return { root, folder, file, append };
}

function chunk(
  observation: PlannerThoughtStepObservation, block: ReturnType<typeof thought>, text: string, stepId: unknown,
  eventScope: PlannerThoughtStepScope = scope, messageId = 'assistant',
): void {
  block.text += text;
  observation.record(eventScope, messageId, block, {
    sessionUpdate: 'agent_thought_chunk', messageId: stepId, content: { type: 'text', text },
  });
}

test('child transcript matches only unique step IDs and exact bodies across system startup and continuation', async t => {
  const { root, append } = await transcript(t, [
    { step_index: 0, type: 'SYSTEM_MESSAGE' }, planner(1, 'same', { content: 'first' }), user(2),
    planner(3, 'same'), user(4), planner(5, undefined, { content: 'first' }),
  ]);
  const steps = new ChildPlannerSteps();
  const record = (block: Extract<ChatBlock, { kind: 'text' | 'thought' }>, messageId?: string) =>
    steps.record('assistant', block, { messageId, content: { type: 'text', text: block.text } });
  const body = { id: 'a', kind: 'text' as const, text: 'first' };
  const plan = { ...thought(), text: 'same' };
  const later = { ...body, id: 'b', text: '\n\nfirst' };
  record(later, 'step-5');
  record(plan, 'step-3');
  record(body, 'step-1');
  const [texts, thoughts] = await steps.match(root, sessionId);
  assert.deepEqual(texts.map(m => [m.block.id, m.stepIndex]), [['a', 1], ['b', 5]]);
  assert.deepEqual(thoughts.map(m => m.stepIndex), [3]);
  assert.deepEqual(await steps.match(root, '00000000-0000-4000-8000-000000000002'), [[], []]);
  record({ ...body, id: 'c' }, 'step-1');
  record(later, 'step-6');
  record(plan, undefined);
  assert.deepEqual(await steps.match(root, sessionId), [[], []]);
  const wrong = new ChildPlannerSteps();
  wrong.record('assistant', body, { messageId: 'step-5', content: { type: 'text', text: 'first' } });
  body.text = 'first!';
  assert.deepEqual(await wrong.match(root, sessionId), [[], []]);
  body.text = 'first';
  await append(planner(5, undefined, { content: 'first' }));
  assert.deepEqual(await wrong.match(root, sessionId), [[], []]);
});

test('matches exact thought chunks by step ID beyond the current USER_INPUT', async (t) => {
  const { root, append } = await transcript(t, [user(0), planner(1)]);
  const observation = new PlannerThoughtStepObservation(root, sessionId, source);
  assert.equal(await observation.ready, 1);
  assert.equal(await observation.startCollecting(), true);
  const first = thought('first');
  const second = thought('second');
  chunk(observation, second, '  synthetic\r\n🧪 ', 'step-6');
  chunk(observation, first, '  synthetic\r\n', 'step-3');
  chunk(observation, first, '🧪 ', 'step-3');
  await append(user(2), planner(3, first.text, { tool_calls: [{ name: 'fixture' }] }), planner(6, second.text, { content: '' }));
  assert.deepEqual(await observation.match(scope), [
    { messageId: 'assistant', block: first, stepIndex: 3 }, { messageId: 'assistant', block: second, stepIndex: 6 },
  ]);
});

test('requires the observed raw chunk and block to agree exactly with DONE planner thinking', async (t) => {
  const cases = [
    ['visible reply also present', planner(1, 'synthetic thought', { content: 'synthetic thought' })],
    ['reply in place of thinking', { ...planner(1), thinking: undefined, content: 'synthetic thought' }],
    ['different whitespace', planner(1, 'synthetic thought ')],
    ['different prefix', planner(1, '\n\nsynthetic thought')],
    ['structured thinking', planner(1, { text: 'synthetic thought' })],
    ['unfinished planner', planner(1, 'synthetic thought', { status: 'RUNNING' })],
    ['non-planner step', planner(1, 'synthetic thought', { type: 'GENERIC' })],
    ['wrong step index', planner(2)],
  ] as const;
  for (const [name, row] of cases) {
    await t.test(name, async (sub) => {
      const { root, append } = await transcript(sub);
      const observation = new PlannerThoughtStepObservation(root, sessionId, source);
      await observation.startCollecting();
      chunk(observation, thought(), 'synthetic thought', 'step-1');
      await append(user(0), row);
      assert.deepEqual(await observation.match(scope), []);
    });
  }
  const { root, append } = await transcript(t);
  const observation = new PlannerThoughtStepObservation(root, sessionId, source);
  await observation.startCollecting();
  const block = thought();
  chunk(observation, block, 'altered fragment', 'step-1');
  block.text = 'synthetic thought';
  await append(user(0), planner(1));
  assert.deepEqual(await observation.match(scope), []);
});

test('rejects incomplete or shared step claims and reused block identities', async (t) => {
  const cases: Record<string, (o: PlannerThoughtStepObservation, block: ReturnType<typeof thought>) => void> = {
    missing: (o, b) => chunk(o, b, '', undefined),
    noncanonical: (o, b) => chunk(o, b, '', 'step-01'),
    mixed: (o, b) => chunk(o, b, '', 'step-2'),
    duplicate: (o) => chunk(o, thought('split'), 'fragment', 'step-1'),
    'invalid block also claims ID': (o) => {
      const split = thought('split');
      chunk(o, split, 'fragment', 'step-1');
      chunk(o, split, '', 'step-2');
    },
    'cloned block ID': (o, b) => chunk(o, thought(b.id), 'fragment', 'step-1'),
    'same block under a different message': (o, b) => chunk(o, b, '', 'step-1', scope, 'other-assistant'),
    'malformed thought chunk': (o, b) => o.record(scope, 'assistant', b, {
      sessionUpdate: 'agent_thought_chunk', messageId: 'step-1', content: { type: 'text', text: 42 },
    }),
  };
  for (const [name, invalidate] of Object.entries(cases)) {
    await t.test(name, async (sub) => {
      const { root, append } = await transcript(sub);
      const observation = new PlannerThoughtStepObservation(root, sessionId, source);
      await observation.startCollecting();
      const block = thought();
      chunk(observation, block, 'synthetic thought', 'step-1');
      invalidate(observation, block);
      await append(user(0), planner(1));
      assert.deepEqual(await observation.match(scope), []);
    });
  }
});

test('rejects stale, missing, rewritten, or ambiguous turn boundaries and duplicate transcript rows', async (t) => {
  const cases = [
    { name: 'old step', baseline: [user(0), planner(1)], rows: [user(2), planner(3)] },
    { name: 'no user input', rows: [planner(1)] },
    { name: 'input still running', rows: [user(0, 'RUNNING'), planner(1)] },
    { name: 'thought before user input', rows: [planner(1), user(2)] },
    { name: 'multiple user inputs', rows: [user(0), planner(1), user(2)] },
    { name: 'duplicate row', rows: [user(0), planner(1), planner(1)] },
    { name: 'duplicate baseline', baseline: [user(0), user(0)], rows: [planner(1)] },
    { name: 'unordered rows', rows: [user(0), planner(1), planner(4), planner(3)] },
    { name: 'missing baseline after rewrite', baseline: [user(0), planner(1)], rows: [user(2), planner(3)], rewrite: true, id: 'step-3' },
  ];
  for (const item of cases) {
    await t.test(item.name, async (sub) => {
      const { root, append, file } = await transcript(sub, item.baseline);
      const observation = new PlannerThoughtStepObservation(root, sessionId, source);
      await observation.startCollecting();
      chunk(observation, thought(), 'synthetic thought', item.id ?? 'step-1');
      if (item.rewrite) await writeFile(file, '', 'utf8');
      await append(...item.rows);
      assert.deepEqual(await observation.match(scope), []);
    });
  }
});

test('accepts only the bound shared ACP connection and session during collection and matching', async (t) => {
  const { root, append } = await transcript(t);
  for (const unsupported of [
    { ...source, name: 'different agent' }, { ...source, version: '1.5.31' },
    { ...source, protocolVersion: 2 }, { ...source, processPerSession: true },
  ]) {
    const observation = new PlannerThoughtStepObservation(root, sessionId, unsupported);
    assert.equal(await observation.startCollecting(), false);
  }
  const observation = new PlannerThoughtStepObservation(root, sessionId, source);
  chunk(observation, thought('early'), 'synthetic thought', 'step-1');
  assert.equal(await observation.startCollecting(), true);
  const block = thought();
  const otherSession = { ...scope, sessionId: '00000000-0000-4000-8000-000000000002' };
  const otherConnection = { ...scope, source: { ...source } };
  chunk(observation, thought('other-session'), 'synthetic thought', 'step-1', otherSession);
  chunk(observation, thought('other-connection'), 'synthetic thought', 'step-1', otherConnection);
  block.text = 'synthetic thought';
  observation.record(scope, 'assistant', block, {
    sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: block.text },
  });
  await append(user(0), planner(1));
  assert.deepEqual(await observation.match(scope), []);
  block.text = '';
  chunk(observation, block, 'synthetic thought', 'step-1');
  assert.deepEqual(await observation.match(otherSession), []);
  assert.deepEqual(await observation.match(otherConnection), []);
  assert.deepEqual(await observation.match({ sessionId }), []);
  assert.deepEqual(await observation.match(scope), [{ messageId: 'assistant', block, stepIndex: 1 }]);
  const pending = observation.match(scope);
  chunk(observation, thought('duplicate-during-match'), 'synthetic thought', 'step-1');
  assert.deepEqual(await pending, []);
});

test('requires a parseable full transcript and keeps text-only includeWithoutCounts opt-in', async (t) => {
  const { root, folder, file, append } = await transcript(t);
  const thoughtObservation = new PlannerThoughtStepObservation(root, sessionId, source);
  const textObservation = new PlannerStepObservation(root, sessionId, source);
  assert.equal(await thoughtObservation.startCollecting(), true);
  assert.equal(await textObservation.ready, -1);
  textObservation.startCollecting();
  const block = thought();
  chunk(thoughtObservation, block, 'synthetic thought', 'step-1');
  const text = { id: 'reply', kind: 'text' as const, text: '\n\nsynthetic reply' };
  textObservation.record('assistant', text, 'step-2');
  await append(user(0), planner(1), planner(2, undefined, { content: 'synthetic reply' }));
  assert.deepEqual(await textObservation.match(), []);
  assert.deepEqual(await textObservation.match(true), [{ messageId: 'assistant', block: text, stepIndex: 2, usage: {} }]);
  assert.equal((await thoughtObservation.match(scope)).length, 1);
  await appendFile(file, '{broken\n', 'utf8');
  assert.deepEqual(await thoughtObservation.match(scope), []);
  await rm(file);
  await writeFile(path.join(folder, 'transcript.jsonl'), `${JSON.stringify(user(0))}\n`, 'utf8');
  const reducedTranscript = new PlannerThoughtStepObservation(root, sessionId, source);
  assert.equal(await reducedTranscript.startCollecting(), false);
});
