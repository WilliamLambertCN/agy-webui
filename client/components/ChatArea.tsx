import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  Image as ImageIcon,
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
  formatRequestMetricsSummary,
  formatTokens,
} from '../lib/format';
import type { ImagePreviewTarget } from './ImageLightbox';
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
    const prefix = opts.isTurnFinal ? '总耗时' : '已耗时';
    const suffix = opts.isTurnFinal ? formatTurnStatusSuffix(opts.turnStatus) : '';
    parts.push(`${prefix} ${durText}${suffix}`);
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
        className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] tabular-nums transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 ${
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

function RequestMetricsLine({ metrics }: { metrics?: TurnRequestMetrics }) {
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

  if (!metrics) return null;
  const summary = formatRequestMetricsSummary(metrics);

  return (
    <div ref={wrapRef} className="relative inline-flex max-w-full">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setPinnedOpen((v) => !v);
        }}
        className="okw-request-metrics text-left transition hover:opacity-100"
        title="点击查看本轮 TTFT、TPS、缓存命中与 Token 明细"
      >
        {summary}
      </button>
      {pinnedOpen && (
        <div
          role="tooltip"
          className="absolute bottom-full left-0 z-30 mb-1.5 w-64 space-y-1 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-[11px] text-slate-600 shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300"
        >
          <div className="font-medium text-slate-800 dark:text-slate-100">模型请求统计</div>
          {metrics.model && (
            <div className="flex items-center justify-between gap-2">
              <span className="opacity-65">模型</span>
              <span className="truncate font-mono">{metrics.model}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="opacity-65">首字延迟 (TTFT)</span>
            <span className="font-mono">{typeof metrics.ttftMs === 'number' ? `${(metrics.ttftMs / 1000).toFixed(2)} s` : '—'}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="opacity-65">平均 TPS</span>
            <span className="font-mono">{typeof metrics.tps === 'number' ? `${metrics.tps.toFixed(1)} tok/s` : '—'}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="opacity-65">缓存命中率</span>
            <span className="font-mono">
              {typeof metrics.cacheHitRate === 'number' ? `${(metrics.cacheHitRate * 100).toFixed(2)}%` : '—'}
            </span>
          </div>
          {typeof metrics.llmDurationMs === 'number' && (
            <div className="flex items-center justify-between gap-2">
              <span className="opacity-65">模型生成净耗时</span>
              <span className="font-mono">{(metrics.llmDurationMs / 1000).toFixed(2)} s</span>
            </div>
          )}
          {(metrics.outputTokens !== undefined || metrics.thoughtTokens !== undefined) && (
            <div className="flex items-center justify-between gap-2">
              <span className="opacity-65">输出 tokens</span>
              <span className="font-mono">
                {metrics.outputTokens !== undefined ? formatTokens(metrics.outputTokens) : '—'}
                {metrics.thoughtTokens !== undefined && metrics.thoughtTokens > 0
                  ? ` (含思考 ${formatTokens(metrics.thoughtTokens)})`
                  : ''}
              </span>
            </div>
          )}
          {(metrics.inputTokens !== undefined || metrics.cacheReadTokens !== undefined) && (
            <div className="flex items-center justify-between gap-2">
              <span className="opacity-65">输入 (未命中 / 缓存)</span>
              <span className="font-mono">
                {metrics.inputTokens !== undefined ? formatTokens(metrics.inputTokens) : '—'} /{' '}
                {metrics.cacheReadTokens !== undefined ? formatTokens(metrics.cacheReadTokens) : '—'}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ChatAreaProps {
  session: SessionSnapshot | null;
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

  return (
    <div className="relative flex-1 overflow-hidden">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onTouchStart={handleUserScrollIntent}
        onWheel={handleUserScrollIntent}
        style={{ overflowAnchor: 'none' }}
        className="h-full overflow-y-auto px-3 py-4 sm:px-6"
      >
        <div ref={contentRef} className="mx-auto max-w-4xl space-y-5 pb-6">
          {session.messages.length > 0 && session.hasMoreMessages && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={triggerLoadOlder}
                disabled={loadingOlderMessages}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-600 shadow-xs transition hover:border-indigo-400/60 hover:text-indigo-600 disabled:opacity-60 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:border-indigo-500/50 dark:hover:text-indigo-300"
              >
                {loadingOlderMessages ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                    <span>正在加载更早记录...</span>
                  </>
                ) : (
                  <>
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span>
                      加载更早记录
                      {typeof session.totalMessages === 'number' && session.totalMessages > session.messages.length
                        ? `（还有 ${session.totalMessages - session.messages.length} 条）`
                        : ''}
                    </span>
                  </>
                )}
              </button>
            </div>
          )}

          {session.messages.length > 0 &&
            !session.hasMoreMessages &&
            (session.totalMessages ?? session.messages.length) > 6 && (
              <div className="text-center text-[11px] text-slate-400 dark:text-slate-500">
                已显示全部 {session.totalMessages ?? session.messages.length} 条记录
              </div>
            )}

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
              <MessageBubble
                key={msg.id}
                sessionId={session.sessionId}
                message={msg}
                cwd={session.cwd}
                clockOffsetMs={clockOffsetMs}
                onOpenFile={onOpenFile}
                onPreviewImage={onPreviewImage}
              />
            ))
          )}

          {session.isRunning && (() => {
            const waitingForUser =
              (session.pendingPermissions?.length || 0) + (session.pendingElicitations?.length || 0) > 0;
            return (
              <div
                className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${
                  waitingForUser
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-sky-500 dark:text-sky-400'
                }`}
              >
                {waitingForUser ? (
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                )}
                <span>
                  {waitingForUser
                    ? '等待你的确认...'
                    : 'Agent 正在执行中...'}
                </span>
                {session.turnStartedAt && (
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <span className="opacity-60">·</span>
                    <span>已耗时</span>
                    <LiveElapsed startedAt={session.turnStartedAt} clockOffsetMs={clockOffsetMs} />
                  </span>
                )}
                {!waitingForUser && (
                  <span className="text-[11px] opacity-75">（可直接发消息插话，或点击下方停止）</span>
                )}
              </div>
            );
          })()}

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

const MessageBubble = React.memo(function MessageBubble({
  sessionId,
  message,
  cwd,
  clockOffsetMs,
  onOpenFile,
  onPreviewImage,
}: {
  sessionId: string;
  message: ChatMessage;
  cwd: string;
  clockOffsetMs: number;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
}) {
  if (message.role === 'user') {
    const userTimeLabel = formatMessageTime(message.timestamp);
    return (
      <div data-message-id={message.id} className="flex flex-col items-end">
        <div className="okw-user-bubble max-w-[90%] space-y-2 rounded-xl border px-4 py-2.5 text-sm shadow-xs selection:bg-blue-500/30 sm:max-w-[78%]">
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
              const sizeStr = formatAttachmentSize(block.size);
              return (
                <button
                  key={block.id}
                  type="button"
                  disabled={!imgSrc}
                  onClick={() => {
                    if (!imgSrc) return;
                    onPreviewImage({
                      src: imgSrc,
                      name: block.name || '图片附件',
                      size: block.size,
                      downloadUrl,
                    });
                  }}
                  className="flex w-full max-w-xs items-center gap-2.5 rounded-xl border border-[#c7dffb] bg-white/80 px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-white active:scale-[0.99] disabled:opacity-60 dark:border-[#2e456b] dark:bg-slate-900/65 dark:text-slate-100 dark:hover:bg-slate-900"
                  title="点击懒加载查看原图"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#dcecfc] dark:bg-slate-800">
                    <ImageIcon className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{block.name || '图片附件'}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                      {sizeStr && <span className="font-mono">{sizeStr}</span>}
                      {sizeStr && <span className="opacity-50">·</span>}
                      <span>点击查看原图</span>
                    </div>
                  </div>
                </button>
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
    <div data-message-id={message.id} className="relative space-y-2.5 pl-8 sm:pl-10">
      <div className="absolute top-0.5 left-0">
        <OkwHexMark className="h-6 w-6 sm:h-7 sm:w-7" />
      </div>
      {message.blocks.map((block) => {
        if (block.kind === 'thought') {
          return (
            <ThoughtCard
              key={block.id}
              text={block.text}
              startedAt={block.startedAt}
              completedAt={block.completedAt}
              durationMs={block.durationMs}
              clockOffsetMs={clockOffsetMs}
            />
          );
        }
        if (block.kind === 'tool') {
          return (
            <ToolCard
              key={block.id}
              sessionId={sessionId}
              tool={block.tool}
              cwd={cwd}
              clockOffsetMs={clockOffsetMs}
              onOpenFile={onOpenFile}
            />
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
              metrics={block.isTurnFinal ? message.metrics : undefined}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onPreviewImage={onPreviewImage}
            />
          );
        }
        return null;
      })}
      {(turnSummaryLabel || (!hasFinalTextCard && message.metrics)) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1 pt-0.5">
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
          {!hasFinalTextCard && <RequestMetricsLine metrics={message.metrics} />}
        </div>
      )}
    </div>
  );
});

const AssistantTextCard = React.memo(function AssistantTextCard({
  text,
  timestamp,
  elapsedMs,
  waitMs,
  isTurnFinal,
  timingSource,
  turnStatus,
  metrics,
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
  metrics?: TurnRequestMetrics;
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
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-line,rgba(148,163,184,0.16))] pt-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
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
          {metrics && <RequestMetricsLine metrics={metrics} />}
        </div>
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

const ToolCard = React.memo(function ToolCard({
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

  const matchedDetail = detailTool && detailTool.toolCallId === tool.toolCallId ? detailTool : null;
  const effectiveTool: ToolCallItem = !tool.detailOmitted
    ? tool
    : matchedDetail
      ? { ...matchedDetail, status: tool.status, title: tool.title || matchedDetail.title }
      : tool;

  const statusLower = (tool.status || '').toLowerCase();
  const isDone = statusLower === 'completed' || statusLower === 'done';
  const isFailed =
    statusLower === 'failed' || statusLower === 'error' || statusLower === 'cancelled' || statusLower === 'canceled';
  const isToolRunning = !isDone && !isFailed && !tool.completedAt;
  const toolDurationLabel = !isToolRunning ? formatDuration(tool.durationMs) : '';
  const toolTimingTitle =
    tool.startedAt && tool.completedAt
      ? `${formatFullLocalTime(tool.startedAt)} → ${formatFullLocalTime(tool.completedAt)}`
      : tool.startedAt
        ? `开始于 ${formatFullLocalTime(tool.startedAt)}`
        : undefined;

  const statusIcon = isDone ? (
    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
  ) : isFailed ? (
    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
  ) : (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
  );

  const displayTitle = formatToolCardTitle(tool.title, cwd, tool.name, tool.kind);

  return (
    <div className="okw-glass-card overflow-hidden rounded-xl border">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-[var(--color-hover,rgba(148,163,184,0.1))]"
      >
        {statusIcon}
        <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {tool.name}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300"
          title={tool.title}
        >
          {displayTitle}
        </span>
        {isToolRunning && tool.startedAt ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-sky-500 dark:text-sky-400"
            title={toolTimingTitle}
          >
            <LiveElapsed startedAt={tool.startedAt} clockOffsetMs={clockOffsetMs} />
          </span>
        ) : toolDurationLabel ? (
          <span
            className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-slate-500"
            title={toolTimingTitle}
          >
            {toolDurationLabel}
          </span>
        ) : null}
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-slate-200 p-3 text-xs dark:border-slate-800">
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

          {effectiveTool.locations && effectiveTool.locations.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {effectiveTool.locations.map((loc, idx) => (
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

          {effectiveTool.rawInput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Input
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(effectiveTool.rawInput)}
              </pre>
            </div>
          )}

          {effectiveTool.content && effectiveTool.content.length > 0 && (
            <div className="space-y-1.5">
              {effectiveTool.content.map((item, idx) => {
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

          {effectiveTool.rawOutput !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Output
              </div>
              <pre className="max-h-64 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-200">
                {formatToolPayload(effectiveTool.rawOutput)}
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
