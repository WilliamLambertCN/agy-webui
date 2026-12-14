import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { summarizeSessionActivity } from '../client/lib/sessionActivity.js';
import { applyDeltaToSnapshot, markBackgroundTasksUnknown } from '../client/lib/session-delta.js';
import type { BackgroundCommandTask } from '../shared/background-task.js';
import type { SessionSnapshot } from '../shared/protocol.js';

const started = '2026-12-01T08:00:00.000Z';
const reported = '2026-12-01T08:00:01.000Z';
const nextPrompt = '2026-12-01T08:00:02.000Z';

function fixture(): SessionSnapshot {
  return {
    sessionId: 'fixture-session', cwd: '/fixture', title: 'fixture', isRunning: true, turnStartedAt: started,
    usage: null, configOptions: [], modes: null, availableCommands: [],
    pendingPermissions: [], pendingElicitations: [], hasMoreMessages: true,
    messages: [
      { id: 'user', role: 'user', timestamp: started, timingSource: 'live', blocks: [{ id: 'u1', kind: 'text', text: 'test' }] },
      { id: 'assistant', role: 'assistant', timestamp: reported, timingSource: 'live', blocks: [
        { id: 'cmd', kind: 'tool', tool: { toolCallId: 'cmd', name: 'run_command', title: 'npm test', status: 'completed', rawInput: { command: 'npm test' } } },
        { id: 'agent', kind: 'tool', tool: { toolCallId: 'agent', name: 'invoke_subagent', title: '检查目录', status: 'completed' } },
        { id: 'other', kind: 'tool', tool: { toolCallId: 'other', name: 'read_file', title: 'invoke_subagent', status: 'completed' } },
        { id: 'plan', kind: 'plan', entries: [
          { content: '准备测试', status: 'completed' },
          { content: '运行验证', status: 'in_progress', priority: 'high' },
        ] },
      ] },
    ],
  };
}

test('activity summaries exclude synchronous commands but retain dispatches and the latest reported plan', () => {
  const session = fixture();
  const initial = summarizeSessionActivity(session);
  assert.equal(initial.commands, null);
  assert.deepEqual(initial.dispatches.map((tool) => tool.toolCallId), ['agent']);
  assert.equal(initial.completed, 1);
  assert.equal(initial.plan.length, 2);
  assert.equal(initial.hasMoreMessages, true);

  const updated = applyDeltaToSnapshot(session, {
    kind: 'plan_update', messageId: 'assistant', entries: [{ content: '已结束', status: 'done' }],
  });
  assert.equal(summarizeSessionActivity(updated).completed, 1);
  assert.equal(summarizeSessionActivity(updated).plan[0].content, '已结束');
  assert.equal(initial.plan.length, 2);
});

async function renderActivity(session: SessionSnapshot) {
  const { SessionActivity } = await import(new URL('../client/components/SessionActivity.tsx', import.meta.url).href);
  return renderToStaticMarkup(createElement(SessionActivity, { session, clockOffsetMs: 0, onOpenFile: () => {} }));
}

test('activity disclosures show honest provenance and inspectable plan steps', async () => {
  const html = await renderActivity(fixture());
  assert.match(html, /本轮上报的计划/);
  assert.match(html, /后台 Bash/);
  assert.match(html, /后台 Agent/);
  assert.match(html, /当前进度/);
  assert.match(html, /1\/2/);
  assert.match(html, /当前 AGY 不支持后台任务，或暂时无法读取任务列表/);
  assert.doesNotMatch(html, /npm test/);
  assert.match(html, /仅显示子代理派发记录/);
  assert.match(html, /子任务当前状态未知/);
  assert.match(html, /仅显示已加载的会话记录/);
  assert.match(html, /运行验证/);
  assert.match(html, /状态：进行中 · 优先级：high/);
  assert.doesNotMatch(html, /子任务已完成|后台任务已完成/);
});

