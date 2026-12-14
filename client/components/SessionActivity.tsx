import React, { useEffect, useId, useMemo, useRef } from 'react';
import { ChevronDown, Circle, CheckCircle2, ListChecks, Loader2, Terminal, Workflow } from 'lucide-react';
import type { FilePreviewRequest, PlanEntry, SessionSnapshot, ToolCallItem } from '@shared/protocol';
import { summarizeSessionActivity } from '../lib/sessionActivity';
import { BackgroundTaskCount, BackgroundTaskList } from './BackgroundTasks';
import { ToolCard } from './ChatArea';
import { SubagentPanel, SubagentCount } from './SubagentPanel';

function closeActivityGroups(root: HTMLDivElement, except?: HTMLDetailsElement): void {
  for (const child of root.children) {
    if (child instanceof HTMLDetailsElement && child !== except) child.open = false;
  }
}

function ActivityGroup({ group, label, count, icon, children, fitViewport }: {
  group: string;
  label: string;
  count: React.ReactNode;
  icon: React.ReactNode;
  children: React.ReactNode;
  fitViewport?: boolean;
}) {
  const handleToggle = (event: React.SyntheticEvent<HTMLDetailsElement>) => {
    const target = event.currentTarget;
    if (target !== event.target || !target.open) return;
    if (target.parentElement instanceof HTMLDivElement) closeActivityGroups(target.parentElement, target);
    if (fitViewport) {
      const panel = target.querySelector('section');
      const reserved = window.innerHeight - target.getBoundingClientRect().top + 16;
      if (panel) panel.style.maxBlockSize = `min(28rem, 60dvh, 100dvh - ${reserved}px)`;
    }
  };
  return (
    <details name={group} className="group" onToggle={handleToggle}>
      <summary className="okw-pill flex min-h-11 cursor-pointer list-none items-center gap-0.5 rounded-lg border px-1.5 text-[10px] font-medium transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--okw-accent,#6366f1)] min-[360px]:text-[11px] sm:min-h-8 sm:gap-1 sm:px-2 [&::-webkit-details-marker]:hidden">
        {icon}
        <span>{label}</span>
        <span className="text-[var(--color-text-muted,#64748b)]">{count}</span>
        <ChevronDown className="h-3 w-3 opacity-60 transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
      </summary>
      <section aria-label={label} className="okw-menu agy-activity-panel absolute inset-x-0 bottom-full z-40 mb-2 overflow-y-auto rounded-xl border p-3 shadow-xl">
        {children}
      </section>
    </details>
  );
}

function ActivityRecords({ tools, session, clockOffsetMs, onOpenFile }: {
  tools: ToolCallItem[];
  session: SessionSnapshot;
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}) {
  if (tools.length === 0) return <p className="text-xs text-[var(--color-text-muted,#64748b)]">暂无已加载的记录。</p>;
  return (
    <div className="space-y-2">
      {tools.map((tool) => (
        <ToolCard key={tool.toolCallId} sessionId={session.sessionId} tool={tool} cwd={session.cwd} clockOffsetMs={clockOffsetMs} onOpenFile={onOpenFile} />
      ))}
    </div>
  );
}

function planStatus(status: string): string {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'done': return '已完成';
    case 'in_progress': return '进行中';
    case 'pending': return '待处理';
    case 'cancelled':
    case 'canceled': return '已取消';
    default: return status || '未知';
  }
}

function PlanStep({ entry }: { entry: PlanEntry }) {
  const status = entry.status.toLowerCase();
  const icon = ['completed', 'done'].includes(status)
    ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
    : status === 'in_progress'
      ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-500 motion-reduce:animate-none" aria-hidden="true" />
      : <Circle className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />;
  return (
    <details className="rounded-lg border border-[var(--color-line,rgba(148,163,184,0.2))]">
      <summary className="flex min-h-11 cursor-pointer list-none items-start gap-2 px-2.5 py-2 text-xs sm:min-h-8 [&::-webkit-details-marker]:hidden">
        {icon}
        <span className="min-w-0 flex-1 break-words">{entry.content}</span>
        <span className="shrink-0 text-[var(--color-text-muted,#64748b)]">{planStatus(entry.status)}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </summary>
      <div className="border-t border-[var(--color-line,rgba(148,163,184,0.2))] px-2.5 py-2 text-xs text-[var(--color-text-muted,#64748b)]">
        状态：{planStatus(entry.status)}{entry.priority ? ` · 优先级：${entry.priority}` : ''}
      </div>
    </details>
  );
}

