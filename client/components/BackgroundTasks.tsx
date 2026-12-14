import React from 'react';
import { CheckCircle2, ChevronDown, Circle, Loader2, Terminal, XCircle } from 'lucide-react';
import type { BackgroundCommandTask } from '@shared/background-task';
import { formatFullLocalTime } from '../lib/format';

type TaskListProps = { tasks: BackgroundCommandTask[] | null };
const disclosure = 'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 text-xs hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--okw-accent,#6366f1)] [&::-webkit-details-marker]:hidden';
const muted = 'text-[var(--color-text-muted,#64748b)]';

export function BackgroundTaskCount({ tasks }: TaskListProps) {
  const count = tasks?.filter(task => task.status === 'running').length;
  return (
    <span aria-live="polite" aria-atomic="true" data-running-count={count ?? 'unavailable'}>
      {count === undefined ? <><span className="sr-only">任务列表不可用</span><span aria-hidden="true">—</span></> : (
        <><span className="sr-only sm:not-sr-only">运行中 </span>{count}</>
      )}
    </span>
  );
}

function taskState(task: BackgroundCommandTask) {
  if (task.status === 'running') return { label: '运行中', Icon: Loader2, color: 'animate-spin text-sky-500 motion-reduce:animate-none' };
  if (task.status === 'unknown') return { label: '状态未知', Icon: Circle, color: muted };
  if (task.exitCode === undefined) return { label: '已结束', Icon: Circle, color: muted, result: '退出码未知' };
  if (task.exitCode === 0) return { label: '已结束', Icon: CheckCircle2, color: 'text-emerald-500', result: '成功 · 退出码 0' };
  return { label: '已结束', Icon: XCircle, color: 'text-rose-500', result: `失败 · 退出码 ${task.exitCode}` };
}

function TaskDetails({ task }: { task: BackgroundCommandTask }) {
  return (
    <details className="group/command">
      <summary className={disclosure}>
        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
        命令与详情
        <ChevronDown className="ml-auto h-3.5 w-3.5 opacity-60 group-open/command:rotate-180" aria-hidden="true" />
      </summary>
      <div className="space-y-2 px-2.5 pb-2.5 [overflow-wrap:anywhere]">
        <pre className="max-w-full whitespace-pre-wrap rounded-lg bg-slate-950 p-2.5 text-xs leading-relaxed text-slate-100"><code>{task.command}</code></pre>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-[11px] leading-relaxed">
          <dt className={muted}>守护进程</dt><dd>{task.isDaemon ? '是' : '否'}</dd>
          <dt className={muted}>任务 ID</dt><dd className="font-mono">{task.taskId}</dd>
          <dt className={muted}>调用 ID</dt><dd className="font-mono">{task.toolCallId}</dd>
        </dl>
      </div>
    </details>
  );
}

function TaskRow({ task }: { task: BackgroundCommandTask }) {
  const { label, Icon, color, result } = taskState(task);
  return (
    <details data-task-id={task.taskId} className="okw-glass-card group/task rounded-lg border">
      <summary className={`${disclosure} py-2`}>
        <Icon className={`h-3.5 w-3.5 shrink-0 ${color}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="line-clamp-1 font-medium group-open/task:line-clamp-none">{task.summary ?? task.command}</span>
          <span className={`mt-0.5 block text-[11px] ${muted}`}>
            <span className="font-mono">{task.taskId.slice(task.sessionId.length + 1)}</span>
            {' · '}{result ?? (task.isDaemon ? '守护进程' : '后台命令')}
          </span>
        </span>
        <span className="shrink-0">{label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60 group-open/task:rotate-180" aria-hidden="true" />
      </summary>
      <div className={`space-y-1 border-t border-[var(--color-line,rgba(148,163,184,0.2))] px-2.5 pt-2 text-xs tabular-nums ${muted}`}>
        {task.status === 'unknown' && <p>无法确认该任务是否仍在运行。</p>}
        <p>开始：{formatFullLocalTime(new Date(task.startedAt).toISOString())}</p>
        {task.finishedAt !== undefined && <p>结束：{formatFullLocalTime(new Date(task.finishedAt).toISOString())}</p>}
      </div>
      <TaskDetails task={task} />
    </details>
  );
}

export function BackgroundTaskList({ tasks }: TaskListProps) {
  if (!tasks) return <p className={`text-xs ${muted}`}>当前 AGY 不支持后台任务，或暂时无法读取任务列表。</p>;
  if (!tasks.length) return <p className={`text-xs ${muted}`}>暂无后台命令任务。</p>;
  return (
    <div className="space-y-2">
      <p className={`text-xs ${muted}`}>仅统计已确认运行中的后台任务。</p>
      {tasks.map(task => <TaskRow key={task.taskId} task={task} />)}
    </div>
  );
}
