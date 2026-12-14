import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallItem } from '../shared/protocol.js';

const { ToolCard, resolveToolCardData } = await import(new URL('../client/components/ChatArea.tsx', import.meta.url).href);
const command: ToolCallItem = {
  toolCallId: 'call-1', name: 'run_command', title: 'npm test', kind: 'execute', status: 'completed', durationMs: 3000,
};

function render(tool: ToolCallItem) {
  return renderToStaticMarkup(createElement(ToolCard, {
    sessionId: 'fixture', tool, cwd: '/fixture', clockOffsetMs: 0, onOpenFile: () => {},
  }));
}

test('run_command collapsed headers keep the result accessible without using title space', () => {
  const cases = [
    [{ exit_code: 0 }, '成功 · 退出码 0'],
    [{ exit_code: 7 }, '失败 · 退出码 7'],
    [undefined, '调用结束 · 退出码未知'],
  ] as const;
  for (const [rawOutput, label] of cases) {
    const html = render({ ...command, rawOutput });
    const hidden = `<span class="sr-only">${label}</span>`;
    const header = html.match(/<button[^>]*aria-expanded="false"[^>]*>(.*?)<\/button>/s)?.[1];
    assert.ok(header);
    assert.ok(header.includes(hidden));
    assert.doesNotMatch(html.replace(hidden, ''), /退出码/);
    assert.match(header, />run<.*>npm test<.*>3s</s);
  }
});

test('run_command shows successful exit only for a numeric zero', () => {
  const html = render({ ...command, rawOutput: { exit_code: 0, output: 'fixture output' } });
  assert.match(html, /lucide-circle-check/);
  assert.match(html, />成功 · 退出码 0</);
  assert.match(html, /title="run_command"[^>]*>run</);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /fixture output/);
});

test('run_command nonzero exits override a completed tool call', () => {
  for (const exit_code of [1, 127, -1]) {
    const html = render({ ...command, rawOutput: { exit_code } });
    assert.match(html, /lucide-circle-x/);
    assert.ok(html.includes(`>失败 · 退出码 ${exit_code}<`));
    assert.doesNotMatch(html, /lucide-circle-check|emerald|成功/);
  }
});

test('run_command missing or malformed exit codes leave completed calls neutral', () => {
  for (const rawOutput of [undefined, null, { error: 'spawn failed' }, '{"exit_code":0}', { output: 'exit_code: 0' },
    { exit_code: '0' }, { exit_code: '1' }, { exit_code: false }, { exit_code: null }, { exit_code: NaN },
    { exit_code: Infinity }, { exit_code: 1.5 }]) {
    const html = render({ ...command, rawOutput });
    assert.match(html, />调用结束 · 退出码未知</);
    assert.doesNotMatch(html, /lucide-circle-check|lucide-circle-x|emerald|成功/);
  }
});

test('run_command keeps the tool state while running or when the call fails', () => {
  for (const rawOutput of [undefined, { exit_code: 0 }, { exit_code: 23 }]) {
    const running = render({ ...command, status: 'in_progress', rawOutput });
    assert.match(running, /lucide-loader/);
    assert.doesNotMatch(running, /lucide-circle-check|lucide-circle-x/);
    for (const [status, label] of [['failed', '调用失败'], ['cancelled', '调用已取消']] as const) {
      const html = render({ ...command, status, rawOutput });
      assert.match(html, /lucide-circle-x/);
      assert.ok(html.includes(label));
      if (rawOutput) assert.ok(html.includes(`${label} · 退出码 ${rawOutput.exit_code}`));
      assert.doesNotMatch(html, /lucide-circle-check|成功 · 退出码 0/);
    }
  }
});

test('run_command lazy details update only the matching card and preserve its header metadata', () => {
  const summary = { ...command, detailOmitted: true };
  const detail = { ...command, title: 'older title', durationMs: 9000, rawOutput: { exit_code: 23 } };
  assert.match(render(resolveToolCardData(summary, null)), /退出码未知/);
  assert.match(render(resolveToolCardData(summary, { ...detail, toolCallId: 'other' })), /退出码未知/);
  const html = render(resolveToolCardData(summary, detail));
  assert.match(html, />失败 · 退出码 23</);
  assert.match(html, />npm test</);
  assert.match(html, />3s</);
  assert.doesNotMatch(html, /lucide-circle-check|older title|退出码未知/);
  const full = { ...command, rawOutput: { exit_code: 0 } };
  assert.match(render(resolveToolCardData(full, detail)), />成功 · 退出码 0</);
});

const longOutput = `fixture output\n${'x'.repeat(128 * 1024)}\nfixture tail`;

for (const [exit_code, label, icon] of [[0, '成功 · 退出码 0', 'lucide-circle-check'], [23, '失败 · 退出码 23', 'lucide-circle-x']] as const) {
  test(`run_command preserves summary exit_code ${exit_code} while showing the original lazy detail`, () => {
    const summary = { ...command, detailOmitted: true, rawOutput: { exit_code } };
    for (const rawOutput of [longOutput, undefined, { output: longOutput, exit_code: '0' }, { exit_code: 1.5 }, { exit_code: Number.MAX_SAFE_INTEGER + 1 }]) {
      const detail = { ...command, rawInput: { CommandLine: 'fixture' }, rawOutput };
      const resolved = resolveToolCardData(summary, detail);
      assert.equal(resolved.rawOutput, rawOutput);
      assert.deepEqual(resolved.rawInput, detail.rawInput);
      const html = render(resolved);
      assert.ok(html.includes(`>${label}<`));
      assert.ok(html.includes(icon));
      assert.doesNotMatch(html, /退出码未知|fixture tail/);
    }
  });
}

test('run_command prefers a valid detail exit code and leaves two invalid sources unknown', () => {
  const summary = { ...command, detailOmitted: true };
  for (const [previous, exit_code, label] of [[23, 0, '成功 · 退出码 0'], [0, 23, '失败 · 退出码 23']] as const) {
    const detail = { ...command, rawOutput: { output: longOutput, exit_code } };
    const resolved = resolveToolCardData({ ...summary, rawOutput: { exit_code: previous } }, detail);
    assert.equal(resolved.rawOutput, detail.rawOutput);
    assert.ok(render(resolved).includes(`>${label}<`));
  }
  for (const rawOutput of [undefined, { exit_code: '0' }, { exit_code: Number.MAX_SAFE_INTEGER + 1 }]) {
    const resolved = resolveToolCardData({ ...summary, rawOutput }, { ...command, rawOutput: longOutput });
    assert.equal(resolved.rawOutput, longOutput);
    assert.match(render(resolved), />调用结束 · 退出码未知</);
  }
});

test('other tools ignore exit_code even with the same execution kind', () => {
  const html = render({ ...command, name: 'other_command', rawOutput: { exit_code: 1 } });
  assert.match(html, /lucide-circle-check/);
  assert.doesNotMatch(html, /退出码/);
  const dispatch = render({ ...command, name: 'invoke_subagent', rawOutput: { exit_code: 0 } });
  assert.match(dispatch, /子任务当前状态未知/);
  assert.doesNotMatch(dispatch, /lucide-circle-check|退出码/);
});