function task(n: number, fields: Partial<BackgroundCommandTask> = {}): BackgroundCommandTask {
  return {
    sessionId: 'fixture-session', taskId: `fixture-session/task-${n}`,
    toolCallId: `94b222fa-6bb2-43b4-b30d-${String(n).padStart(12, '0')}`,
    command: `node watch.mjs --port ${5000 + n}`, summary: `监听端口 ${5000 + n}`,
    isDaemon: true, startedAt: Date.parse(started), nativeStatus: 2, status: 'running', ...fields,
  };
}

test('background task replacements distinguish an unsupported read from a supported empty list', async () => {
  const session = fixture();
  const updated = applyDeltaToSnapshot(session, { kind: 'background_tasks_update', backgroundTasks: [task(2)] });
  assert.deepEqual(summarizeSessionActivity(updated).commands, [task(2)]);
  assert.equal(updated.messages, session.messages);
  assert.equal(session.backgroundTasks, undefined);
  const empty = applyDeltaToSnapshot(updated, { kind: 'background_tasks_update', backgroundTasks: [] });
  assert.deepEqual(summarizeSessionActivity(empty).commands, []);
  const emptyHtml = await renderActivity(empty);
  assert.match(emptyHtml, /data-running-count="0"/);
  assert.match(emptyHtml, /暂无后台命令任务/);
  assert.doesNotMatch(emptyHtml, /当前 AGY 不支持|监听端口|npm test/);
  const unavailable = applyDeltaToSnapshot(updated, { kind: 'background_tasks_update', backgroundTasks: null });
  assert.equal(unavailable.backgroundTasks, null);
  for (const snapshot of [session, unavailable]) {
    assert.equal(summarizeSessionActivity(snapshot).commands, null);
    const html = await renderActivity(snapshot);
    assert.match(html, /data-running-count="unavailable"/);
    assert.match(html, /当前 AGY 不支持后台任务，或暂时无法读取任务列表/);
    assert.doesNotMatch(html, /暂无后台命令任务|监听端口|npm test/);
  }
});

test('only unambiguous native task IDs belonging to the snapshot can appear in Bash', async () => {
  const session = { ...fixture(), backgroundTasks: [
    task(8, { sessionId: 'another-session' }), task(7, { taskId: 'another-session/task-7' }),
    task(6, { taskId: 'cmd' }), task(5, { taskId: '' }), task(4, { taskId: 'fixture-session/task-04' }),
    task(3), task(9, { taskId: 'fixture-session/task-3' }), task(2),
  ] };
  assert.deepEqual(summarizeSessionActivity(session).commands, [task(2)]);
  const html = await renderActivity(session);
  assert.match(html, /data-running-count="1"/);
  assert.match(html, /data-task-id="fixture-session\/task-2"/);
  assert.doesNotMatch(html, /npm test|监听端口 500[3-9]/);
});

test('tool statuses and turn completion never create, terminate or supply exit codes to native tasks', async () => {
  let session: SessionSnapshot = { ...fixture(), backgroundTasks: [] };
  for (const status of ['in_progress', 'completed', 'failed'] as const) {
    session = applyDeltaToSnapshot(session, { kind: 'tool_upsert', messageId: 'assistant', tool: {
      toolCallId: task(2).toolCallId, name: 'run_command', title: 'npm test', status, rawOutput: { exit_code: 1 },
    } });
    assert.deepEqual(summarizeSessionActivity(session).commands, []);
  }
  const updated = applyDeltaToSnapshot(session, { kind: 'background_tasks_update', backgroundTasks: [task(2)] });
  const idle = applyDeltaToSnapshot(updated, { kind: 'running_state', isRunning: false });
  assert.deepEqual(idle.backgroundTasks, [task(2)]);
  const html = await renderActivity(idle);
  assert.match(html, /data-running-count="1"/);
  assert.match(html, /守护进程/);
  assert.doesNotMatch(html, /npm test|退出码/);
});

