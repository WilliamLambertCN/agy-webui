import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Terminal,
  XCircle,
} from 'lucide-react';
import type {
  ChatMessage,
  FilePreviewRequest,
  PlanEntry,
  SessionSnapshot,
  SessionSummary,
  ToolCallItem,
} from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import { formatRelativeTime } from '../lib/format';
import { MarkdownContent } from './MarkdownContent';

interface ChatAreaProps {
  session: SessionSnapshot | null;
  sessionLoading: boolean;
  selectedWorkspaceName: string;
  recentSessions: SessionSummary[];
  onFocusComposer: () => void;
  onOpenSession: (sessionId: string, cwd: string) => void;
  onOpenFile: (req: FilePreviewRequest) => void;
}

export function ChatArea({
  session,
  sessionLoading,
  selectedWorkspaceName,
  recentSessions,
  onFocusComposer,
  onOpenSession,
  onOpenFile,
}: ChatAreaProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(dist < 90);
  };

  const scrollToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setPinnedToBottom(true);
  };

  // Auto-scroll when messages stream in and user is near bottom
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !pinnedToBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [session?.messages, session?.isRunning, pinnedToBottom]);

  // Jump to bottom when switching sessions
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setPinnedToBottom(true);
  }, [session?.sessionId]);

  if (sessionLoading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-slate-400">
        <Loader2 className="h-7 w-7 animate-spin text-indigo-500" />
        <span className="text-sm">正在加载会话记录...</span>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
        <div className="w-full max-w-lg space-y-6 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500/20 via-indigo-500/20 to-purple-500/20 ring-1 ring-indigo-500/30">
            <img src="/icon.svg" alt="AGY" className="h-9 w-9" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              工作空间：{selectedWorkspaceName || '未选择'}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              可直接先在下方选好模型、思考强度与执行模式，发送首条消息时才会正式创建会话（不会产生空会话）
            </p>
          </div>

          <div className="flex justify-center">
            <button
              type="button"
              onClick={onFocusComposer}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98]"
            >
              <MessageSquarePlus className="h-4 w-4" />
              在 {selectedWorkspaceName || '当前目录'} 开始对话
            </button>
          </div>

          {recentSessions.length > 0 && (
            <div className="space-y-2 text-left">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                最近会话
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {recentSessions.slice(0, 4).map((s) => (
                  <button
                    key={s.sessionId}
                    type="button"
                    onClick={() => onOpenSession(s.sessionId, s.cwd)}
                    className="rounded-xl border border-slate-200 bg-white p-3 text-left transition hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-900/70"
                  >
                    <div className="line-clamp-2 text-xs font-medium text-slate-800 dark:text-slate-100">
                      {s.title}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
                      <span className="truncate">{s.workspaceName}</span>
                      <span>{formatRelativeTime(s.updatedAt)}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 overflow-hidden">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-3 py-4 sm:px-6"
      >
        <div className="mx-auto max-w-4xl space-y-5 pb-6">
          {session.messages.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              会话已就绪（{session.cwd}），输入你的指令开始吧。输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">/</code>{' '}
              查看命令，输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">@</code>{' '}
              引用文件。
            </div>
          ) : (
            session.messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} cwd={session.cwd} onOpenFile={onOpenFile} />
            ))
          )}

          {session.isRunning && (
            <div className="flex items-center gap-2 text-xs text-sky-500 dark:text-sky-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Agent 正在执行中...（可直接发消息插话，或点击下方停止）</span>
            </div>
          )}

          {session.lastError && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-300">
              {session.lastError}
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={scrollToBottom}
        aria-hidden={pinnedToBottom}
        tabIndex={pinnedToBottom ? -1 : 0}
        className={`absolute right-4 bottom-4 flex items-center gap-1 rounded-full border border-slate-300 bg-white/95 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-lg backdrop-blur transition-all duration-200 ease-out hover:bg-slate-50 active:scale-95 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 ${
          pinnedToBottom
            ? 'pointer-events-none translate-y-3 scale-95 opacity-0'
            : 'pointer-events-auto translate-y-0 scale-100 opacity-100'
        }`}
      >
        <ArrowDown className="h-3.5 w-3.5" />
        回到底部
      </button>
    </div>
  );
}

