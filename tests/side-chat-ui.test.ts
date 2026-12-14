import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyDeltaToSnapshot } from '../client/lib/session-delta.js';
import type { ChatBlock, SessionSnapshot, ToolCallItem } from '../shared/protocol.js';

const { RightPanel } = await import(new URL('../client/components/RightPanel.tsx', import.meta.url).href);
const noop = () => {};

function snapshot(blocks: ChatBlock[]): SessionSnapshot {
  return {
    sessionId: 'side-fixture', cwd: '/fixture', title: 'fixture', isRunning: false,
    usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
    messages: [{ id: 'answer', role: 'assistant', blocks, requestMetrics: [{ outputTokens: 1234 }, { firstTextLatencyMs: 290 }] }],
  };
}

function render(sideSession: SessionSnapshot) {
  return renderToStaticMarkup(createElement(RightPanel, {
    openTab: 'sidechat', onSelectTab: noop, onClose: noop, cwd: '/parent', workspaceName: 'fixture',
    gitStatus: null, onRefreshGitStatus: noop, onOpenFile: noop, sideSession, sideSessionLoading: false,
    defaultConfigOptions: [], onSendSidePrompt: async () => true, onCancelSideTurn: noop, onResetSideChat: noop,
    onSetSideConfig: noop, onRespondElicitation: noop, onRespondPermission: noop,
  }));
}

function tool(name: string, title: string, options: Partial<ToolCallItem> = {}): Extract<ChatBlock, { kind: 'tool' }> {
  return { id: name, kind: 'tool', tool: { toolCallId: name, name, title, status: 'completed', ...options } };
}

test('side chat keeps compact tool actions, original titles and distinct targets without a terminal glyph', () => {
  const html = render(snapshot([
    tool('read_file', 'File /fixture/notes.txt'), tool('run_command', 'file /fixture/bin'),
    tool('write_file', '/fixture/out.md'), tool('edit_file', '/fixture/src/view.ts'), tool('mcp_custom', 'lookup'),
  ]));
  assert.doesNotMatch(html, /lucide-terminal/);
  assert.match(html, /title="read_file"[^>]*>read<.*title="File \/fixture\/notes.txt"[^>]*>notes.txt</s);
  assert.match(html, />run<.*>file \/fixture\/bin</s);
  assert.match(html, />write<.*>out.md</s);
  assert.match(html, />edit<.*>src\/view.ts</s);
  assert.match(html, />mcp_custom<.*>lookup</s);
  assert.doesNotMatch(render(snapshot([tool('read_file', 'read_file')])), />read_file</);
});

test('side chat distinguishes cancellation, pending, running and verified command exits', () => {
  const cases = [
    ['completed', 0, '成功 · 退出码 0'], ['done', 7, '失败 · 退出码 7'], ['completed', '0', '调用结束 · 退出码未知'],
    ['completed', undefined, '调用结束 · 退出码未知'], ['failed', 0, '调用失败 · 退出码 0'],
    ['cancelled', undefined, '调用已取消'], ['pending', undefined, '等待中'], ['in_progress', 1, '运行中'],
  ] as const;
  for (const [status, code, label] of cases) {
    const rawOutput = code === undefined ? undefined : { exit_code: code };
    const html = render(snapshot([tool('run_command', 'npm test', { status, rawOutput })]));
    assert.ok(html.includes(`aria-label="${label}"`), label);
    assert.equal(html.includes('lucide-circle-check'), label.startsWith('成功'));
    assert.equal(html.includes('animate-spin'), status === 'in_progress');
  }
});

test('out-of-order side chat patches only annotate their own block and leave ACP summaries separate', () => {
  const read = tool('read_file', 'notes.txt');
  const initial = snapshot([
    { id: 'think', kind: 'thought', text: 'abc' }, read,
    { id: 'gap', kind: 'text', text: 'GAP', stepUsage: {} }, { id: 'text', kind: 'text', text: 'ANSWER' },
  ]);
  assert.doesNotMatch(render(initial), /本次生成|本段用量|TTFT|流式 TPS|缓存命中率|共享/);
  const text = applyDeltaToSnapshot(initial, {
    kind: 'message_meta_update', messageId: 'answer', blockMeta: { blockId: 'text', stepUsage: {
      modelCall: { metrics: { ttftMs: 900, outputTokens: 31, streamingDurationMs: 500, cacheWriteTokens: 0 }, shared: false },
    } },
  });
  const thought = applyDeltaToSnapshot(text, {
    kind: 'message_meta_update', messageId: 'answer', blockMeta: { blockId: 'think', modelCall: { metrics: { ttftMs: 0 }, shared: false } },
  });
  const complete = applyDeltaToSnapshot(thought, {
    kind: 'tool_upsert', messageId: 'answer', tool: { ...read.tool, modelCall: { metrics: { ttftMs: 440, cacheReadTokens: 123 }, shared: true } },
  });
  const html = render(complete);
  const [thinking, reading, gap, answer, summary] = html.split(/>read<|>GAP<|>ANSWER<|ACP 请求 1/);
  assert.equal(html.match(/本次生成/g)?.length, 3);
  assert.match(thinking, /思考.*TTFT 0.00 s/s);
  assert.doesNotMatch(thinking, /流式 TPS|缓存读取|共享/);
  assert.match(reading, /TTFT 0.44 s.*缓存读取 123.*多步骤共享一次生成/s);
  assert.doesNotMatch(gap, /本次生成|本段用量|TTFT/);
  assert.match(answer, /TTFT 0\.90 s.*流式 TPS 约 62\.0 tok\/s.*缓存写入 0.*输出（含思考） 31/s);
  assert.match(summary, /输出 1,234 tokens.*ACP 请求 2.*首段文本延迟 290 ms/s);
  assert.doesNotMatch(summary, /TTFT|流式 TPS|本次生成/);
  const cleared = applyDeltaToSnapshot(complete, { kind: 'tool_upsert', messageId: 'answer', tool: read.tool });
  assert.doesNotMatch(render(cleared), /0.44 s|共享/);
});

test('side chat shows reported zero step counts without inferring a model call', () => {
  const html = render(snapshot([{ id: 'step', kind: 'text', text: 'RESULT', stepUsage: {
    outputTokensIncludingThoughts: 0, cliReportedCacheReadTokens: 0,
  } }]));
  assert.match(html, /本段用量.*输出（含思考） 0.*CLI 缓存读取 0/s);
  assert.doesNotMatch(html, /本次生成|流式 TPS|TTFT|缓存命中率/);
});