test('disconnect discards only live evidence and only new task data restores it', async () => {
  const historical = task(1, { status: 'unknown' });
  const finished = task(0, { status: 'finished', nativeStatus: 3, finishedAt: Date.parse(reported), exitCode: 1 });
  const session = { ...fixture(), backgroundTasks: [task(2), historical, finished] };
  const offline = markBackgroundTasksUnknown(session);
  assert.ok(offline);
  assert.equal(session.backgroundTasks[0].status, 'running');
  assert.deepEqual(offline.backgroundTasks, [task(2, { status: 'unknown' }), historical, finished]);
  assert.equal(markBackgroundTasksUnknown(offline), offline);
  assert.equal(markBackgroundTasksUnknown(null), null);
  for (const backgroundTasks of [undefined, null, []]) {
    const cached = { ...fixture(), backgroundTasks };
    assert.equal(markBackgroundTasksUnknown(cached), cached);
  }
  const stale = applyDeltaToSnapshot(offline, { kind: 'running_state', isRunning: true });
  const html = await renderActivity(stale);
  assert.match(html, /data-running-count="0"/);
  assert.equal(html.match(/状态未知<\/span>/g)?.length, 2);
  assert.match(html, /失败 · 退出码 1/);
  const fresh = applyDeltaToSnapshot(stale, { kind: 'background_tasks_update', backgroundTasks: [task(2)] });
  assert.match(await renderActivity(fresh), /data-running-count="1"/);
});

test('Bash exposes the command and identifiers independently of paged chat history', async () => {
  const native = task(2, { command: 'node watch.mjs --name "<test>"\nnode check.mjs' });
  const html = await renderActivity({ ...fixture(), messages: [], backgroundTasks: [native, task(1, { status: 'unknown' })] });
  assert.match(html, /data-running-count="1"/);
  assert.match(html, /状态未知/);
  assert.match(html, /无法确认该任务是否仍在运行/);
  assert.match(html, /监听端口 5002/);
  assert.match(html, /<details data-task-id="fixture-session\/task-2"[^>]*><summary[^>]*>.*?<details[^>]*><summary[^>]*>.*?命令与详情/s);
  assert.match(html, /<code>node watch.mjs --name &quot;&lt;test&gt;&quot;\nnode check.mjs<\/code>/);
  assert.ok(html.includes(`>${native.taskId}<`));
  assert.ok(html.includes(`>${native.toolCallId}<`));
  assert.match(html, /开始：/);
  assert.doesNotMatch(html, /结束：|退出码/);
});

test('a finished task reports success, failure or a missing exit code from the native row only', async () => {
  const running = { ...fixture(), backgroundTasks: [task(2)] };
  for (const [exitCode, result] of [[0, '成功 · 退出码 0'], [7, '失败 · 退出码 7'], [undefined, '退出码未知']] as const) {
    const finished = task(2, { status: 'finished', nativeStatus: 3, finishedAt: Date.parse(reported), exitCode });
    const session = applyDeltaToSnapshot(running, { kind: 'background_tasks_update', backgroundTasks: [finished] });
    const html = await renderActivity(session);
    assert.match(html, /data-running-count="0"/);
    assert.match(html, /已结束/);
    assert.match(html, /结束：/);
    assert.ok(html.includes(result));
    if (exitCode === undefined) assert.doesNotMatch(html, /成功|失败|退出码 \d/);
    else assert.doesNotMatch(html, /退出码未知/);
    assert.equal(running.backgroundTasks[0].status, 'running');
  }
});

function appendPrompt(session: SessionSnapshot, turnStartedAt: string) {
  const appended = applyDeltaToSnapshot(session, {
    kind: 'message_append', message: { id: 'second', role: 'user', timestamp: nextPrompt, timingSource: 'live', blocks: [] },
  });
  return applyDeltaToSnapshot(appended, { kind: 'running_state', isRunning: true, turnStartedAt });
}