const MessageBubble = React.memo(function MessageBubble({
  message,
  cwd,
  onOpenFile,
}: {
  message: ChatMessage;
  cwd: string;
  onOpenFile: (req: FilePreviewRequest) => void;
}) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[90%] space-y-2 rounded-2xl rounded-tr-sm bg-indigo-600 px-4 py-2.5 text-sm text-white shadow-sm sm:max-w-[78%]">
          {message.blocks.map((block) => {
            if (block.kind === 'text') {
              return (
                <div key={block.id} className="whitespace-pre-wrap break-words leading-relaxed">
                  {block.text}
                </div>
              );
            }
            if (block.kind === 'image') {
              return (
                <img
                  key={block.id}
                  src={`data:${block.mimeType};base64,${block.data}`}
                  alt={block.name || 'attachment'}
                  className="max-h-64 rounded-lg border border-white/20 object-contain"
                />
              );
            }
            return null;
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {message.blocks.map((block) => {
        if (block.kind === 'thought') {
          return <ThoughtCard key={block.id} text={block.text} />;
        }
        if (block.kind === 'tool') {
          return <ToolCard key={block.id} tool={block.tool} cwd={cwd} onOpenFile={onOpenFile} />;
        }
        if (block.kind === 'plan') {
          return <PlanCard key={block.id} entries={block.entries} />;
        }
        if (block.kind === 'text') {
          return <AssistantTextCard key={block.id} text={block.text} onOpenFile={onOpenFile} />;
        }
        return null;
      })}
    </div>
  );
});

const AssistantTextCard = React.memo(function AssistantTextCard({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile: (req: FilePreviewRequest) => void;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="group rounded-2xl border border-slate-200/80 bg-white px-4 py-3 text-sm text-slate-800 shadow-xs dark:border-slate-800/80 dark:bg-slate-900/75 dark:text-slate-100">
      <div className="agy-md">
        <MarkdownContent text={text} onOpenFile={onOpenFile} />
      </div>
      <div className="mt-2 flex justify-end border-t border-slate-100 pt-1.5 dark:border-slate-800/70">
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 active:scale-95 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          title="复制本条回复"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
    </div>
  );
});

const ThoughtCard = React.memo(function ThoughtCard({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="rounded-xl border border-slate-200/80 bg-slate-100/70 dark:border-slate-800 dark:bg-slate-900/50">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
      >
        <Brain className="h-3.5 w-3.5 shrink-0 text-purple-400" />
        <span className="font-medium">思考过程</span>
        <span className="truncate text-[11px] opacity-70">
          ({text.length} 字符)
        </span>
        <span className="ml-auto">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && (
        <div className="max-h-72 overflow-y-auto border-t border-slate-200/70 px-3 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-slate-600 dark:border-slate-800 dark:text-slate-400">
          {text}
        </div>
      )}
    </div>
  );
});

const ToolCard = React.memo(function ToolCard({
  tool,
  cwd,
  onOpenFile,
}: {
  tool: ToolCallItem;
  cwd: string;
  onOpenFile: (req: FilePreviewRequest) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const statusLower = (tool.status || '').toLowerCase();
  const isDone = statusLower === 'completed' || statusLower === 'done';
  const isFailed = statusLower === 'failed' || statusLower === 'error' || statusLower === 'cancelled';

  const statusIcon = isDone ? (
    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
  ) : isFailed ? (
    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
  ) : (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
  );

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/90 dark:border-slate-800 dark:bg-slate-900/60">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-slate-100/80 dark:hover:bg-slate-800/60"
      >
        {statusIcon}
        <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {tool.name}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300">
          {tool.title}
        </span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-slate-200 p-3 text-xs dark:border-slate-800">
          {tool.locations && tool.locations.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {tool.locations.map((loc, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onOpenFile({ path: loc.path, cwd, startLine: loc.line, endLine: loc.line })}
                  className="rounded bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                >
                  {loc.path}
                  {loc.line ? `:${loc.line}` : ''}
                </button>
              ))}
            </div>
          )}

          {tool.rawInput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Input
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(tool.rawInput)}
              </pre>
            </div>
          )}

          {tool.content && tool.content.length > 0 && (
            <div className="space-y-1.5">
              {tool.content.map((item, idx) => {
                if (item.type === 'diff') {
                  return (
                    <div key={idx} className="overflow-hidden rounded-lg border border-slate-700">
                      {item.path && (
                        <div className="bg-slate-800 px-2.5 py-1 font-mono text-[10px] text-slate-300">
                          Diff: {item.path}
                        </div>
                      )}
                      <pre className="max-h-64 overflow-auto bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                        {item.oldText ? `- ${item.oldText.slice(0, 1500)}\n` : ''}
                        {item.newText ? `+ ${item.newText.slice(0, 1500)}` : ''}
                      </pre>
                    </div>
                  );
                }
                const textVal = item.text || item.content?.text;
                if (!textVal) return null;
                return (
                  <pre
                    key={idx}
                    className="max-h-60 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200"
                  >
                    {textVal.slice(0, 6000)}
                  </pre>
                );
              })}
            </div>
          )}

          {tool.rawOutput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Output
              </div>
              <pre className="max-h-64 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(tool.rawOutput)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const PlanCard = React.memo(function PlanCard({ entries }: { entries: PlanEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-300">
        <ListChecks className="h-4 w-4" />
        执行计划
      </div>
      <div className="space-y-1.5">
        {entries.map((entry, idx) => {
          const st = entry.status.toLowerCase();
          return (
            <div key={idx} className="flex items-start gap-2 text-xs">
              {st === 'completed' || st === 'done' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
              ) : st === 'in_progress' ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
              )}
              <span className={st === 'completed' || st === 'done' ? 'text-slate-400 line-through' : 'text-slate-700 dark:text-slate-200'}>
                {entry.content}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function formatToolPayload(val: unknown): string {
  if (typeof val === 'string') return val.slice(0, 6000);
  if (val && typeof val === 'object' && 'output' in val && typeof (val as { output?: unknown }).output === 'string') {
    return (val as { output: string }).output.slice(0, 6000);
  }
  try {
    return JSON.stringify(val, null, 2).slice(0, 6000);
  } catch {
    return String(val);
  }
}
