import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Download,
  FileText,
  Film,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  XCircle,
} from 'lucide-react';
import type { ModelCallStepMetric } from '@shared/model-call-history';
import type {
  AssistantStepUsage,
  ChatMessage,
  FilePreviewRequest,
  PlanEntry,
  SessionSnapshot,
  SessionSummary,
  TimingSource,
  ToolCallItem,
  TurnFinishStatus,
  TurnRequestMetrics,
} from '@shared/protocol';
import { api } from '../lib/api';
import {
  CHAT_REPIN_BOTTOM_PX,
  resolveNextChatPinnedState,
  resolvePrependScrollAction,
} from '../lib/chatScroll';
import { copyText } from '../lib/clipboard';
import { formatToolCardTitle, getMediaKindFromPath, toDisplayRelativePath } from '../lib/fileLinks';
import {
  formatDuration,
  formatFullLocalTime,
  formatLiveDuration,
  formatMessageTime,
  formatRelativeTime,
  formatRequestMetricsRows,
  formatRequestMetricsSummary,
  formatStepUsage,
  GENERATION_METRICS_HINT,
} from '../lib/format';
import { formatToolDisplayName } from '../lib/toolDisplayName';
import { CompactionCard } from './CompactionCard';
import type { ImagePreviewTarget } from './ImageLightbox';
import { InlineImage } from './InlineImage';
import { MarkdownContent } from './MarkdownContent';
import { OkwHexMark } from './OkwHexMark';

function formatAttachmentSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTurnStatusSuffix(status: TurnFinishStatus | undefined): string {
  if (status === 'cancelled') return '（已中止）';
  if (status === 'failed') return '（异常）';
  return '';
}

function formatAssistantTimingLabel(opts: {
  timestamp?: string;
  durationMs?: number;
  isTurnFinal?: boolean;
  turnStatus?: TurnFinishStatus;
}): string {
  const timeText = formatMessageTime(opts.timestamp);
  const durText = formatDuration(opts.durationMs);
  const parts: string[] = [];
  if (timeText) parts.push(timeText);
  if (durText) {
    const suffix = opts.isTurnFinal ? formatTurnStatusSuffix(opts.turnStatus) : '';
    parts.push(opts.isTurnFinal ? `总:${durText}${suffix}` : `已耗时 ${durText}`);
  }
  return parts.join(' · ');
}

function LiveElapsed({ startedAt, clockOffsetMs }: { startedAt: string; clockOffsetMs: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const elapsed = Math.max(0, nowMs - clockOffsetMs - startMs);
  return <span className="font-mono tabular-nums">{formatLiveDuration(elapsed)}</span>;
}

interface TimingPopoverProps {
  label: string;
  align?: 'left' | 'right';
  emphasized?: boolean;
  timestamp?: string;
  durationMs?: number;
  waitMs?: number;
  isTurnFinal?: boolean;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  kind: 'user' | 'assistant';
}

function TimingPopover({
  label,
  align = 'left',
  emphasized = false,
  timestamp,
  durationMs,
  waitMs,
  isTurnFinal = false,
  timingSource,
  turnStatus,
  kind,
}: TimingPopoverProps) {
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const open = pinnedOpen || hoverOpen;

  useEffect(() => {
    if (!pinnedOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinnedOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pinnedOpen]);

  if (!label) return null;

  const fullTime = formatFullLocalTime(timestamp);
  const durText = formatDuration(durationMs);
  const hasBreakdown =
    kind === 'assistant' &&
    timingSource !== 'transcript' &&
    typeof durationMs === 'number' &&
    typeof waitMs === 'number';
  const netMs = hasBreakdown ? Math.max(0, durationMs - waitMs) : undefined;
  const statusLabel =
    turnStatus === 'cancelled' ? '已中止' : turnStatus === 'failed' ? '执行异常' : null;

  return (
    <div
      ref={wrapRef}
      className="relative inline-flex"
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') setHoverOpen(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setHoverOpen(false);
      }}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setPinnedOpen((v) => !v);
        }}
        className={`agy-message-time inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] tabular-nums transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 ${
          emphasized
            ? 'font-medium text-slate-500 dark:text-slate-400'
            : 'text-slate-400 dark:text-slate-500'
        }`}
        aria-expanded={open}
      >
        <span>{label}</span>
      </button>

      {open && (
        <div
          role="tooltip"
          className={`absolute bottom-full z-30 mb-1.5 w-60 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-[11px] text-slate-600 shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {kind === 'user' ? (
            <div className="space-y-1">
              {fullTime && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">发送时间</span>
                  <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">{fullTime}</span>
                </div>
              )}
              {timingSource === 'transcript' && (
                <div className="pt-0.5 text-[10px] text-slate-400 dark:text-slate-500">来自 CLI 历史日志</div>
              )}
            </div>
          ) : (
            <div className="space-y-1">
              {durText && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">
                    {isTurnFinal ? '总耗时' : '已耗时'}
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono font-medium tabular-nums text-slate-800 dark:text-slate-100">
                    {durText}
                    {statusLabel && (
                      <span
                        className={`rounded px-1 py-0.2 text-[10px] font-normal ${
                          turnStatus === 'failed'
                            ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {statusLabel}
                      </span>
                    )}
                  </span>
                </div>
              )}
              {hasBreakdown && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400 dark:text-slate-500">等待审批/提问</span>
                    <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                      {waitMs === 0 ? '0s' : formatDuration(waitMs)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400 dark:text-slate-500">净执行耗时</span>
                    <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                      {formatDuration(netMs)}
                    </span>
                  </div>
                </>
              )}
              {fullTime && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 dark:text-slate-500">
                    {isTurnFinal ? '完成时间' : '输出时间'}
                  </span>
                  <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">{fullTime}</span>
                </div>
              )}
              {timingSource === 'transcript' && (
                <div className="border-t border-slate-100 pt-1 text-[10px] leading-relaxed text-slate-400 dark:border-slate-800 dark:text-slate-500">
                  来自 CLI 历史日志，不含末段生成与等待拆项
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RequestMetricsLine({ metrics, requestNumber }: { metrics: TurnRequestMetrics; requestNumber?: number }) {
  const detailsId = useId();
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pinnedOpen) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinnedOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinnedOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pinnedOpen]);

  return (
    <div ref={wrapRef} className="agy-metrics-trigger min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => setPinnedOpen((open) => !open)}
        className="okw-request-metrics min-h-6 text-start transition hover:opacity-100 [@media(pointer:coarse)]:min-h-11"
        title="查看本次 ACP 请求的统计口径与明细"
        aria-expanded={pinnedOpen}
        aria-controls={detailsId}
      >
        {formatRequestMetricsSummary(metrics, requestNumber)}
      </button>
      <div
        id={detailsId}
        hidden={!pinnedOpen}
        className="agy-metrics-details mt-1.5 w-64 max-w-full space-y-1 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-[11px] text-slate-600 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300"
      >
        <div className="font-medium text-slate-800 dark:text-slate-100">ACP 请求明细</div>
        <dl className="space-y-1">
          {formatRequestMetricsRows(metrics).map(({ label, value }) => (
            <div key={label} className="flex flex-wrap justify-between gap-x-2">
              <dt>{label}</dt>
              <dd className="font-mono">{value ?? '不可用'}</dd>
            </div>
          ))}
        </dl>
        <p>首段文本延迟从发出请求算到 WebUI 后端收到首段文字，包含期间的等待。</p>
        <p>Token 数按 ACP 响应原样展示；本次 ACP 请求本身不提供模型 TTFT、TPS 和缓存命中率。</p>
      </div>
    </div>
  );
}

