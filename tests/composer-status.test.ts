import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('context ring exposes the measured usage and leaves unknown usage unset', async () => {
  const { ComposerContextUsage } = await import(new URL('../client/components/ComposerStatus.tsx', import.meta.url).href);
  const known = renderToStaticMarkup(createElement(ComposerContextUsage, {
    usage: { used: 208_000, size: 313_000, percentage: 66.5 },
  }));
  assert.match(known, /aria-label="上下文使用率"/);
  assert.match(known, /value="66\.5"/);
  assert.match(known, /使用 208K \/ 313K tokens（66\.5%）/);
  assert.match(known, />67%<\/span>/);
  assert.match(known, /aria-expanded="false"/);

  const overLimit = renderToStaticMarkup(createElement(ComposerContextUsage, {
    usage: { used: 105_000, size: 100_000, percentage: 105 },
  }));
  assert.match(overLimit, /value="100"/);
  assert.match(overLimit, />105%<\/span>/);
  assert.match(overLimit, /使用 105K \/ 100K tokens（105%）/);

  const unknown = renderToStaticMarkup(createElement(ComposerContextUsage, { usage: null }));
  assert.doesNotMatch(unknown, /<progress/);
  assert.match(unknown, /上下文用量暂不可用/);
  assert.match(unknown, />—<\/span>/);
});

test('compaction card distinguishes the next request from immediate post-compaction usage', async () => {
  const { CompactionCard } = await import(new URL('../client/components/CompactionCard.tsx', import.meta.url).href);
  const waiting = renderToStaticMarkup(createElement(CompactionCard, { entry: { tokensBefore: 100_000 } }));
  assert.match(waiting, /压缩后用量待更新/);
  assert.doesNotMatch(waiting, /data-compaction-saved/);
  const measured = renderToStaticMarkup(createElement(CompactionCard, { entry: { tokensBefore: 100_000, tokensAfter: 10_000 } }));
  assert.match(measured, /100k → 10k tokens/);
  assert.match(measured, /（下一次请求）/);
  assert.match(measured, /约 −90k/);
  assert.match(measured, /包含缓存和新消息，并非压缩完成瞬间的精确长度/);
});

test('context ring and compaction card label estimates until the next measured request', async () => {
  const { ComposerContextUsage } = await import(new URL('../client/components/ComposerStatus.tsx', import.meta.url).href);
  const { CompactionCard } = await import(new URL('../client/components/CompactionCard.tsx', import.meta.url).href);
  const usage = { estimated: true, used: 12_500, size: 100_000, percentage: 12.5 };
  const ring = renderToStaticMarkup(createElement(ComposerContextUsage, { usage }));
  assert.match(ring, />≈13%<\/span>/);
  assert.match(ring, /aria-label="查看上下文用量 ≈13%"/);
  assert.match(ring, /aria-valuetext="约 12\.5K \/ 100K tokens（12\.5%）\s*压缩后估算，下一次请求更新"/);
  assert.match(ring, /role="tooltip"[^>]*>[\s\S]*压缩后估算，下一次请求更新/);
  const entry = { tokensBefore: 100_000, tokensAfter: usage.used, estimated: true, trigger: 'auto' };
  const card = renderToStaticMarkup(createElement(CompactionCard, { entry }));
  assert.match(card, /已自动压缩上下文/);
  assert.match(card, /100k → 约 12\.5k tokens/);
  assert.match(card, /压缩后估算，下一次请求更新/);
  assert.match(card, /约 −87\.5k/);
  assert.doesNotMatch(card, /（下一次请求）|第一次实际模型请求的输入/);
  const measured = renderToStaticMarkup(createElement(CompactionCard, { entry: { tokensAfter: 12500 } }));
  assert.doesNotMatch(measured, /压缩后估算|约|data-compaction-saved/);
  assert.match(measured, /压缩后 12\.5k tokens/);
});

test('compaction appears after the conversation with a Gemini mark and only describes a send when one is pending', async () => {
  const { ChatArea } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
  const noop = () => {};
  const render = (compacting: boolean, sending: boolean) => renderToStaticMarkup(createElement(ChatArea, {
    session: {
      sessionId: 'fixture', cwd: '/fixture', title: 'fixture', isRunning: true,
      usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
      messages: [{ id: 'user-1', role: 'user', blocks: [{ id: 'user-text', kind: 'text', text: '示例消息' }] }],
    },
    compacting, sending, sessionLoading: false, loadingOlderMessages: false,
    clockOffsetMs: 0, selectedWorkspaceName: 'fixture', recentSessions: [],
    onFocusComposer: noop, onOpenSession: noop, onLoadOlderMessages: noop, onOpenFile: noop, onPreviewImage: noop,
  }));
  const idle = render(false, false);
  assert.doesNotMatch(idle, /data-compaction-status/);
  assert.match(idle, /Agent 正在执行中/);
  const compacting = render(true, false);
  assert.match(compacting, /agy-chat-scroll[\s\S]*data-message-id="user-1"[\s\S]*role="status" data-compaction-status/);
  assert.match(compacting, /<progress aria-label="正在压缩上下文"[^>]*><\/progress>/);
  assert.match(compacting, /<svg data-gemini-mark/);
  assert.match(compacting, /正在压缩上下文…/);
  assert.doesNotMatch(compacting, /消息将在压缩完成后发送|Agent 正在执行中/);
  assert.match(render(true, true), /消息将在压缩完成后发送/);
});
