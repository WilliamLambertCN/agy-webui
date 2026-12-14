import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionSnapshot } from '../shared/protocol.js';

const noop = () => {};

test('generation metrics label streaming rates as estimates and compute cache hits only from known counts', async () => {
  const { formatGenerationMetrics, formatStepUsage } = await import('../client/lib/format.js');
  const usage = { streamingDurationMs: 500, outputTokens: 125, inputTokens: 200, cacheReadTokens: 1200, cacheWriteTokens: 100 };
  assert.deepEqual(formatGenerationMetrics({ ...usage, ttftMs: 15_000 }), [
    'TTFT 15.00 s', '流式 TPS 约 250.0 tok/s', '缓存读取 1,200\u00a0tokens', '缓存写入 100\u00a0tokens', '缓存命中 80.00%',
  ]);
  assert.equal(formatGenerationMetrics({ ...usage, ttftMs: 30_000 })[1], '流式 TPS 约 250.0 tok/s');
  assert.equal(formatGenerationMetrics({ inputTokens: 200, cacheReadTokens: 800 }).at(-1), '缓存命中 80.00%');
  assert.equal(formatGenerationMetrics({ inputTokens: 200, cacheReadTokens: 0 }).at(-1), '缓存命中 0.00%');
  assert.equal(formatGenerationMetrics({ inputTokens: 0, cacheReadTokens: 0 }).at(-1), '缓存命中率未知');
  assert.equal(formatGenerationMetrics({ inputTokens: 200 }).at(-1), '缓存命中率未知');
  assert.deepEqual(formatGenerationMetrics({ ttftMs: 0 }), ['TTFT 0.00 s', '缓存命中率未知']);
  assert.deepEqual(formatGenerationMetrics({ outputTokens: 20 }), ['缓存命中率未知']);
  assert.equal(formatStepUsage({
    outputTokensIncludingThoughts: 31, cliReportedCacheReadTokens: 0,
    modelCall: { metrics: { ttftMs: 3350, outputTokens: 31, streamingDurationMs: 500, cacheReadTokens: 1200 }, shared: true },
  }), 'TTFT 3.35 s · 流式 TPS 约 62.0 tok/s · 缓存读取 1,200\u00a0tokens · 缓存命中率未知 · 输出（含思考） 31\u00a0tokens · 多步骤共享一次生成');
  assert.equal(formatStepUsage({ modelCall: { metrics: { outputTokens: 20 }, shared: true } }),
    '缓存命中率未知 · 输出（含思考） 20\u00a0tokens · 多步骤共享一次生成');
  assert.equal(formatStepUsage({ cliReportedCacheReadTokens: 0, modelCall: { metrics: { ttftMs: 10 }, shared: false } }),
    'TTFT 0.01 s · 缓存命中率未知');
});

async function renderSteps() {
  const { ChatArea } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
  const firstUsage = {
    outputTokensIncludingThoughts: 16, cliReportedCacheReadTokens: 79,
    modelCall: { metrics: { ttftMs: 3350, outputTokens: 16, streamingDurationMs: 500, cacheReadTokens: 123 }, shared: false },
  };
  const tool = {
    toolCallId: 'synthetic-tool', name: 'read_file', title: 'fixture.txt', status: 'completed',
    modelCall: { metrics: { ttftMs: 750, outputTokens: 10, streamingDurationMs: 250 }, shared: true },
  };
  const thought = {
    id: 'thought', kind: 'thought' as const, text: 'SYNTHETIC-THOUGHT',
    modelCall: { metrics: { ttftMs: 440 }, shared: false },
  };
  const session: SessionSnapshot = {
    sessionId: 'fixture-session', cwd: '/fixture', title: 'fixture', isRunning: false,
    usage: null, configOptions: [], modes: null, availableCommands: [],
    pendingPermissions: [], pendingElicitations: [],
    messages: [{
      id: 'assistant', role: 'assistant', turnStatus: 'completed',
      requestMetrics: [{ outputTokens: 1234 }],
      blocks: [
        { id: 'first', kind: 'text', text: 'FIRST-STEP', stepUsage: firstUsage },
        { id: 'second', kind: 'text', text: 'SECOND-STEP', stepUsage: { outputTokensIncludingThoughts: 20, cliReportedCacheReadTokens: 0 } },
        { id: 'third', kind: 'text', text: 'THIRD-STEP', stepUsage: { outputTokensIncludingThoughts: 0 } },
        { id: 'fourth', kind: 'text', text: 'FOURTH-STEP', isTurnFinal: true },
        { id: 'tool', kind: 'tool', tool },
        thought,
      ],
    }],
  };
  return renderToStaticMarkup(createElement(ChatArea, {
    session, sessionLoading: false, loadingOlderMessages: false, clockOffsetMs: 0,
    selectedWorkspaceName: 'fixture', recentSessions: [], onFocusComposer: noop,
    onOpenSession: noop, onLoadOlderMessages: noop, onOpenFile: noop, onPreviewImage: noop,
  }));
}

test('text, tool and thought steps display only their own verified metrics', async () => {
  const html = await renderSteps();
  const [, first, second, third, fourth] = html.split(/FIRST-STEP|SECOND-STEP|THIRD-STEP|FOURTH-STEP/);
  assert.match(first, /输出（含思考） 16\s+tokens/);
  assert.match(first, /TTFT 3\.35 s/);
  assert.match(first, /流式 TPS 约 32\.0 tok\/s/);
  assert.match(first, /缓存读取 123\s+tokens/);
  assert.doesNotMatch(first, /CLI 缓存读取 79\s+tokens|输出（含思考） 20\s+tokens|1,234 tokens/);
  assert.match(second, /输出（含思考） 20\s+tokens/);
  assert.match(second, /CLI 缓存读取 0\s+tokens/);
  assert.doesNotMatch(second, /TTFT 3\.35 s|流式 TPS 约 32\.0 tok\/s|缓存读取 123\s+tokens/);
  assert.match(third, /输出（含思考） 0\s+tokens/);
  assert.doesNotMatch(third, /CLI 缓存读取/);
  assert.match(fourth, /本段模型统计不可用/);
  assert.match(fourth, /ACP 请求/);
  assert.match(html, /data-generation-stats[^>]*>TTFT 0\.75 s[^<]*流式 TPS 约 40\.0 tok\/s[^<]*多步骤共享一次生成/);
  assert.match(html, /data-generation-stats[^>]*>TTFT 0\.44 s/);
});