function RequestMetricsList({ requests }: { requests?: TurnRequestMetrics[] }) {
  if (!requests?.length) return null;
  return (
    <div data-request-metrics className="min-w-0 max-w-full">
      {requests.map((metrics, index) => (
        <RequestMetricsLine key={index} metrics={metrics} requestNumber={requests.length > 1 ? index + 1 : undefined} />
      ))}
    </div>
  );
}

function GeminiCompactionMark() {
  const gradientId = useId();
  return (
    <svg data-gemini-mark viewBox="0 0 24 24" className="size-4 shrink-0 motion-safe:animate-pulse" aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop stopColor="#3186ff" />
          <stop offset="55%" stopColor="#7b72ff" />
          <stop offset="100%" stopColor="#f87774" />
        </linearGradient>
      </defs>
      <path d="M12 0a12 12 0 0 0 12 12 12 12 0 0 0-12 12 12 12 0 0 0-12-12A12 12 0 0 0 12 0Z" fill={`url(#${gradientId})`} />
    </svg>
  );
}

function CompactionStatus({ sending }: { sending: boolean }) {
  const [startedAt] = useState(() => new Date().toISOString());
  return (
    <div role="status" data-compaction-status className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
      <progress aria-label="正在压缩上下文" className="sr-only" />
      <GeminiCompactionMark />
      <span>正在压缩上下文…</span>
      <span aria-hidden="true" className="opacity-75"><LiveElapsed startedAt={startedAt} clockOffsetMs={0} /></span>
      {sending && <span className="opacity-75">消息将在压缩完成后发送</span>}
    </div>
  );
}

