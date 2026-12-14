import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { normalizeWorkspacePath } from '../server/config.js';
import { clampToolOutput, SessionManager } from '../server/session-manager.js';

const sessionId = 'fixture-command-summary';
const toolCallId = 'fixture-tool';
const outputMarker = 'fixture-output-text';
const rawInput = { CommandLine: 'fixture-command' };

async function replayTool(rawOutput: unknown, name = 'run_command', subsequentUpdates: object[] = []) {
  const cwd = path.resolve('fixture-workspace');
  const workspace = { id: 'fixture', name: 'fixture', path: cwd, normalizedPath: normalizeWorkspacePath(cwd), exists: true, source: 'env' };
  const workspaces = { listTrusted: () => [workspace], assertTrusted: () => workspace };
  const acp = Object.assign(new EventEmitter(), {
    async request(method: string) {
      if (method === 'session/list') return { sessions: [{ sessionId, cwd, title: 'Fixture' }] };
      assert.equal(method, 'session/load');
      const emit = (update: object) => acp.emit('notification', { method: 'session/update', params: { sessionId, update } });
      emit({ sessionUpdate: 'tool_call', toolCallId, name, status: 'in_progress', rawInput: { ...rawInput } });
      emit({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: structuredClone(rawOutput) });
      for (const update of subsequentUpdates) emit({ sessionUpdate: 'tool_call_update', toolCallId, ...update });
      emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Next turn' } });
      return { sessionId };
    },
  });
  const manager = new SessionManager(acp as never, workspaces as never, { brainRoots: [], initialMetaWaitMs: 0 });
  const snapshot = await manager.loadOrGetSession(sessionId, cwd);
  const cursor = snapshot.messages.at(-1);
  assert.ok(cursor?.role === 'user');
  const history = await manager.getMessagesBefore(sessionId, cursor.id);
  const summaries = [snapshot, history].map((page) => {
    assert.equal(JSON.stringify(page).includes(outputMarker), false);
    const blocks = page.messages.flatMap((message) => message.blocks).filter((block) => block.kind === 'tool');
    assert.equal(blocks.length, 1);
    const { tool } = blocks[0];
    assert.equal(tool.toolCallId, toolCallId);
    assert.equal(tool.name, name);
    assert.equal(tool.status, 'completed');
    assert.equal(tool.detailOmitted, true);
    assert.equal(tool.rawInput, undefined);
    return tool;
  });
  const detail = await manager.getToolCallDetail(sessionId, toolCallId);
  assert.ok(detail);
  assert.deepEqual(detail.rawInput, rawInput);
  return { summaries, detail };
}

for (const exit_code of [0, 7, -1]) {
  test(`run_command snapshot and history retain only exit_code ${exit_code}`, async () => {
    const rawOutput = { exit_code, output: outputMarker, stderr: 'fixture-stderr' };
    const { summaries, detail } = await replayTool(rawOutput);
    assert.deepEqual(detail.rawOutput, rawOutput);
    assert.deepEqual(summaries.map((tool) => tool.rawOutput), [{ exit_code }, { exit_code }]);
  });
}

test('run_command summaries omit rawOutput for missing or invalid exit codes', async () => {
  const invalidCodes = ['0', false, null, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  for (const rawOutput of [
    undefined, null, '{"exit_code":0}', { output: outputMarker, error: 'spawn failed' },
    ...invalidCodes.map((exit_code) => ({ exit_code, output: outputMarker })),
  ]) {
    const { summaries, detail } = await replayTool(rawOutput);
    assert.deepEqual(detail.rawOutput, rawOutput);
    for (const tool of summaries) assert.equal(Object.hasOwn(tool, 'rawOutput'), false);
  }
});

test('other tools keep exit codes and output text in on-demand detail only', async () => {
  const rawOutput = { exit_code: 0, content: outputMarker };
  const { summaries, detail } = await replayTool(rawOutput, 'read_file');
  assert.deepEqual(detail.rawOutput, rawOutput);
  for (const tool of summaries) assert.equal(Object.hasOwn(tool, 'rawOutput'), false);
});

const text = outputMarker.repeat(16_384);
const oversized = { output: text, stderr: text, exit_code: 23 };

test('run_command summaries retain the exit code after clamping and a metadata-only update', async () => {
  const { summaries, detail } = await replayTool(oversized, 'run_command', [{ title: 'Updated command' }]);
  assert.equal(detail.title, 'Updated command');
  assert.equal(typeof detail.rawOutput, 'string');
  assert.ok(JSON.stringify(detail.rawOutput).includes(outputMarker));
  assert.equal(detail.rawOutput, clampToolOutput(oversized));
  assert.deepEqual(summaries.map((tool) => tool.rawOutput), [{ exit_code: 23 }, { exit_code: 23 }]);
});

test('a replacement output clears the previous clamped command exit code', async () => {
  const rawOutput = { output: outputMarker, exit_code: '0' };
  const { summaries, detail } = await replayTool(oversized, 'run_command', [{ rawOutput }]);
  assert.deepEqual(detail.rawOutput, rawOutput);
  for (const tool of summaries) assert.equal(Object.hasOwn(tool, 'rawOutput'), false);
});

test('other tools keep the same clamped detail and never summarize exit codes', async () => {
  const { summaries, detail } = await replayTool(oversized, 'read_file');
  assert.equal(detail.rawOutput, clampToolOutput(oversized));
  for (const tool of summaries) assert.equal(Object.hasOwn(tool, 'rawOutput'), false);
});
