import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addSubagentRequest } from '../client/lib/subagentDraft.js';
import type { SubagentContent } from '../client/lib/subagent-feed.js';
import type { SessionSnapshot, ToolCallItem } from '../shared/protocol.js';

const noop = () => {};

test('child composer presents disabled, queued and post-stop states without enabling snapshot sends', async () => {
  const { SubagentComposer } = await import(new URL('../client/components/SubagentComposer.tsx', import.meta.url).href);
  const render = (content: SubagentContent) => renderToStaticMarkup(createElement(SubagentComposer, { rootId: 'parent', id: 'child-id', content }));
  const ready = (subagentControl: SessionSnapshot['subagentControl'], live = true) => render({
    phase: 'ready', live, snapshot: { subagentControl } as SessionSnapshot,
  });
  assert.match(render({ phase: 'offline' }), /<textarea[^>]+disabled/);
  assert.match(ready(undefined), /未确认续聊权限/);
  assert.match(ready({ mode: 'queue', key: 'k' }, false), /独立进程快照仅供查看/);
  assert.match(ready({ mode: 'queue', key: 'k' }), /排队追加/);
  assert.match(ready({ mode: 'continue', key: 'k' }), /原会话中继续/);
  const pending = ready({ mode: 'queued', key: 'k', queuedText: '<test>' });
  assert.match(pending, /&lt;test&gt;/);
  assert.match(pending, /停止子任务/);
  assert.match(pending, /<textarea[^>]+disabled/);
});
const fixtureTool = { toolCallId: 'fixture-call', name: 'invoke_subagent', title: '检查测试目录' };

test('child transcript shows exact model metrics outside disclosures, skips user content and marks missing values', async () => {
  const { SubagentTranscript } = await import(new URL('../client/components/SubagentPanel.tsx', import.meta.url).href);
  const call = { shared: true, metrics: { ttftMs: 740, outputTokens: 14, streamingDurationMs: 500, cacheReadTokens: 101 } };
  const snapshot: SessionSnapshot = {
    sessionId: 'child', title: 'fixture', cwd: '/fixture', isRunning: false,
    usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
    messages: [
      { id: 'a', role: 'assistant', blocks: [
        { id: 't', kind: 'thought', text: 'plan' },
        { id: 'tool', kind: 'tool', tool: { ...fixtureTool, status: 'completed', modelCall: call } },
        { id: 'text', kind: 'text', text: 'reply', stepUsage: { modelCall: { shared: false, metrics: { cacheWriteTokens: 9 } } } },
      ] },
      { id: 'u', role: 'user', blocks: [{ id: 'user', kind: 'text', text: 'question', stepUsage: { modelCall: call } }] },
      { id: 'b', role: 'assistant', blocks: [
        { id: 'thinking', kind: 'thought', text: 'thinking', modelCall: { shared: false, metrics: { ttftMs: 240 } } },
      ] },
      { id: 'c', role: 'assistant', blocks: [{ id: 'unknown', kind: 'text', text: 'missing' }] },
    ],
  };
  const html = renderToStaticMarkup(createElement(SubagentTranscript, { snapshot }));
  assert.equal(html.match(/aria-label="模型统计"/g)?.length, 3);
  assert.equal(html.match(/多步骤共享一次生成/g)?.length, 1);
  assert.equal(html.match(/本段模型统计不可用/g)?.length, 1);
  assert.match(html, /<\/details><div[^>]+>.*TTFT 0\.74 s.*流式 TPS 约 28\.0 tok\/s.*缓存读取 101/);
  assert.match(html, /缓存写入 9.*未提供：TTFT、流式 TPS、缓存读取/);
  assert.match(html, /thinking<\/p><\/details><div[^>]+>.*TTFT 0\.24 s/);
  assert.match(html, /缓存命中率未知/);
  assert.doesNotMatch(html, /缓存读取 0|缓存写入 0|NaN|Infinity/);
});

async function buildToolRenderer() {
  const { ChatArea } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
  return (tool: ToolCallItem) => {
    const session: SessionSnapshot = {
      sessionId: 'fixture-session', cwd: '/fixture', title: 'fixture', isRunning: false,
      usage: null, configOptions: [], modes: null, availableCommands: [],
      pendingPermissions: [], pendingElicitations: [],
      messages: [
        { id: 'user', role: 'user', blocks: [{ id: 'prompt', kind: 'text', text: addSubagentRequest('测试') }] },
        { id: 'assistant', role: 'assistant', turnStatus: 'completed', blocks: [{ id: 'tool', kind: 'tool', tool }] },
      ],
    };
    return renderToStaticMarkup(createElement(ChatArea, {
      session, sessionLoading: false, loadingOlderMessages: false, clockOffsetMs: 0,
      selectedWorkspaceName: 'fixture', recentSessions: [], onFocusComposer: noop,
      onOpenSession: noop, onLoadOlderMessages: noop, onOpenFile: noop, onPreviewImage: noop,
    }));
  };
}