function ChatActivity({ session, compacting, sending, clockOffsetMs }: {
  session: SessionSnapshot;
  compacting: boolean;
  sending: boolean;
  clockOffsetMs: number;
}) {
  if (compacting) return <CompactionStatus key={session.sessionId} sending={sending} />;
  if (!session.isRunning) return null;
  const waitingForUser = (session.pendingPermissions?.length || 0) + (session.pendingElicitations?.length || 0) > 0;
  return (
    <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${waitingForUser ? 'text-amber-600 dark:text-amber-400' : 'text-sky-500 dark:text-sky-400'}`}>
      {waitingForUser ? <Clock className="h-3.5 w-3.5 shrink-0" /> : <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />}
      <span>{waitingForUser ? '等待你的确认...' : 'Agent 正在执行中...'}</span>
      {session.turnStartedAt && (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <span className="opacity-60">·</span>
          <span>已耗时</span>
          <LiveElapsed startedAt={session.turnStartedAt} clockOffsetMs={clockOffsetMs} />
        </span>
      )}
      {!waitingForUser && <span className="text-[11px] opacity-75">（可直接发消息插话，或点击下方停止）</span>}
    </div>
  );
}

interface ChatAreaProps {
  session: SessionSnapshot | null;
  compacting?: boolean;
  sending?: boolean;
  sessionLoading: boolean;
  loadingOlderMessages: boolean;
  clockOffsetMs: number;
  selectedWorkspaceName: string;
  recentSessions: SessionSummary[];
  onFocusComposer: () => void;
  onOpenSession: (sessionId: string, cwd: string) => void;
  onLoadOlderMessages: () => Promise<boolean> | void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
}

export function ChatArea({
  session,
  compacting = false,
  sending = false,
  sessionLoading,
  loadingOlderMessages,
  clockOffsetMs,
  selectedWorkspaceName,
  recentSessions,
  onFocusComposer,
  onOpenSession,
  onLoadOlderMessages,
  onOpenFile,
  onPreviewImage,
}: ChatAreaProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const prevClientHeightRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const isRunningRef = useRef(Boolean(session?.isRunning));
  const lastUserMessageIdRef = useRef<string | null>(null);
  const smoothRafRef = useRef<number | null>(null);
  const smoothScrollingRef = useRef(false);
  const prependAnchorRef = useRef<{
    firstId: string;
    firstOffsetTop: number | null;
    scrollHeight: number;
  } | null>(null);
  const prevScrollHeightRef = useRef(0);
  const wasLoadingOlderRef = useRef(false);
  const autoFillRoundsRef = useRef(0);
  const currentSessionIdRef = useRef<string | undefined>(undefined);
  const onLoadOlderRef = useRef(onLoadOlderMessages);
  useEffect(() => {
    currentSessionIdRef.current = session?.sessionId;
  }, [session?.sessionId]);
  useEffect(() => {
    onLoadOlderRef.current = onLoadOlderMessages;
  }, [onLoadOlderMessages]);
  useEffect(() => {
    isRunningRef.current = Boolean(session?.isRunning);
  }, [session?.isRunning]);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const hasSessionContainer = !sessionLoading && Boolean(session);

  const measureMessageOffsetInContent = useCallback((messageId: string): number | null => {
    const contentEl = contentRef.current;
    if (!contentEl) return null;
    const contentRect = contentEl.getBoundingClientRect();
    if (contentRect.height <= 0) return null;
    for (let i = 0; i < contentEl.children.length; i += 1) {
      const child = contentEl.children[i];
      if (child instanceof HTMLElement && child.dataset.messageId === messageId) {
        return child.getBoundingClientRect().top - contentRect.top;
      }
    }
    return null;
  }, []);

  const triggerLoadOlder = () => {
    if (!session?.hasMoreMessages || loadingOlderMessages) return;
    const el = containerRef.current;
    const firstId = session.messages[0]?.id;
    if (el && firstId) {
      prependAnchorRef.current = {
        firstId,
        firstOffsetTop: measureMessageOffsetInContent(firstId),
        scrollHeight: el.scrollHeight,
      };
    }
    onLoadOlderMessages();
  };

  const pinScrollToBottom = useCallback((el: HTMLDivElement) => {
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  const cancelSmoothScroll = useCallback(() => {
    if (smoothRafRef.current !== null) {
      window.cancelAnimationFrame(smoothRafRef.current);
      smoothRafRef.current = null;
    }
    smoothScrollingRef.current = false;
  }, []);

  useEffect(() => cancelSmoothScroll, [cancelSmoothScroll]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;

    // If the scroll viewport just resized (e.g. mobile virtual keyboard, composer wrap, approval bar)
    // before ResizeObserver fires, keep pinned users anchored without falsely treating clamping as scroll-up.
    const prevH = prevClientHeightRef.current;
    if (prevH > 0 && el.clientHeight !== prevH) {
      const shrank = el.clientHeight < prevH;
      prevClientHeightRef.current = el.clientHeight;
      if (pinnedToBottomRef.current && !smoothScrollingRef.current) {
        if (shrank) {
          pinScrollToBottom(el);
        } else {
          lastScrollTopRef.current = el.scrollTop;
        }
        return;
      }
    } else {
      prevClientHeightRef.current = el.clientHeight;
    }

    const currentTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;

    if (smoothScrollingRef.current) return;

    const nextPinned = resolveNextChatPinnedState({
      wasPinned: pinnedToBottomRef.current,
      prevScrollTop: prevTop,
      scrollTop: currentTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      isRunning: Boolean(session?.isRunning),
    });
    if (nextPinned !== pinnedToBottomRef.current) {
      pinnedToBottomRef.current = nextPinned;
      setPinnedToBottom(nextPinned);
    }

    // Auto-load older messages when scrolling near the top (never fires while pinned at bottom or animating)
    if (
      currentTop < 120 &&
      !nextPinned &&
      el.scrollHeight > el.clientHeight + 20 &&
      session?.hasMoreMessages &&
      !loadingOlderMessages
    ) {
      triggerLoadOlder();
    }
  };

  const handleUserScrollIntent = () => {
    if (!smoothScrollingRef.current) return;
    cancelSmoothScroll();
    const el = containerRef.current;
    if (!el) return;
    lastScrollTopRef.current = el.scrollTop;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nextPinned = dist <= CHAT_REPIN_BOTTOM_PX;
    pinnedToBottomRef.current = nextPinned;
    setPinnedToBottom(nextPinned);
  };

  const handleScrollBtnPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    // Keep focus on the input ONLY when the mobile keyboard is actually open (or on desktop mouse).
    // On Android, calling preventDefault() while the keyboard is hidden can resurrect IME on a stale-focused textarea.
    const kbOpen = document.documentElement.dataset.keyboardOpen === '1';
    if (kbOpen || e.pointerType === 'mouse') {
      e.preventDefault();
    } else {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
        active.blur();
      }
    }
  };

  const handleScrollBtnMouseDown = (e: React.MouseEvent<HTMLButtonElement>) => {
    const kbOpen = document.documentElement.dataset.keyboardOpen === '1';
    const isCoarse = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    if (kbOpen || !isCoarse) {
      e.preventDefault();
    }
  };

  const scrollToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    cancelSmoothScroll();

    const prefersReduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const startTop = el.scrollTop;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const delta = maxTop - startTop;

    if (prefersReduced || delta <= 4) {
      pinScrollToBottom(el);
      pinnedToBottomRef.current = true;
      setPinnedToBottom(true);
      return;
    }

    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    smoothScrollingRef.current = true;

    const duration = Math.min(380, Math.max(240, Math.round(delta * 0.25)));
    const startTime = performance.now();

    const step = (now: number) => {
      if (!smoothScrollingRef.current) return;
      const target = containerRef.current;
      if (!target) {
        cancelSmoothScroll();
        return;
      }
      const t = Math.max(0, Math.min(1, (now - startTime) / duration));
      const eased = 1 - (1 - t) ** 3; // easeOutCubic
      const liveMaxTop = Math.max(0, target.scrollHeight - target.clientHeight);
      target.scrollTop = startTop + (liveMaxTop - startTop) * eased;
      lastScrollTopRef.current = target.scrollTop;

      if (t < 1) {
        smoothRafRef.current = window.requestAnimationFrame(step);
      } else {
        pinScrollToBottom(target);
        smoothRafRef.current = null;
        smoothScrollingRef.current = false;
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
    };

    smoothRafRef.current = window.requestAnimationFrame(step);
  };

  // Follow container height changes (mobile keyboard open/close, composer wrap, approval bar) when pinned at bottom,
  // and follow inner content height growth (e.g. async layout/font/wrap shifts) while actively streaming.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    prevClientHeightRef.current = el.clientHeight;
    lastScrollTopRef.current = el.scrollTop;
    if (typeof ResizeObserver === 'undefined') return;

    const ro = new ResizeObserver((entries) => {
      let shouldPin = false;
      for (const entry of entries) {
        if (entry.target === el) {
          const nextH = el.clientHeight;
          const prevH = prevClientHeightRef.current;
          prevClientHeightRef.current = nextH;
          if (nextH !== prevH && pinnedToBottomRef.current && !smoothScrollingRef.current) {
            shouldPin = true;
          }
        } else if (
          entry.target === contentRef.current &&
          pinnedToBottomRef.current &&
          !smoothScrollingRef.current &&
          isRunningRef.current
        ) {
          shouldPin = true;
        }
      }
      if (shouldPin) {
        pinScrollToBottom(el);
      }
      prevScrollHeightRef.current = el.scrollHeight;
    });
    ro.observe(el);
    if (contentRef.current) {
      ro.observe(contentRef.current);
    }
    return () => ro.disconnect();
  }, [hasSessionContainer, pinScrollToBottom]);

  // Jump to bottom synchronously before paint when switching sessions or remounting the scroll container
  useLayoutEffect(() => {
    cancelSmoothScroll();
    prependAnchorRef.current = null;
    autoFillRoundsRef.current = 0;
    const msgs = session?.messages;
    let tailUserId: string | null = null;
    if (msgs) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'user') {
          tailUserId = msgs[i].id;
          break;
        }
      }
    }
    lastUserMessageIdRef.current = tailUserId;
    if (!hasSessionContainer) return;
    const el = containerRef.current;
    if (!el) return;
    pinScrollToBottom(el);
    prevClientHeightRef.current = el.clientHeight;
    prevScrollHeightRef.current = el.scrollHeight;
    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only reset tailUserId when switching sessions / remounting
  }, [session?.sessionId, hasSessionContainer, cancelSmoothScroll, pinScrollToBottom]);

  // Clear any unconsumed prepend anchor once a pagination request finishes (e.g. error or empty page)
  useEffect(() => {
    if (wasLoadingOlderRef.current && !loadingOlderMessages) {
      prependAnchorRef.current = null;
    }
    wasLoadingOlderRef.current = loadingOlderMessages;
  }, [loadingOlderMessages]);

  // Synchronously preserve scroll position on prepend, auto-pin on newly sent user messages,
  // or stay pinned at bottom as messages/status stream in
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const msgs = session?.messages;

    let tailUserId: string | null = null;
    if (msgs) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'user') {
          tailUserId = msgs[i].id;
          break;
        }
      }
    }
    const hasNewUserMessage = Boolean(tailUserId && tailUserId !== lastUserMessageIdRef.current);
    if (hasNewUserMessage) {
      lastUserMessageIdRef.current = tailUserId;
    }

    const anchor = prependAnchorRef.current;
    const isPrepend = Boolean(
      anchor &&
        msgs &&
        msgs.length > 0 &&
        msgs[0].id !== anchor.firstId &&
        msgs.some((m) => m.id === anchor.firstId)
    );
    if (isPrepend && anchor) {
      const action = resolvePrependScrollAction({
        isCurrentlyPinned: pinnedToBottomRef.current,
        hasNewUserMessage,
        currentScrollTop: el.scrollTop,
        currentScrollHeight: el.scrollHeight,
        prevScrollHeight: prevScrollHeightRef.current > 0 ? prevScrollHeightRef.current : anchor.scrollHeight,
        prevAnchorOffset: anchor.firstOffsetTop,
        nextAnchorOffset: measureMessageOffsetInContent(anchor.firstId),
      });
      prependAnchorRef.current = null;
      if (action.kind === 'pin_bottom') {
        cancelSmoothScroll();
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
        pinScrollToBottom(el);
      } else {
        el.scrollTop = action.nextScrollTop;
        lastScrollTopRef.current = el.scrollTop;
      }
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (hasNewUserMessage) {
      cancelSmoothScroll();
      pinnedToBottomRef.current = true;
      setPinnedToBottom(true);
      pinScrollToBottom(el);
      prevScrollHeightRef.current = el.scrollHeight;
      return;
    }

    if (pinnedToBottomRef.current && !smoothScrollingRef.current) {
      pinScrollToBottom(el);
    }
    prevScrollHeightRef.current = el.scrollHeight;
  }, [
    session?.messages,
    session?.isRunning,
    compacting,
    sending,
    session?.lastError,
    session?.pendingPermissions?.length,
    session?.pendingElicitations?.length,
    cancelSmoothScroll,
    measureMessageOffsetInContent,
    pinScrollToBottom,
  ]);

  // Real DOM viewport fill: if the initial adaptive slice still doesn't fill at least one screen
  // (e.g. tall desktop or 4K portrait monitor), automatically top up older messages cleanly (capped at 3 rounds).
  useEffect(() => {
    if (!hasSessionContainer || !session?.hasMoreMessages || loadingOlderMessages) return;
    if (autoFillRoundsRef.current >= 3) return;
    const el = containerRef.current;
    if (!el || el.clientHeight <= 0) return;
    if (el.scrollHeight <= el.clientHeight + 80) {
      const firstId = session.messages[0]?.id;
      if (firstId) {
        prependAnchorRef.current = {
          firstId,
          firstOffsetTop: measureMessageOffsetInContent(firstId),
          scrollHeight: el.scrollHeight,
        };
      }
      const reqSid = session.sessionId;
      autoFillRoundsRef.current += 1;
      void Promise.resolve(onLoadOlderRef.current()).then((ok) => {
        // Stop auto-fill retries immediately if a request fails for the same active session
        if (ok === false && currentSessionIdRef.current === reqSid) {
          autoFillRoundsRef.current = 3;
        }
      });
    }
  }, [
    hasSessionContainer,
    session?.sessionId,
    session?.messages,
    session?.hasMoreMessages,
    loadingOlderMessages,
    measureMessageOffsetInContent,
  ]);

  if (sessionLoading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-slate-400">
        <Loader2 className="h-7 w-7 animate-spin text-indigo-500" />
        <span className="text-sm">正在加载会话记录...</span>
      </div>
    );
  }

  if (!session) {
    return renderChatWelcome({ selectedWorkspaceName, recentSessions, onFocusComposer, onOpenSession });
  }

  return (
    <div className="relative flex-1 overflow-hidden">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onTouchStart={handleUserScrollIntent}
        onWheel={handleUserScrollIntent}
        style={{ overflowAnchor: 'none' }}
        className="agy-chat-scroll h-full overflow-y-auto px-3 py-2 sm:px-6 sm:py-4"
      >
        <div ref={contentRef} className="mx-auto max-w-4xl space-y-3 pb-2 sm:space-y-5 sm:pb-6">
          <ChatHistoryHeader session={session} loading={loadingOlderMessages} onLoadOlder={triggerLoadOlder} />

          {session.messages.length === 0 && (
            <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              会话已就绪（{session.cwd}），输入你的指令开始吧。输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">/</code>{' '}
              查看命令，输入{' '}
              <code className="rounded bg-slate-200/80 px-1 py-0.5 text-slate-700 dark:bg-slate-800 dark:text-slate-200">@</code>{' '}
              引用文件。
            </div>
          )}

          {session.messages.map((msg) => msg.compaction ? (
            <div key={msg.id} data-message-id={msg.id}><CompactionCard entry={msg.compaction} /></div>
          ) : (
            <MessageBubble
              key={msg.id}
              sessionId={session.sessionId}
              message={msg}
              turnRunning={isStreamingTail(session, msg)}
              cwd={session.cwd}
              clockOffsetMs={clockOffsetMs}
              onOpenFile={onOpenFile}
              onPreviewImage={onPreviewImage}
            />
          ))}

          <ChatActivity session={session} compacting={compacting} sending={sending} clockOffsetMs={clockOffsetMs} />

          {session.lastError && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-600 dark:text-rose-300">
              {session.lastError}
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        onPointerDown={handleScrollBtnPointerDown}
        onMouseDown={handleScrollBtnMouseDown}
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

function renderChatWelcome({
  selectedWorkspaceName,
  recentSessions,
  onFocusComposer,
  onOpenSession,
}: Pick<ChatAreaProps, 'selectedWorkspaceName' | 'recentSessions' | 'onFocusComposer' | 'onOpenSession'>) {
  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto px-4 py-6 sm:py-8">
      <div className="my-auto w-full max-w-lg space-y-5 text-center sm:space-y-6">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--color-line-strong,rgba(148,163,184,0.25))] bg-[var(--okw-surface,rgba(99,102,241,0.08))] shadow-lg backdrop-blur-md">
          <OkwHexMark className="h-8 w-8" />
        </div>
        <div>
          <h2 className="text-lg font-semibold">
            工作空间：{selectedWorkspaceName || '未选择'}
          </h2>
          <p className="mt-1 text-xs leading-relaxed opacity-65">
            可直接先在下方选好模型、思考强度与执行模式，发送首条消息时才会正式创建会话（不会产生空会话）
          </p>
        </div>

        <div className="flex justify-center">
          <button
            type="button"
            onClick={onFocusComposer}
            className="okw-btn-new-chat inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium shadow-sm transition active:scale-[0.98]"
          >
            <MessageSquarePlus className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            在 {selectedWorkspaceName || '当前目录'} 开始对话
          </button>
        </div>

        {recentSessions.length > 0 && (
          <div className="space-y-2 text-left">
            <div className="text-xs font-medium opacity-60">
              最近会话
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {recentSessions.slice(0, 4).map((s) => (
                <a
                  key={s.sessionId}
                  href={`#s=${encodeURIComponent(s.sessionId)}`}
                  onClick={(e) => {
                    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    e.preventDefault();
                    onOpenSession(s.sessionId, s.cwd);
                  }}
                  className="okw-glass-card block rounded-xl border p-3 text-left transition hover:border-[var(--okw-accent-line,rgba(99,102,241,0.5))]"
                >
                  <div className="line-clamp-2 text-xs font-medium">
                    {s.title}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] opacity-55">
                    <span className="min-w-0 truncate">{s.workspaceName}</span>
                    <span className="flex shrink-0 items-center gap-1 font-mono">
                      {s.size && (
                        <>
                          <span>{s.size}</span>
                          <span className="opacity-50">·</span>
                        </>
                      )}
                      <span>{formatRelativeTime(s.updatedAt)}</span>
                    </span>
                  </div>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ChatHistoryHeader({ session, loading, onLoadOlder }: {
  session: SessionSnapshot;
  loading: boolean;
  onLoadOlder: () => void;
}) {
  const count = session.messages.length;
  if (count === 0) return null;
  if (!session.hasMoreMessages) {
    const total = session.totalMessages ?? count;
    return total > 6 ? (
      <div className="text-center text-[11px] text-slate-400 dark:text-slate-500">
        已显示全部 {total} 条记录
      </div>
    ) : null;
  }

  return (
    <div className="flex justify-center">
      <button
        type="button"
        onClick={onLoadOlder}
        disabled={loading}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-xs transition hover:border-indigo-400/60 hover:text-indigo-600 disabled:opacity-60 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:text-indigo-300"
      >
        {loading ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
            <span>正在加载更早记录...</span>
          </>
        ) : (
          <>
            <ArrowUp className="h-3.5 w-3.5" />
            <span>
              加载更早记录
              {typeof session.totalMessages === 'number' && session.totalMessages > count
                ? `（还有 ${session.totalMessages - count} 条）`
                : ''}
            </span>
          </>
        )}
      </button>
    </div>
  );
}