const planDisplay = {
  current: { label: '当前进度', empty: '暂无', note: '本轮上报的计划。' },
  latest: { label: '最近计划', empty: '暂无', note: '最近一次上报的计划，步骤状态以上报时为准。' },
  unreported: { label: '计划', empty: '未上报', note: '本轮未上报计划。' },
  unknown: { label: '当前进度', empty: '未知', note: '现有记录不足，无法确认本轮计划。' },
};

export function SessionActivity({ session, clockOffsetMs, onOpenFile }: {
  session: SessionSnapshot;
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const group = useId();
  const pendingChild = session.pendingPermissions.filter(p => p.rootSessionId).at(-1)?.requestId;
  useEffect(() => {
    const root = rootRef.current;
    if (pendingChild && root) closeActivityGroups(root);
  }, [pendingChild]);
  const activity = useMemo(() => summarizeSessionActivity(session), [session]);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && !root.contains(event.target as Node)) closeActivityGroups(root);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const root = rootRef.current;
      const open = root?.querySelector<HTMLDetailsElement>(':scope > details[open]');
      if (event.key !== 'Escape' || !root || !open) return;
      closeActivityGroups(root);
      open.querySelector<HTMLElement>('summary')?.focus();
      event.stopPropagation();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);
  const recordProps = { session, clockOffsetMs, onOpenFile };
  const display = planDisplay[activity.planState];
  const planCount = activity.plan.length ? `${activity.completed}/${activity.plan.length}` : display.empty;
  const emptyPlan = !activity.plan.length && (activity.planState === 'latest' || activity.planState === 'current');
  const historyNote = activity.hasMoreMessages && <p className="mt-2 text-[11px] text-[var(--color-text-muted,#64748b)]">仅显示已加载的会话记录。</p>;
  return (
    <div ref={rootRef} className="agy-activity-bar relative mb-2 flex flex-wrap items-center gap-1.5">
      <ActivityGroup group={group} fitViewport label="后台 Bash" count={<BackgroundTaskCount tasks={activity.commands} />} icon={<Terminal className="h-3 w-3 max-[359px]:hidden" aria-hidden="true" />}>
        <BackgroundTaskList tasks={activity.commands} />
      </ActivityGroup>
      <ActivityGroup group={group} label="后台 Agent" count={<SubagentCount rows={session.subagents} />} icon={<Workflow className="h-3 w-3 max-[359px]:hidden" aria-hidden="true" />}>
        <SubagentPanel key={session.sessionId} rootId={session.sessionId} rows={session.subagents} dispatches={activity.dispatches.length}>
          <ActivityRecords {...recordProps} tools={activity.dispatches} />
          {historyNote}
        </SubagentPanel>
      </ActivityGroup>
      <ActivityGroup
        group={group}
        label={display.label}
        count={planCount}
        icon={<ListChecks className={activity.plan.length ? 'h-3 w-3 max-[359px]:hidden' : 'h-3 w-3 max-[389px]:hidden'} aria-hidden="true" />}
      >
        <p className="mb-2 text-xs text-[var(--color-text-muted,#64748b)]">{emptyPlan ? '暂无已加载的计划步骤。' : display.note}</p>
        {activity.plan.length > 0 && (
          <div className="space-y-2">{activity.plan.map((entry, index) => <PlanStep key={index} entry={entry} />)}</div>
        )}
        {historyNote}
      </ActivityGroup>
    </div>
  );
}
