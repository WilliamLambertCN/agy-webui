import React, { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Bot, CheckCircle2, ChevronRight, Circle, CircleAlert, CircleHelp, CircleStop, Loader2, OctagonX, X, XCircle } from 'lucide-react';
import type { ChatBlock, ChatMessage, SessionSnapshot, SubagentObservation, ToolCallItem } from '@shared/protocol';
import { SubagentContext, type SubagentContent, type SubagentDetail, type SubagentFeed } from '../lib/subagent-feed';
import { modelCallOutputTps, type ModelCallStepMetric } from '@shared/model-call-history';
import { formatDuration, formatStepUsage } from '../lib/format';
import { formatToolDisplayName } from '../lib/toolDisplayName';
import { SubagentComposer } from './SubagentComposer';

type Row = SubagentObservation;
const muted = 'text-[var(--color-text-muted,#64748b)]';
const button = 'cursor-pointer rounded-lg hover:bg-[var(--color-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--okw-accent,#6366f1)]';
const reasons: Record<NonNullable<Row['terminationReason']>, string> = {
  NO_TOOL_CALL: '未再调用工具',
  MAX_INVOCATIONS: '达到调用次数上限',
  MAX_FORCED_INVOCATIONS: '达到强制调用次数上限',
  MAX_TOKEN_BUDGET_EXCEEDED: '已用尽令牌预算',
  ERROR: '执行出错',
  USER_CANCELED: '用户取消',
  TERMINAL_STEP_TYPE: '到达终止步骤',
  TERMINAL_CUSTOM_HOOK: '由自定义钩子终止',
  INJECTED_RESPONSE: '收到注入响应',
};
const statuses = {
  started: { label: '已启动', icon: Loader2, color: 'text-sky-500 motion-safe:animate-spin' },
  active: { label: '运行中', icon: Loader2, color: 'text-sky-500 motion-safe:animate-spin' },
  stopped: { label: '已停止', icon: CircleStop, color: muted },
  unknown: { label: '状态未知', icon: CircleHelp, color: muted },
  USER_CANCELED: { label: '已取消', icon: OctagonX, color: 'text-amber-500' },
  ERROR: { label: '出错', icon: CircleAlert, color: 'text-rose-500' },
};
const alwaysOnline = () => true;
const noListener = () => () => {};

function useOnline() {
  const feed = useContext(SubagentContext);
  return useSyncExternalStore(feed?.listen ?? noListener, feed?.online ?? alwaysOnline, alwaysOnline);
}

function statusInfo(row: Row, online: boolean) {
  if (row.status !== 'stopped') return statuses[online ? row.status : 'unknown'];
  if (row.terminationReason === 'USER_CANCELED' || row.terminationReason === 'ERROR') return statuses[row.terminationReason];
  return statuses.stopped;
}

function AgentStatus({ row, online }: { row: Row; online: boolean }) {
  const { label, icon: Icon, color } = statusInfo(row, online);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs">
      <Icon className={`h-3.5 w-3.5 ${color}`} aria-hidden="true" />{label}
    </span>
  );
}

function StopReason({ row }: { row: Row }) {
  if (row.status !== 'stopped') return null;
  return <span title={row.terminationReason}>本轮停止：{row.terminationReason ? reasons[row.terminationReason] : '原因未知'}{row.fullyIdle === false && '，仍有活动'}</span>;
}

export function SubagentCount({ rows = [] }: { rows?: Row[] }) {
  const online = useOnline();
  const running = rows.filter(row => row.status === 'active' || row.status === 'started').length;
  return <>{rows.length}{online && running > 0 && <span className="hidden sm:inline"> · {running} 运行中</span>}</>;
}