function isStreamingTail(session: SessionSnapshot, message: ChatMessage): boolean {
  return session.isRunning && session.messages.at(-1) === message;
}

interface MessageBubbleProps {
  sessionId: string;
  message: ChatMessage;
  turnRunning: boolean;
  cwd: string;
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
}

const MessageBubble = React.memo(function MessageBubble(props: MessageBubbleProps) {
  const { message, onOpenFile, onPreviewImage } = props;
  if (message.role === 'user') {
    const userTimeLabel = formatMessageTime(message.timestamp);
    return (
      <div data-message-id={message.id} className="flex flex-col items-end">
        <div className="okw-user-bubble max-w-[88%] space-y-2 rounded-xl border px-3 py-2 text-sm shadow-xs selection:bg-blue-500/30 sm:max-w-[78%] sm:px-4 sm:py-2.5">
          {message.blocks.map((block) => {
            if (block.kind === 'text') {
              return (
                <div key={block.id} className="whitespace-pre-wrap break-words leading-relaxed">
                  {block.text}
                </div>
              );
            }
            if (block.kind === 'image') {
              const imgSrc = block.attachmentId
                ? api.getAttachmentUrl(block.attachmentId)
                : block.data
                  ? `data:${block.mimeType};base64,${block.data}`
                  : '';
              const downloadUrl = block.attachmentId ? api.getAttachmentUrl(block.attachmentId, true) : undefined;
              const name = block.name || '图片附件';
              return (
                <InlineImage
                  key={block.id}
                  image={{ src: imgSrc, name, size: block.size, downloadUrl }}
                  alt={name}
                  caption={block.name}
                  onOpen={onPreviewImage}
                />
              );
            }
            if (block.kind === 'file') {
              const sizeStr = formatAttachmentSize(block.size);
              if (block.isText && block.attachmentId) {
                return (
                  <button
                    key={block.id}
                    type="button"
                    onClick={(e) => onOpenFile({ path: block.name, attachmentId: block.attachmentId }, e.currentTarget)}
                    className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                    title="点击懒加载预览文件内容"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                      <FileText className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{block.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        {sizeStr && <span className="font-mono">{sizeStr}</span>}
                        {sizeStr && <span className="opacity-50">·</span>}
                        <span>点击预览</span>
                      </div>
                    </div>
                  </button>
                );
              }
              if (block.attachmentId) {
                const isVideo =
                  getMediaKindFromPath(block.name) === 'video' ||
                  block.mimeType?.toLowerCase().startsWith('video/');
                if (isVideo) {
                  return (
                    <div
                      key={block.id}
                      className="w-full max-w-sm overflow-hidden rounded-xl border border-[#c7dffb] bg-white/80 dark:border-[#2e456b] dark:bg-slate-900/75"
                    >
                      <video
                        src={api.getAttachmentUrl(block.attachmentId)}
                        controls
                        playsInline
                        preload="metadata"
                        aria-label={block.name}
                        className="okw-workspace-video max-h-60 w-full"
                      />
                      <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <Film className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                          <span className="truncate font-medium">{block.name}</span>
                        </span>
                        <a
                          href={api.getAttachmentUrl(block.attachmentId, true)}
                          download={block.name}
                          className="inline-flex shrink-0 items-center gap-1 text-[11px] opacity-75 hover:opacity-100"
                          title="下载视频"
                        >
                          {sizeStr && <span className="font-mono">{sizeStr}</span>}
                          <Download className="h-3.5 w-3.5" />
                        </a>
                      </div>
                    </div>
                  );
                }
                return (
                  <a
                    key={block.id}
                    href={api.getAttachmentUrl(block.attachmentId, true)}
                    download={block.name}
                    className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                    title="点击下载附件"
                  >
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                      <Download className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{block.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        {sizeStr && <span className="font-mono">{sizeStr}</span>}
                        {sizeStr && <span className="opacity-50">·</span>}
                        <span>点击下载</span>
                      </div>
                    </div>
                  </a>
                );
              }
              return (
                <div
                  key={block.id}
                  className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-xs text-slate-700 dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-200"
                >
                  <FileText className="h-4 w-4 shrink-0" />
                  <span className="truncate">{block.name}</span>
                </div>
              );
            }
            return null;
          })}
        </div>
        {userTimeLabel && (
          <div className="mt-1 px-1">
            <TimingPopover
              kind="user"
              align="right"
              label={userTimeLabel}
              timestamp={message.timestamp}
              timingSource={message.timingSource}
            />
          </div>
        )}
      </div>
    );
  }
  return <AssistantMessageBubble {...props} />;
});

function GenerationStats({ modelCall }: { modelCall?: ModelCallStepMetric }) {
  if (!modelCall) return null;
  return (
    <div className="okw-request-metrics px-1" data-generation-stats title={GENERATION_METRICS_HINT}>
      {formatStepUsage({ modelCall })}
    </div>
  );
}

function AssistantMessageBubble({
  sessionId, message, turnRunning, cwd, clockOffsetMs, onOpenFile, onPreviewImage,
}: MessageBubbleProps) {
  const hasFinalTextCard = message.blocks.some((b) => b.kind === 'text' && b.isTurnFinal);
  const turnSummaryLabel =
    !hasFinalTextCard && message.durationMs !== undefined
      ? formatAssistantTimingLabel({
          timestamp: message.completedAt || message.timestamp,
          durationMs: message.durationMs,
          isTurnFinal: true,
          turnStatus: message.turnStatus,
        })
      : '';

  return (
    <div data-message-id={message.id} className="agy-assistant-message relative min-w-0 space-y-2 ps-7 sm:space-y-2.5 sm:ps-10">
      <div className="absolute start-0 top-0.5">
        <OkwHexMark className="size-5 sm:size-7" />
      </div>
      {message.blocks.map((block, index) => {
        if (block.kind === 'thought') {
          return (
            <React.Fragment key={block.id}>
              <ThoughtCard
                text={block.text}
                startedAt={block.startedAt}
                completedAt={block.completedAt}
                durationMs={block.durationMs}
                clockOffsetMs={clockOffsetMs}
              />
              <GenerationStats modelCall={block.modelCall} />
            </React.Fragment>
          );
        }
        if (block.kind === 'tool') {
          return (
            <React.Fragment key={block.id}>
              <ToolCard
                sessionId={sessionId}
                tool={block.tool}
                cwd={cwd}
                clockOffsetMs={clockOffsetMs}
                onOpenFile={onOpenFile}
              />
              <GenerationStats modelCall={block.tool.modelCall} />
            </React.Fragment>
          );
        }
        if (block.kind === 'plan') {
          return <PlanCard key={block.id} entries={block.entries} />;
        }
        if (block.kind === 'text') {
          return (
            <AssistantTextCard
              key={block.id}
              text={block.text}
              timestamp={block.timestamp}
              elapsedMs={block.elapsedMs}
              waitMs={block.waitMs}
              isTurnFinal={block.isTurnFinal}
              timingSource={block.timingSource}
              turnStatus={block.isTurnFinal ? message.turnStatus : undefined}
              showBlockStats={!turnRunning || block.timestamp !== undefined || index < message.blocks.length - 1}
              stepUsage={block.stepUsage}
              requestMetrics={block.isTurnFinal ? message.requestMetrics : undefined}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onPreviewImage={onPreviewImage}
            />
          );
        }
        return null;
      })}
      {(turnSummaryLabel || (!hasFinalTextCard && Boolean(message.requestMetrics?.length))) && (
        <div className="agy-assistant-footer agy-turn-summary relative flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1 pt-0.5">
          {turnSummaryLabel && (
            <TimingPopover
              kind="assistant"
              align="left"
              emphasized
              label={turnSummaryLabel}
              timestamp={message.completedAt || message.timestamp}
              durationMs={message.durationMs}
              waitMs={message.waitMs}
              isTurnFinal
              timingSource={message.timingSource}
              turnStatus={message.turnStatus}
            />
          )}
          {!hasFinalTextCard && <RequestMetricsList requests={message.requestMetrics} />}
        </div>
      )}
    </div>
  );
}

const AssistantTextCard = React.memo(function AssistantTextCard({
  text,
  timestamp,
  elapsedMs,
  waitMs,
  isTurnFinal,
  timingSource,
  turnStatus,
  showBlockStats,
  stepUsage,
  requestMetrics,
  cwd,
  onOpenFile,
  onPreviewImage,
}: {
  text: string;
  timestamp?: string;
  elapsedMs?: number;
  waitMs?: number;
  isTurnFinal?: boolean;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  showBlockStats: boolean;
  stepUsage?: AssistantStepUsage;
  requestMetrics?: TurnRequestMetrics[];
  cwd: string;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
}) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const timingLabel = formatAssistantTimingLabel({
    timestamp,
    durationMs: elapsedMs,
    isTurnFinal,
    turnStatus,
  });

  return (
    <div className="okw-assistant-prose group rounded-2xl border px-4 py-3 text-sm">
      <div className="agy-md">
        <MarkdownContent text={text} onOpenFile={onOpenFile} onPreviewImage={onPreviewImage} cwd={cwd} />
      </div>
      <div className="agy-assistant-footer relative mt-0.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 border-[var(--color-line,rgba(148,163,184,0.16))] sm:mt-2 sm:gap-2 sm:border-t sm:pt-1.5">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 sm:gap-x-3">
          {timingLabel && (
            <TimingPopover
              kind="assistant"
              align="left"
              emphasized={Boolean(isTurnFinal)}
              label={timingLabel}
              timestamp={timestamp}
              durationMs={elapsedMs}
              waitMs={waitMs}
              isTurnFinal={Boolean(isTurnFinal)}
              timingSource={timingSource}
              turnStatus={turnStatus}
            />
          )}
          {showBlockStats && (
            <span className="okw-request-metrics" data-block-stats title={GENERATION_METRICS_HINT}>
              {formatStepUsage(stepUsage)}
            </span>
          )}
          <RequestMetricsList requests={requestMetrics} />
        </div>
        <button
          type="button"
          onClick={handleCopy}
          className="ms-auto inline-flex shrink-0 items-center justify-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 active:scale-95 max-sm:min-h-8 max-sm:min-w-11 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          title="复制本条回复"
          aria-label={copied ? '已复制' : '复制本条回复'}
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
          <span className="hidden sm:inline">{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
    </div>
  );
});

const ThoughtCard = React.memo(function ThoughtCard({
  text,
  startedAt,
  completedAt,
  durationMs,
  clockOffsetMs,
}: {
  text: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  clockOffsetMs: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const isThoughtRunning = Boolean(startedAt && !completedAt && durationMs === undefined);
  const thoughtDurationLabel = !isThoughtRunning ? formatDuration(durationMs) : '';
  const thoughtTimingTitle =
    startedAt && completedAt
      ? `${formatFullLocalTime(startedAt)} → ${formatFullLocalTime(completedAt)}`
      : startedAt
        ? `开始于 ${formatFullLocalTime(startedAt)}`
        : undefined;

  return (
    <div className="okw-glass-card rounded-xl border">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs opacity-75 transition hover:opacity-100"
      >
        {isThoughtRunning ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-purple-400" />
        ) : (
          <Brain className="h-3.5 w-3.5 shrink-0 text-purple-400" />
        )}
        <span className="shrink-0 font-medium">思考过程</span>
        <span className="min-w-0 flex-1 truncate text-[11px] opacity-70">
          ({text.length} 字符)
        </span>
        {isThoughtRunning && startedAt ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-sky-500 dark:text-sky-400"
            title={thoughtTimingTitle}
          >
            <LiveElapsed startedAt={startedAt} clockOffsetMs={clockOffsetMs} />
          </span>
        ) : thoughtDurationLabel ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500"
            title={thoughtTimingTitle}
          >
            {thoughtDurationLabel}
          </span>
        ) : null}
        <span className="shrink-0">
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

function formatSubagentDispatchStatus(status: string): string {
  switch (status) {
    case 'pending':
      return '派发工具待执行';
    case 'in_progress':
      return '派发工具执行中';
    case 'completed':
    case 'done':
      return '派发工具记录已结束 · 子任务当前状态未知';
    case 'failed':
    case 'error':
      return '派发工具失败 · 子任务当前状态未知';
    case 'cancelled':
    case 'canceled':
      return '派发工具已取消 · 子任务当前状态未知';
    default:
      return '派发工具状态未知';
  }
}

function ToolCardStatusIcon({ done, failed, neutral }: { done: boolean; failed: boolean; neutral: boolean }) {
  if (failed) return <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" aria-hidden="true" />;
  if (neutral) return <Circle className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />;
  if (done) return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-hidden="true" />;
  return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" aria-hidden="true" />;
}

function ToolCardTiming({ tool, live, clockOffsetMs }: { tool: ToolCallItem; live: boolean; clockOffsetMs: number }) {
  const { startedAt, completedAt, durationMs } = tool;
  const title = startedAt && completedAt
    ? `${formatFullLocalTime(startedAt)} → ${formatFullLocalTime(completedAt)}`
    : startedAt ? `开始于 ${formatFullLocalTime(startedAt)}` : undefined;
  if (live && startedAt) {
    return (
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-sky-500 dark:text-sky-400" title={title}>
        <LiveElapsed startedAt={startedAt} clockOffsetMs={clockOffsetMs} />
      </span>
    );
  }
  const duration = live ? '' : formatDuration(durationMs);
  return duration ? (
    <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500" title={title}>
      {duration}
    </span>
  ) : null;
}

function commandExitResult(output: unknown) {
  if (!output || typeof output !== 'object' || !('exit_code' in output)) return null;
  const code = output.exit_code;
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return null;
  const done = code === 0;
  return { code, done, failed: !done, neutral: false, label: `${done ? '成功' : '失败'} · 退出码 ${code}` };
}

type ToolCardData = ToolCallItem & { summaryOutput?: unknown };

function toolCardStatus(tool: ToolCardData, status: string) {
  const done = ['completed', 'done'].includes(status);
  const cancelled = ['cancelled', 'canceled'].includes(status);
  const failed = cancelled || ['failed', 'error'].includes(status);
  if (tool.name === 'run_command') {
    const result = commandExitResult(tool.rawOutput) ?? commandExitResult(tool.summaryOutput);
    if (failed) {
      const label = `${cancelled ? '调用已取消' : '调用失败'}${result ? ` · 退出码 ${result.code}` : ''}`;
      return { done: false, failed, neutral: false, label };
    }
    if (!done) return { done: false, failed: false, neutral: false, label: '' };
    return result ?? { done: false, failed: false, neutral: true, label: '调用结束 · 退出码未知' };
  }
  const neutral = tool.name === 'invoke_subagent' && status !== 'in_progress';
  return { done, failed, neutral, label: '' };
}

function ToolCardHeader({ tool, result, cwd, expanded, clockOffsetMs, onToggle }: {
  tool: ToolCallItem;
  result: ReturnType<typeof toolCardStatus>;
  cwd: string;
  expanded: boolean;
  clockOffsetMs: number;
  onToggle: () => void;
}) {
  const { done, failed, neutral, label } = result;
  const isDispatch = tool.name === 'invoke_subagent';
  const live = !done && !failed && !tool.completedAt && !neutral;
  const displayTitle = formatToolCardTitle(tool.title, cwd, tool.name, tool.kind);
  return (
    <>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-[var(--color-hover,rgba(148,163,184,0.1))]"
      >
        <ToolCardStatusIcon done={done} failed={failed} neutral={neutral} />
        <span title={tool.name} className="max-w-[40%] shrink-0 truncate rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {isDispatch ? '后台子代理派发请求' : formatToolDisplayName(tool.name)}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300" title={tool.title}>
          {displayTitle}
        </span>
        {label && !expanded && <span className="sr-only">{label}</span>}
        <ToolCardTiming tool={tool} live={live} clockOffsetMs={clockOffsetMs} />
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
      </button>
      {isDispatch && (
        <p role="status" className="px-3 pb-2 text-[11px] leading-relaxed text-slate-600 min-[360px]:ps-14 dark:text-slate-300">
          {formatSubagentDispatchStatus((tool.status || '').toLowerCase())}
        </p>
      )}
    </>
  );
}

export function resolveToolCardData(tool: ToolCallItem, detail: ToolCallItem | null): ToolCardData {
  if (!tool.detailOmitted || detail?.toolCallId !== tool.toolCallId) return tool;
  const { rawInput, rawOutput, content, locations } = detail;
  return { ...tool, summaryOutput: tool.rawOutput, rawInput, rawOutput, content, locations };
}

export const ToolCard = React.memo(function ToolCard({
  sessionId,
  tool,
  cwd,
  clockOffsetMs,
  onOpenFile,
}: {
  sessionId: string;
  tool: ToolCallItem;
  cwd: string;
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detailTool, setDetailTool] = useState<ToolCallItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const lastAttemptKeyRef = useRef<string | null>(null);

  // Lazy-fetch stripped tool payload when expanded, and re-fetch if tool status transitions (e.g. in_progress -> completed)
  useEffect(() => {
    if (!expanded || !tool.detailOmitted) return;
    const targetKey = `${sessionId}:${tool.toolCallId}:${tool.status || ''}:${retrySeq}`;
    if (lastAttemptKeyRef.current === targetKey) return;
    lastAttemptKeyRef.current = targetKey;
    let cancelled = false;
    let settled = false;
    setDetailLoading(true);
    setDetailError(null);
    void api
      .getToolCallDetail(sessionId, tool.toolCallId, cwd)
      .then((res) => {
        if (!cancelled) setDetailTool(res.tool);
      })
      .catch((err) => {
        if (!cancelled) setDetailError(err instanceof Error ? err.message : '加载工具详情失败');
      })
      .finally(() => {
        settled = true;
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      if (!settled && lastAttemptKeyRef.current === targetKey) {
        lastAttemptKeyRef.current = null;
      }
    };
  }, [expanded, tool.detailOmitted, tool.toolCallId, tool.status, sessionId, cwd, retrySeq]);

  const effectiveTool = resolveToolCardData(tool, detailTool);
  const result = toolCardStatus(effectiveTool, (effectiveTool.status || '').toLowerCase());

  return (
    <div className="okw-glass-card overflow-hidden rounded-xl border">
      <ToolCardHeader tool={effectiveTool} result={result} cwd={cwd} expanded={expanded} clockOffsetMs={clockOffsetMs} onToggle={() => setExpanded((v) => !v)} />

      {expanded && (
        <div className="space-y-2 border-t border-slate-200 p-3 text-xs dark:border-slate-800">
          {result.label && (
            <p role="status" className="tabular-nums text-slate-600 dark:text-slate-300">{result.label}</p>
          )}
          {detailLoading && (
            <div className="flex items-center gap-2 py-1 text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
              <span>正在加载工具详情...</span>
            </div>
          )}

          {detailError && !detailLoading && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-rose-600 dark:text-rose-300">
              <span className="truncate">{detailError}</span>
              <button
                type="button"
                onClick={() => setRetrySeq((n) => n + 1)}
                className="shrink-0 rounded bg-rose-500/20 px-2 py-0.5 font-medium hover:bg-rose-500/30"
              >
                重试
              </button>
            </div>
          )}

          <ToolCardContent tool={effectiveTool} cwd={cwd} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  );
});

function ToolCardContent({ tool, cwd, onOpenFile }: {
  tool: ToolCallItem;
  cwd: string;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}) {
  return (
    <>
      {tool.locations && tool.locations.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {tool.locations.map((loc, idx) => (
            <button
              key={idx}
              type="button"
              onClick={(e) => onOpenFile({ path: loc.path, cwd, startLine: loc.line, endLine: loc.line }, e.currentTarget)}
              className="rounded bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-300"
              title={loc.path}
            >
              {toDisplayRelativePath(loc.path, cwd)}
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
                    <div
                      className="bg-slate-800 px-2.5 py-1 font-mono text-[10px] text-slate-300"
                      title={item.path}
                    >
                      Diff: {toDisplayRelativePath(item.path, cwd)}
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
            {formatToolPayload(tool.rawOutput, tool.name === 'run_command')}
          </pre>
        </div>
      )}
    </>
  );
}

const PlanCard = React.memo(function PlanCard({ entries }: { entries: PlanEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="okw-glass-card rounded-xl border border-[var(--okw-accent-line,rgba(99,102,241,0.28))] p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--okw-accent,#6366f1)]">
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
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-45" />
              )}
              <span className={st === 'completed' || st === 'done' ? 'line-through opacity-50' : ''}>
                {entry.content}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function formatToolPayload(val: unknown, showFullOutput = false): string {
  const limit = showFullOutput ? undefined : 6000;
  if (typeof val === 'string') return val.slice(0, limit);
  if (val && typeof val === 'object' && 'output' in val && typeof val.output === 'string') {
    return val.output.slice(0, limit);
  }
  try {
    return JSON.stringify(val, null, 2).slice(0, limit);
  } catch {
    return String(val);
  }
}