test('a new turn hides the previous plan and counts only its own reported steps', async () => {
  const session = appendPrompt(fixture(), nextPrompt);
  const waiting = summarizeSessionActivity(session);
  assert.equal(waiting.planState, 'unreported');
  assert.deepEqual(waiting.plan, []);
  assert.equal(waiting.completed, 0);
  assert.equal(waiting.commands, null);
  assert.equal(waiting.dispatches.length, 1);
  const html = await renderActivity(session);
  assert.match(html, /本轮未上报计划/);
  assert.doesNotMatch(html, /准备测试|运行验证|1\/2|0\/0/);

  const reply = applyDeltaToSnapshot(session, {
    kind: 'message_append', message: { id: 'reply', role: 'assistant', timestamp: nextPrompt, timingSource: 'live', blocks: [] },
  });
  const updated = applyDeltaToSnapshot(reply, {
    kind: 'plan_update', messageId: 'reply', entries: [{ content: '新任务', status: 'pending' }],
  });
  const current = summarizeSessionActivity(updated);
  assert.equal(current.planState, 'current');
  assert.equal(current.completed, 0);
  assert.deepEqual(current.plan, [{ content: '新任务', status: 'pending' }]);
  const cleared = applyDeltaToSnapshot(updated, { kind: 'plan_update', messageId: 'reply', entries: [] });
  assert.deepEqual(summarizeSessionActivity(cleared).plan, []);
});

test('steering retains the current plan even before another assistant replies', () => {
  const session = appendPrompt(fixture(), started);
  const activity = summarizeSessionActivity(session);
  assert.equal(activity.planState, 'current');
  assert.equal(activity.completed, 1);
  assert.equal(activity.plan.length, 2);
});

test('idle sessions label the last reported plan as historical', async () => {
  const idle = applyDeltaToSnapshot(fixture(), { kind: 'running_state', isRunning: false });
  assert.equal(summarizeSessionActivity(idle).planState, 'latest');
  const html = await renderActivity(idle);
  assert.match(html, /最近计划/);
  assert.match(html, /最近一次上报的计划/);
  assert.match(html, /运行验证/);
  assert.doesNotMatch(html, /当前进度/);
});

test('missing, invalid or historical timing never promotes a plan to current', async () => {
  const session = fixture();
  for (const turnStartedAt of [undefined, null, 'invalid']) {
    assert.equal(summarizeSessionActivity({ ...session, turnStartedAt }).planState, 'unknown');
  }
  for (const timestamp of [undefined, 'invalid']) {
    const activity = summarizeSessionActivity({ ...session, messages: [{ ...session.messages[1], timestamp }] });
    assert.equal(activity.planState, 'unknown');
    assert.deepEqual(activity.plan, []);
  }
  session.messages[1].timingSource = 'cache';
  const html = await renderActivity(session);
  assert.match(html, /无法确认本轮计划/);
  assert.doesNotMatch(html, /运行验证|1\/2|本轮未上报计划/);
});

test('a terminal assistant after a plan also invalidates that earlier plan', () => {
  const session = appendPrompt(fixture(), started);
  session.messages.push({ id: 'finished', role: 'assistant', turnStatus: 'cancelled', blocks: [] });
  assert.equal(summarizeSessionActivity(session).planState, 'unknown');
  assert.deepEqual(summarizeSessionActivity(session).plan, []);
});

test('paged history distinguishes a missing boundary from a timed plan or the opening prompt', () => {
  const session = fixture();
  const [prompt, reply] = session.messages;
  assert.equal(summarizeSessionActivity({ ...session, messages: [reply] }).planState, 'current');
  assert.equal(summarizeSessionActivity({ ...session, messages: [reply], turnStartedAt: nextPrompt }).planState, 'unreported');
  assert.equal(summarizeSessionActivity({ ...session, messages: [prompt] }).planState, 'unreported');
  const tail = { ...session, messages: [{ ...prompt, timestamp: nextPrompt }] };
  assert.equal(summarizeSessionActivity(tail).planState, 'unknown');
  assert.equal(summarizeSessionActivity({ ...tail, hasMoreMessages: false }).planState, 'unreported');
});