function AgentList({ rows, select, online }: { rows: Row[]; select: (id: string) => void; online: boolean }) {
  const sorted = [...rows].sort((a, b) => (b.startedAt ?? b.observedAt) - (a.startedAt ?? a.observedAt));
  return (
    <ul aria-label="子代理列表" className="my-1 divide-y divide-[var(--color-line)]">
      {sorted.map(row => (
        <li key={row.conversationId}>
          <button type="button" data-agent-id={row.conversationId} className={`${button} flex min-h-12 w-full items-center gap-2 px-1.5 py-2 text-left sm:px-2`} onClick={() => select(row.conversationId)}>
            <Bot aria-hidden="true" className={`h-4 w-4 shrink-0 ${muted}`} />
            <span className="min-w-0 flex-1">
              <span className="block font-medium" title={row.conversationId}>Agent <span className="font-mono">{row.conversationId.slice(0, 8)}</span></span>
              <span className={`mt-0.5 flex flex-wrap gap-x-2 text-[11px] ${muted}`}>
                <time dateTime={new Date(row.observedAt).toISOString()} className="tabular-nums">{new Date(row.observedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</time>
                <StopReason row={row} />
              </span>
            </span>
            <AgentStatus row={row} online={online} />
            <ChevronRight className={`h-4 w-4 shrink-0 ${muted}`} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

const toolStatuses = {
  success: { icon: CheckCircle2, color: 'text-emerald-500', label: '成功' },
  failure: { icon: XCircle, color: 'text-rose-500', label: '失败' },
  running: { icon: Loader2, color: 'text-sky-500 motion-safe:animate-spin', label: '运行中' },
  waiting: { icon: Circle, color: muted, label: '等待执行' },
  unknown: { icon: Circle, color: muted, label: '状态未知' },
};

const toolStatusByValue = new Map([
  ['pending', toolStatuses.waiting], ['in_progress', toolStatuses.running],
  ['failed', toolStatuses.failure], ['error', toolStatuses.failure],
  ['cancelled', { ...toolStatuses.failure, label: '已取消' }], ['canceled', { ...toolStatuses.failure, label: '已取消' }],
]);

function childCommandStatus(output: unknown) {
  const code = output && typeof output === 'object' && 'exit_code' in output ? output.exit_code : undefined;
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return { ...toolStatuses.unknown, label: '调用结束 · 退出码未知' };
  const result = code === 0 ? toolStatuses.success : toolStatuses.failure;
  return { ...result, label: `${result.label} · 退出码 ${code}` };
}

function childToolStatus(tool: ToolCallItem) {
  const status = tool.status.toLowerCase();
  if (status !== 'completed' && status !== 'done') return toolStatusByValue.get(status) ?? toolStatuses.unknown;
  if (tool.name === 'invoke_subagent') return toolStatuses.unknown;
  return tool.name === 'run_command' ? childCommandStatus(tool.rawOutput) : toolStatuses.success;
}

function ChildTool({ tool }: { tool: ToolCallItem }) {
  const { icon: Icon, color, label } = childToolStatus(tool);
  return (
    <details className="group">
      <summary className={`${button} flex min-w-0 list-none items-center gap-2 py-1 text-left`}>
        <span title={label} className="shrink-0"><Icon className={`h-3.5 w-3.5 ${color}`} aria-hidden="true" /></span>
        <span title={tool.name} className="max-w-[40%] shrink-0 truncate font-mono">{formatToolDisplayName(tool.name)}</span>
        <span title={tool.title} className="min-w-0 flex-1 truncate">{tool.title}</span>
        <span className="sr-only">{label}</span>
        <span className="shrink-0 tabular-nums">{formatDuration(tool.durationMs)}</span>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 group-open:rotate-90 ${muted}`} aria-hidden="true" />
      </summary>
      <p>{tool.title}</p>
      {tool.content?.map((item, i) => <p key={i} className="whitespace-pre-wrap">{item.text ?? item.content?.text ?? item.path}</p>)}
      {tool.detailOmitted && <p className={muted}>仅显示工具摘要。</p>}
    </details>
  );
}

function MessageBlock({ block }: { block: ChatBlock }) {
  switch (block.kind) {
    case 'text': return <p className="whitespace-pre-wrap">{block.text}</p>;
    case 'thought': return <details><summary className={`cursor-pointer ${muted}`}>思考</summary><p className="whitespace-pre-wrap">{block.text}</p></details>;
    case 'plan': return (
      <details>
        <summary className={`cursor-pointer ${muted}`}>计划 · {block.entries.length}</summary>
        <ol>{block.entries.map((item, index) => <li key={index}>{item.content} · {item.status}</li>)}</ol>
      </details>
    );
    case 'tool': return <ChildTool tool={block.tool} />;
    default: return <p className={muted}>附件 · {block.name || block.mimeType}</p>;
  }
}

const roles: Record<ChatMessage['role'], string> = { user: '你', assistant: 'Agent', system: '系统' };

function blockCall(block: ChatBlock) {
  if (block.kind === 'text') return block.stepUsage?.modelCall;
  if (block.kind === 'tool') return block.tool.modelCall;
  if (block.kind === 'thought') return block.modelCall;
}

function ChildMetrics({ call }: { call: ModelCallStepMetric }) {
  const { metrics } = call;
  const missing = [];
  if (metrics.ttftMs === undefined) missing.push('TTFT');
  if (modelCallOutputTps(metrics) === undefined) missing.push('流式 TPS');
  if (metrics.cacheReadTokens === undefined) missing.push('缓存读取');
  if (metrics.cacheWriteTokens === undefined) missing.push('缓存写入');
  const items = formatStepUsage({ modelCall: call }).split(' · ');
  if (missing.length) items.push(`未提供：${missing.join('、')}`);
  return (
    <div role="group" aria-label="模型统计" className={`flex flex-wrap gap-x-3 text-xs leading-relaxed tabular-nums ${muted}`}>
      {items.map(item => <span key={item}>{item}</span>)}
    </div>
  );
}

function TranscriptBlocks({ message, pending }: { message: ChatMessage; pending: boolean }) {
  const assistant = message.role === 'assistant';
  return (
    <>
      {message.blocks.map(block => {
        const call = assistant && blockCall(block);
        return (
          <React.Fragment key={block.id}>
            <MessageBlock block={block} />
            {call && <ChildMetrics call={call} />}
          </React.Fragment>
        );
      })}
      {assistant && !pending && !message.blocks.some(blockCall) && <p className={`text-xs ${muted}`}>{formatStepUsage()}</p>}
    </>
  );
}

export function SubagentTranscript({ snapshot }: { snapshot: SessionSnapshot }) {
  const scroll = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  const hasMessages = snapshot.messages.length > 0;
  useLayoutEffect(() => {
    const list = scroll.current;
    if (!list) return;
    const observer = new ResizeObserver(() => {
      if (following.current) list.scrollTop = list.scrollHeight;
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [hasMessages]);
  useLayoutEffect(() => {
    const list = scroll.current;
    if (list && following.current) list.scrollTop = list.scrollHeight;
  }, [snapshot.messages]);
  if (!snapshot.messages.length) return <p className={`py-4 text-center ${muted}`}>暂未收到会话内容。</p>;
  return (
    <ol ref={scroll} tabIndex={0} aria-label="子会话内容" className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 leading-relaxed [overflow-wrap:anywhere]"
      onScroll={({ currentTarget: el }) => { following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
      {snapshot.messages.map(message => (
        <li key={message.id} className={message.role === 'user'
          ? 'okw-user-bubble ml-auto w-fit max-w-[90%] space-y-1 rounded-2xl border px-3 py-2'
          : 'space-y-1 px-1'}>
          <span className={`text-[11px] font-medium ${muted}`}>{roles[message.role]}</span>
          <TranscriptBlocks message={message} pending={snapshot.isRunning && message === snapshot.messages.at(-1)} />
        </li>
      ))}
    </ol>
  );
}

function SessionContent({ content, retry }: { content: SubagentContent; retry: () => void }) {
  switch (content.phase) {
    case 'offline': return <p role="status" className={muted}>连接中断，等待恢复…</p>;
    case 'loading': return <p role="status" className={muted}>正在读取独立会话…</p>;
    case 'error': return (
      <div role="status">{content.message}<button type="button" className={`${button} ml-1 min-h-11 px-2`} onClick={retry}>重试</button></div>
    );
    case 'ready': return (
      <>
        <p className={`shrink-0 px-5 pt-2 text-[11px] ${muted}`}>{content.live ? '实时订阅' : '会话快照，持续更新未确认'}{content.snapshot.hasMoreMessages && ' · 仅显示最近消息'}</p>
        <SubagentTranscript snapshot={content.snapshot} />
      </>
    );
  }
}

function useDetailDialog(waiting: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const desktop = window.matchMedia('(min-width: 1024px)');
    const sync = () => {
      dialog.close();
      if (desktop.matches) dialog.show();
      else if (!waiting) dialog.showModal();
    };
    sync();
    desktop.addEventListener('change', sync);
    return () => {
      desktop.removeEventListener('change', sync);
      dialog.close();
    };
  }, [waiting]);
  return ref;
}

interface DetailProps {
  feed: SubagentFeed;
  detail: SubagentDetail;
  row: Row;
  waiting: boolean;
}

function AgentDetail({ feed, detail, row, waiting }: DetailProps) {
  const { rootId, id } = detail;
  const [attempt, setAttempt] = useState(0);
  const [content, setContent] = useState<SubagentContent>({ phase: 'loading' });
  const online = useSyncExternalStore(feed.listen, feed.online, alwaysOnline);
  const dialog = useDetailDialog(waiting);
  useEffect(() => feed.watch(rootId, id, setContent), [feed, rootId, id, attempt]);
  const close = (list: boolean) => {
    feed.show();
    requestAnimationFrame(() => detail.restore(list));
  };
  return (
    <dialog ref={dialog} aria-label={`后台 Agent ${id.slice(0, 8)}`}
      className="okw-dialog fixed inset-0 m-0 h-[var(--app-height,100dvh)] max-h-none w-full max-w-none min-w-0 shrink-0 flex-col overflow-hidden p-0 text-sm backdrop:bg-slate-950 open:flex lg:static lg:h-full lg:w-[clamp(22rem,32vw,34rem)] lg:border-l"
      onCancel={event => { event.preventDefault(); close(true); }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }}>
      <header className="flex shrink-0 items-center gap-1 border-b border-[var(--color-line,#cbd5e1)] px-2 py-1 text-xs sm:px-3 sm:py-2">
        <button type="button" aria-label="返回列表" title="返回列表" onClick={() => close(true)} className={`${button} grid size-11 shrink-0 place-items-center`}>
          <ArrowLeft className="size-4" aria-hidden="true" />
        </button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={id}>Agent <span className="font-mono">{id.slice(0, 8)}</span></h2>
        <AgentStatus row={row} online={online} />
        <button type="button" aria-label="关闭子会话" onClick={() => close(false)} className={`${button} grid size-11 shrink-0 place-items-center`}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>
      {row.status === 'stopped' && <div className={`px-5 pt-2 text-xs ${muted}`}><StopReason row={row} /></div>}
      <SessionContent content={content} retry={() => setAttempt(n => n + 1)} />
      <SubagentComposer rootId={rootId} id={id} content={content} />
    </dialog>
  );
}

export function SubagentDock({ feed, session, onOpen, otherPanel }: {
  feed: SubagentFeed; session: SessionSnapshot | null; onOpen: () => void; otherPanel: string | null;
}) {
  const detail = useSyncExternalStore(feed.listen, feed.current, feed.current);
  const row = session?.subagents?.find(item => item.conversationId === detail?.id);
  const active = detail && detail.rootId === session?.sessionId && row;
  useLayoutEffect(() => {
    if (detail) onOpen();
  }, [detail, onOpen]);
  useLayoutEffect(() => {
    if (otherPanel) feed.show();
  }, [feed, otherPanel]);
  useEffect(() => {
    if (detail && !active) feed.show();
  }, [active, detail, feed]);
  if (!active || !session) return null;
  const waiting = Boolean(session.pendingPermissions.length || session.pendingElicitations.length);
  return <AgentDetail key={detail.id} detail={detail} row={row} feed={feed} waiting={waiting} />;
}

export function SubagentPanel({ rootId, rows = [], dispatches, children }: {
  rootId: string; rows?: Row[]; dispatches: number; children: React.ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const feed = useContext(SubagentContext);
  const online = useOnline();
  const select = (id: string) => {
    const list = root.current?.closest('details');
    if (!list || !feed) return;
    list.open = false;
    feed.show({ rootId, id, restore: reopen => {
      if (!list.isConnected) return;
      list.open = reopen;
      const target = reopen ? `[data-agent-id="${id}"]` : 'summary';
      list.querySelector<HTMLElement>(target)?.focus();
    } });
  };
  return (
    <div ref={root} className="text-xs">
      <p className={`mb-1 leading-relaxed ${muted}`}>{rows.length ? '仅列出启用观察后发现的子会话，历史可能不完整。' : '暂未观测到子会话，仅显示子代理派发记录。'}</p>
      <AgentList rows={rows} select={select} online={online} />
      {rows.length ? (
        <details className="border-t border-[var(--color-line)]">
          <summary className={`cursor-pointer py-2 ${muted}`}>派发记录 · {dispatches}</summary>
          {children}
        </details>
      ) : children}
    </div>
  );
}