test('subagent request draft is editable text and preserves the existing task verbatim', () => {
  const prefix = addSubagentRequest('');
  assert.match(prefix, /尝试调用原生子代理工具（invoke_subagent）/);
  assert.match(prefix, /如果未填写任务或无法派发，请告诉我。\n\n任务：\n$/);
  const original = '  核对目录\n然后总结 @说明.md  \n';
  const prepared = addSubagentRequest(original);
  assert.equal(prepared, prefix + original);
  assert.equal(addSubagentRequest(prepared), prepared);
});

test('native invoke_subagent card reports tool state, not child completion', async () => {
  const render = await buildToolRenderer();
  const cases = [
    ['pending', '派发工具待执行'],
    ['in_progress', '派发工具执行中'],
    ['completed', '派发工具记录已结束 · 子任务当前状态未知'],
    ['done', '派发工具记录已结束 · 子任务当前状态未知'],
    ['failed', '派发工具失败 · 子任务当前状态未知'],
    ['error', '派发工具失败 · 子任务当前状态未知'],
    ['cancelled', '派发工具已取消 · 子任务当前状态未知'],
    ['canceled', '派发工具已取消 · 子任务当前状态未知'],
    ['unrecognized', '派发工具状态未知'],
  ];
  for (const [status, label] of cases) {
    const html = render({ ...fixtureTool, status });
    assert.match(html, /后台子代理派发请求/);
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, new RegExp(`role="status"[^>]*>${label}</p>`));
    assert.doesNotMatch(html, /派发成功|子任务已完成|<progress/);
  }
});

test('a prompt or a similar title does not mark another tool as a subagent dispatch', async () => {
  const render = await buildToolRenderer();
  const html = render({ ...fixtureTool, name: 'manage_subagents', title: 'invoke_subagent', status: 'completed' });
  assert.match(html, /manage_subagents/);
  assert.doesNotMatch(html, /后台子代理派发请求|子任务当前状态未知|role="status"/);
});

test('child transcript uses concise tool names and truthful result icons', async () => {
  const { SubagentTranscript } = await import(new URL('../client/components/SubagentPanel.tsx', import.meta.url).href);
  const render = (tool: ToolCallItem) => renderToStaticMarkup(createElement(SubagentTranscript, {
    snapshot: {
      sessionId: 'child', cwd: '/fixture', title: 'fixture', isRunning: true,
      usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
      messages: [{ id: 'a', role: 'assistant', blocks: [{ id: 'tool', kind: 'tool', tool }] }],
    },
  }));
  const cases = [
    { name: 'read_file', status: 'completed', short: 'read', icon: 'circle-check', label: '成功', durationMs: 1200 },
    { name: 'write_file', status: 'failed', short: 'write', icon: 'circle-x', label: '失败' },
    { name: 'write_file', status: 'cancelled', short: 'write', icon: 'circle-x', label: '已取消' },
    { name: 'read_file', status: 'pending', short: 'read', icon: 'circle', label: '等待执行' },
    { name: 'edit_file', status: 'in_progress', short: 'edit', icon: 'loader', label: '运行中' },
    { name: 'run_command', status: 'completed', short: 'run', icon: 'circle-check', label: '成功 · 退出码 0', rawOutput: { exit_code: 0 } },
    { name: 'run_command', status: 'completed', short: 'run', icon: 'circle-x', label: '失败 · 退出码 4', rawOutput: { exit_code: 4 } },
    { name: 'run_command', status: 'completed', short: 'run', icon: 'circle', label: '调用结束 · 退出码未知' },
    { name: 'read_file', status: 'unrecognized', short: 'read', icon: 'circle', label: '状态未知' },
  ];
  for (const item of cases) {
    const html = render({ toolCallId: 'call', title: 'docs/example.md', ...item });
    const summary = html.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? '';
    assert.match(summary, new RegExp(`title="${item.name}"[^>]*>${item.short}</span>`));
    assert.match(summary, new RegExp(`lucide-${item.icon}(?:${item.icon === 'loader' ? '[ "-]' : '[ "]'})`));
    assert.match(summary, new RegExp(item.label));
    assert.match(summary, /docs\/example\.md/);
    if ('durationMs' in item) assert.match(summary, />1s</);
    assert.doesNotMatch(summary, /lucide-terminal|工具 ·| · completed/);
  }
});
