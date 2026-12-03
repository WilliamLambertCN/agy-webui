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
  Copy,
  Download,
  FileText,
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
  ToolCallItem,
} from '@shared/protocol';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { formatToolCardTitle, toDisplayRelativePath } from '../lib/fileLinks';
import { formatRelativeTime } from '../lib/format';
import type { ImagePreviewTarget } from './ImageLightbox';
import { MarkdownContent } from './MarkdownContent';

function formatAttachmentSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface ChatAreaProps {
  session: SessionSnapshot | null;
  sessionLoading: boolean;
  loadingOlderMessages: boolean;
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
  selectedWorkspaceName,
  recentSessions,
  onFocusComposer,
  onOpenSession,
  onLoadOlderMessages,
  onOpenFile,
  onPreviewImage,
}: ChatAreaProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const prevClientHeightRef = useRef(0);
  const smoothRafRef = useRef<number | null>(null);
  const smoothScrollingRef = useRef(false);
  const prependAnchorRef = useRef<{
    firstId: string;
    scrollHeight: number;
    scrollTop: number;
    wasPinned: boolean;
  } | null>(null);
  const autoFillRoundsRef = useRef(0);
  const currentSessionIdRef = useRef<string | undefined>(undefined);
  const onLoadOlderRef = useRef(onLoadOlderMessages);
  useEffect(() => {
    currentSessionIdRef.current = session?.sessionId;
  }, [session?.sessionId]);
  useEffect(() => {
    onLoadOlderRef.current = onLoadOlderMessages;
  }, [onLoadOlderMessages]);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const hasSessionContainer = !sessionLoading && Boolean(session);

  const triggerLoadOlder = () => {
    if (!session?.hasMoreMessages || loadingOlderMessages) return;
    const el = containerRef.current;
    const firstId = session.messages[0]?.id;
    if (el && firstId) {
      prependAnchorRef.current = {
        firstId,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        wasPinned: pinnedToBottomRef.current,
      };
    }
    onLoadOlderMessages();
  };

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

    // If the scroll viewport just shrank (e.g. mobile virtual keyboard opening or composer growing)
    // before ResizeObserver fires, keep pinned users anchored to the latest message instead of unpinning.
    const prevH = prevClientHeightRef.current;
    if (prevH > 0 && el.clientHeight < prevH) {
      prevClientHeightRef.current = el.clientHeight;
      if (pinnedToBottomRef.current && !smoothScrollingRef.current) {
        el.scrollTop = el.scrollHeight;
        return;
      }
    } else {
      prevClientHeightRef.current = el.clientHeight;
    }

    if (smoothScrollingRef.current) return;

    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nextPinned = dist < 90;
    pinnedToBottomRef.current = nextPinned;
    setPinnedToBottom(nextPinned);

    // Auto-load older messages when scrolling near the top (never fires while pinned at bottom or animating)
    if (
      el.scrollTop < 120 &&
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
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nextPinned = dist < 90;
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
      el.scrollTop = el.scrollHeight;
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

      if (t < 1) {
        smoothRafRef.current = window.requestAnimationFrame(step);
      } else {
        target.scrollTop = target.scrollHeight;
        smoothRafRef.current = null;
        smoothScrollingRef.current = false;
        pinnedToBottomRef.current = true;
        setPinnedToBottom(true);
      }
    };

    smoothRafRef.current = window.requestAnimationFrame(step);
  };

  // Follow container height shrinks (mobile keyboard open, composer wrap, approval bar) ONLY when already at bottom
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    prevClientHeightRef.current = el.clientHeight;
    if (typeof ResizeObserver === 'undefined') return;

    const ro = new ResizeObserver(() => {
      const nextH = el.clientHeight;
      const prevH = prevClientHeightRef.current;
      prevClientHeightRef.current = nextH;
      if (nextH < prevH && pinnedToBottomRef.current && !smoothScrollingRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasSessionContainer]);

  // Auto-scroll when messages stream in and user is pinned to bottom (never interrupts smooth scroll animation)
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !pinnedToBottomRef.current || smoothScrollingRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [session?.messages, session?.isRunning]);

  // Preserve exact visual scroll position when older messages are prepended at the top
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = containerRef.current;
    const msgs = session?.messages;
    if (!anchor || !el || !msgs || msgs.length === 0) return;
    if (msgs[0].id !== anchor.firstId && msgs.some((m) => m.id === anchor.firstId)) {
      if (anchor.wasPinned) {
        el.scrollTop = el.scrollHeight;
      } else {
        const deltaH = el.scrollHeight - anchor.scrollHeight;
        el.scrollTop = anchor.scrollTop + Math.max(0, deltaH);
      }
      prependAnchorRef.current = null;
    }
  }, [session?.messages]);

  // Jump to bottom when switching sessions or remounting the scroll container after sync/reload
  useEffect(() => {
    cancelSmoothScroll();
    prependAnchorRef.current = null;
    autoFillRoundsRef.current = 0;
    if (!hasSessionContainer) return;
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    prevClientHeightRef.current = el.clientHeight;
    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
  }, [session?.sessionId, hasSessionContainer, cancelSmoothScroll]);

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
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          wasPinned: pinnedToBottomRef.current,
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
          <img
            src="/icon.svg"
            alt="AGY"
            className="mx-auto h-14 w-14 rounded-2xl shadow-lg shadow-indigo-500/15 ring-1 ring-slate-900/10 dark:ring-indigo-500/30"
          />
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
                  <a
                    key={s.sessionId}
                    href={`#s=${encodeURIComponent(s.sessionId)}`}
                    onClick={(e) => {
                      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      onOpenSession(s.sessionId, s.cwd);
                    }}
                    className="block rounded-xl border border-slate-200 bg-white p-3 text-left transition hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-900/70"
                  >
                    <div className="line-clamp-2 text-xs font-medium text-slate-800 dark:text-slate-100">
                      {s.title}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                      <span className="min-w-0 truncate">{s.workspaceName}</span>
                      <span className="flex shrink-0 items-center gap-1 font-mono">
                        {s.size && (
                          <>
                            <span className="text-slate-400/90 dark:text-slate-500">{s.size}</span>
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
        className="h-full overflow-y-auto px-3 py-4 sm:px-6"
      >
        <div className="mx-auto max-w-4xl space-y-5 pb-6">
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
                onOpenFile={onOpenFile}
                onPreviewImage={onPreviewImage}
              />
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
  onOpenFile,
  onPreviewImage,
}: {
  sessionId: string;
  message: ChatMessage;
  cwd: string;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
}) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[90%] space-y-2 rounded-2xl rounded-tr-sm border border-[#c7dffb] bg-[#e8f3fe] px-4 py-2.5 text-sm text-slate-900 shadow-xs selection:bg-blue-500/30 dark:border-[#2a3f63] dark:bg-[#1a2942] dark:text-slate-100 dark:selection:bg-sky-400/35 sm:max-w-[78%]">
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
          return (
            <ToolCard
              key={block.id}
              sessionId={sessionId}
              tool={block.tool}
              cwd={cwd}
              onOpenFile={onOpenFile}
            />
          );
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
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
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
  sessionId,
  tool,
  cwd,
  onOpenFile,
}: {
  sessionId: string;
  tool: ToolCallItem;
  cwd: string;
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
  const isFailed = statusLower === 'failed' || statusLower === 'error' || statusLower === 'cancelled';

  const statusIcon = isDone ? (
    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
  ) : isFailed ? (
    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
  ) : (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
  );

  const displayTitle = formatToolCardTitle(tool.title, cwd, tool.name, tool.kind);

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
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300"
          title={tool.title}
        >
          {displayTitle}
        </span>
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
