import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Code2, Copy, Download, Eye, FileCode2, Film, Image as ImageIcon, Loader2, Maximize2, X } from 'lucide-react';
import type { FilePreviewRequest, FilePreviewResponse } from '@shared/protocol';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { getMediaKindFromPath, toDisplayRelativePath } from '../lib/fileLinks';
import type { ImagePreviewTarget } from './ImageLightbox';
import { MarkdownContent } from './MarkdownContent';

const MAX_HISTORY_ENTRIES = 30;
const MAX_CACHE_ENTRIES = 12;

interface FileHistoryEntry {
  id: number;
  request: FilePreviewRequest;
  savedScrollTop?: number;
  savedRenderMd?: boolean;
  lastClickedLinkIndex?: number;
}

interface FileNavState {
  sourceRequest: FilePreviewRequest | null;
  entries: FileHistoryEntry[];
  index: number;
}

interface LoadedFileView {
  entryId: number;
  data: FilePreviewResponse;
}

type PendingScrollAction =
  | {
      entryId: number;
      targetRenderMd: boolean;
      mode: 'restore';
      scrollTop: number;
      flashLinkIndex?: number;
    }
  | { entryId: number; targetRenderMd: boolean; mode: 'highlight' }
  | { entryId: number; targetRenderMd: boolean; mode: 'top' };

interface FileViewerDrawerProps {
  request: FilePreviewRequest | null;
  onClose: () => void;
  onPreviewImage?: (img: ImagePreviewTarget) => void;
}

function getPreviewCacheKey(req: FilePreviewRequest): string | null {
  if (req.localContent) return null;
  if (req.attachmentId) return `att:${req.attachmentId}`;
  return `file:${req.cwd || ''}\0${req.path}`;
}

function setCachedPreview(
  cache: Map<string, FilePreviewResponse>,
  key: string,
  value: FilePreviewResponse
): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function getShortFileName(req: FilePreviewRequest | undefined): string {
  if (!req?.path) return '';
  const norm = req.path.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = norm.split('/').pop() || norm;
  return req.startLine ? `${base}:L${req.startLine}` : base;
}

export function FileViewerDrawer({ request, onClose, onPreviewImage }: FileViewerDrawerProps) {
  const [navState, setNavState] = useState<FileNavState>(() =>
    request
      ? { sourceRequest: request, entries: [{ id: 1, request }], index: 0 }
      : { sourceRequest: null, entries: [], index: -1 }
  );
  const [loadedView, setLoadedView] = useState<LoadedFileView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mediaDims, setMediaDims] = useState<{ width: number; height: number } | null>(null);
  const [mediaLoadError, setMediaLoadError] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<'relative' | 'full' | null>(null);
  const [renderMd, setRenderMd] = useState(false);
  const [pathPopoverOpen, setPathPopoverOpen] = useState(false);
  const [entered, setEntered] = useState(false);

  const nextEntryIdRef = useRef(2);
  const lastExternalReqRef = useRef<FilePreviewRequest | null>(request);
  const cacheRef = useRef<Map<string, FilePreviewResponse>>(new Map());
  const loadedEntryIdRef = useRef<number | null>(null);
  const renderMdRef = useRef(renderMd);
  const lastNavDirectionRef = useRef<'push' | 'back' | 'forward' | 'reset'>('reset');
  const pendingScrollRef = useRef<PendingScrollAction | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const flashedElRef = useRef<HTMLElement | null>(null);
  const codeScrollRef = useRef<HTMLDivElement | null>(null);
  const mdScrollRef = useRef<HTMLDivElement | null>(null);
  const firstHighlightRef = useRef<HTMLDivElement | null>(null);
  const pathPopoverRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const open = Boolean(request);
  const isExternalSynced = !open || navState.sourceRequest === request;
  const data = isExternalSynced ? (loadedView?.data ?? null) : null;
  const displayLoading = loading || !isExternalSynced;
  const displayError = isExternalSynced ? error : null;
  const activeEntry = isExternalSynced && navState.index >= 0 ? (navState.entries[navState.index] ?? null) : null;
  const activeRequest = isExternalSynced ? (activeEntry?.request ?? null) : request;
  const hasHistory = isExternalSynced && navState.entries.length > 1;
  const canGoBack = isExternalSynced && navState.index > 0;
  const canGoForward = isExternalSynced && navState.index >= 0 && navState.index < navState.entries.length - 1;
  const prevEntry = canGoBack ? navState.entries[navState.index - 1] : undefined;
  const nextEntry = canGoForward ? navState.entries[navState.index + 1] : undefined;

  useLayoutEffect(() => {
    renderMdRef.current = renderMd;
    loadedEntryIdRef.current = loadedView?.entryId ?? null;
  }, [renderMd, loadedView]);

  const clearReturnFlash = useCallback(() => {
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
    if (flashedElRef.current) {
      flashedElRef.current.classList.remove('agy-return-flash');
      flashedElRef.current = null;
    }
  }, []);

  useEffect(() => clearReturnFlash, [clearReturnFlash]);

  const triggerElementFlash = useCallback(
    (el: HTMLElement | null) => {
      clearReturnFlash();
      if (!el) return;
      el.classList.remove('agy-return-flash');
      // Force reflow so rapid repeated returns replay the CSS animation cleanly
      void el.offsetWidth;
      el.classList.add('agy-return-flash');
      flashedElRef.current = el;
      flashTimerRef.current = window.setTimeout(() => {
        el.classList.remove('agy-return-flash');
        if (flashedElRef.current === el) flashedElRef.current = null;
        flashTimerRef.current = null;
      }, 1550);
    },
    [clearReturnFlash]
  );

  // Reset drawer-scoped history stack & cache whenever a new external request opens or the drawer closes
  useEffect(() => {
    if (request === lastExternalReqRef.current) return;
    lastExternalReqRef.current = request;
    cacheRef.current.clear();
    clearReturnFlash();
    if (!request) {
      setPathPopoverOpen(false);
      return;
    }
    lastNavDirectionRef.current = 'reset';
    const id = nextEntryIdRef.current++;
    setNavState({ sourceRequest: request, entries: [{ id, request }], index: 0 });
  }, [request, clearReturnFlash]);

  useEffect(() => {
    if (!open) {
      setEntered(false);
      return;
    }
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [open]);

  const visible = open && entered;

  useEffect(() => {
    const el = overlayRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) el.inert = !open;
  }, [open]);

  const readCurrentScrollTop = useCallback((): number => {
    if (renderMdRef.current) {
      return mdScrollRef.current?.scrollTop || codeScrollRef.current?.scrollTop || 0;
    }
    return codeScrollRef.current?.scrollTop ?? 0;
  }, []);

  const handleNestedOpenFile = useCallback(
    (nextReq: FilePreviewRequest, sourceEl?: HTMLElement) => {
      const scrollTop = readCurrentScrollTop();
      const currentRenderMd = renderMdRef.current;
      let clickedLinkIndex: number | undefined;
      if (sourceEl && mdScrollRef.current) {
        const allLinks = Array.from(mdScrollRef.current.querySelectorAll<HTMLElement>('[data-agy-file-link]'));
        const idx = allLinks.indexOf(sourceEl);
        if (idx >= 0) clickedLinkIndex = idx;
      }

      const loadedId = loadedEntryIdRef.current;
      const pendingId = pendingScrollRef.current?.entryId ?? null;
      const nextId = nextEntryIdRef.current++;
      lastNavDirectionRef.current = 'push';
      setPathPopoverOpen(false);

      setNavState((prev) => {
        if (prev.index < 0 || !prev.entries[prev.index]) {
          return { sourceRequest: prev.sourceRequest, entries: [{ id: nextId, request: nextReq }], index: 0 };
        }
        const curr = prev.entries[prev.index];
        const canSnapshotScroll = loadedId === curr.id && pendingId !== curr.id;
        const inheritedCwd = nextReq.cwd || curr.request.cwd;
        const normalizedReq: FilePreviewRequest = inheritedCwd ? { ...nextReq, cwd: inheritedCwd } : nextReq;
        const prefix = prev.entries.slice(0, prev.index);
        const savedCurr: FileHistoryEntry = {
          ...curr,
          ...(canSnapshotScroll ? { savedScrollTop: scrollTop, savedRenderMd: currentRenderMd } : {}),
          ...(clickedLinkIndex !== undefined ? { lastClickedLinkIndex: clickedLinkIndex } : {}),
        };
        let nextEntries = [...prefix, savedCurr, { id: nextId, request: normalizedReq }];
        if (nextEntries.length > MAX_HISTORY_ENTRIES) {
          nextEntries = nextEntries.slice(-MAX_HISTORY_ENTRIES);
        }
        return { sourceRequest: prev.sourceRequest, entries: nextEntries, index: nextEntries.length - 1 };
      });
    },
    [readCurrentScrollTop]
  );

  const navigateDelta = useCallback(
    (delta: -1 | 1) => {
      const scrollTop = readCurrentScrollTop();
      const currentRenderMd = renderMdRef.current;
      const loadedId = loadedEntryIdRef.current;
      const pendingId = pendingScrollRef.current?.entryId ?? null;
      lastNavDirectionRef.current = delta < 0 ? 'back' : 'forward';
      setPathPopoverOpen(false);

      setNavState((prev) => {
        const targetIndex = prev.index + delta;
        if (targetIndex < 0 || targetIndex >= prev.entries.length || prev.index < 0) return prev;
        const curr = prev.entries[prev.index];
        const canSnapshotScroll = loadedId === curr.id && pendingId !== curr.id;
        const nextEntries = prev.entries.slice();
        if (canSnapshotScroll) {
          nextEntries[prev.index] = {
            ...curr,
            savedScrollTop: scrollTop,
            savedRenderMd: currentRenderMd,
          };
        }
        return { sourceRequest: prev.sourceRequest, entries: nextEntries, index: targetIndex };
      });
    },
    [readCurrentScrollTop]
  );

  // Load (or restore from in-drawer cache) whenever active history entry changes while open
  useEffect(() => {
    if (!open || !activeEntry) return;
    const req = activeEntry.request;
    const entryId = activeEntry.id;
    const restoreScrollTop = activeEntry.savedScrollTop;
    const restoreRenderMd = activeEntry.savedRenderMd;
    const shouldFlashLink = lastNavDirectionRef.current === 'back' ? activeEntry.lastClickedLinkIndex : undefined;

    const queueLoadedView = (res: FilePreviewResponse) => {
      const targetRenderMd =
        restoreRenderMd !== undefined ? res.isMarkdown && restoreRenderMd : res.isMarkdown && !req.startLine;
      if (restoreScrollTop !== undefined) {
        pendingScrollRef.current = {
          entryId,
          targetRenderMd,
          mode: 'restore',
          scrollTop: restoreScrollTop,
          flashLinkIndex: targetRenderMd ? shouldFlashLink : undefined,
        };
      } else if (req.startLine && !targetRenderMd) {
        pendingScrollRef.current = { entryId, targetRenderMd, mode: 'highlight' };
      } else {
        pendingScrollRef.current = { entryId, targetRenderMd, mode: 'top' };
      }
      setLoadedView({ entryId, data: res });
      setRenderMd(targetRenderMd);
      setLoading(false);
    };

    let cancelled = false;
    clearReturnFlash();
    setError(null);
    setCopiedTarget(null);
    setPathPopoverOpen(false);

    if (req.localContent) {
      const content = req.localContent.content;
      const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const isMd = Boolean(req.localContent.isMarkdown || /\.(md|markdown|mdx)$/i.test(req.path));
      queueLoadedView({
        path: req.path,
        displayPath: req.path,
        workspaceName: '待发送附件',
        content,
        totalLines,
        truncated: Boolean(req.localContent.truncated),
        isMarkdown: isMd,
      });
      return;
    }

    const cacheKey = getPreviewCacheKey(req);
    const mediaKind = !req.localContent ? getMediaKindFromPath(req.path) : null;
    if (mediaKind) {
      setLoading(false);
      setLoadedView(null);
      setMediaDims(null);
      setMediaLoadError(false);
      return;
    }

    if (cacheKey) {
      const cached = cacheRef.current.get(cacheKey);
      if (cached) {
        queueLoadedView(cached);
        return;
      }
    }

    setLoading(true);
    setLoadedView(null);
    setRenderMd(false);

    const controller = new AbortController();
    const reqPromise = req.attachmentId
      ? api.getAttachmentPreview(req.attachmentId, controller.signal)
      : api.getFilePreview(req.path, req.cwd, controller.signal);

    void reqPromise
      .then((res) => {
        if (cancelled) return;
        if (cacheKey) setCachedPreview(cacheRef.current, cacheKey, res);
        queueLoadedView(res);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, activeEntry, clearReturnFlash]);

  // Synchronously restore scroll position & flash last-clicked link right after matching DOM commits
  useLayoutEffect(() => {
    if (!loadedView || !activeEntry || loadedView.entryId !== activeEntry.id) return;
    const action = pendingScrollRef.current;
    if (!action || action.entryId !== activeEntry.id) return;
    if (renderMd !== action.targetRenderMd) return;
    pendingScrollRef.current = null;

    if (action.mode === 'highlight') {
      if (firstHighlightRef.current) {
        firstHighlightRef.current.scrollIntoView({ block: 'center' });
      } else if (codeScrollRef.current) {
        codeScrollRef.current.scrollTop = 0;
      }
      return;
    }

    const targetTop = action.mode === 'restore' ? action.scrollTop : 0;
    if (renderMd) {
      const mdEl = mdScrollRef.current;
      if (mdEl && mdEl.scrollHeight > mdEl.clientHeight) {
        mdEl.scrollTop = targetTop;
      } else if (codeScrollRef.current) {
        codeScrollRef.current.scrollTop = targetTop;
      }
    } else if (codeScrollRef.current) {
      codeScrollRef.current.scrollTop = targetTop;
    }

    if (action.mode === 'restore' && renderMd && action.flashLinkIndex !== undefined && mdScrollRef.current) {
      const links = mdScrollRef.current.querySelectorAll<HTMLElement>('[data-agy-file-link]');
      const targetLink = links[action.flashLinkIndex] ?? null;
      if (targetLink) {
        const containerRect = mdScrollRef.current.getBoundingClientRect();
        const linkRect = targetLink.getBoundingClientRect();
        const isOutOfView = linkRect.top < containerRect.top || linkRect.bottom > containerRect.bottom;
        if (isOutOfView) {
          targetLink.scrollIntoView({ block: 'center' });
        }
        triggerElementFlash(targetLink);
      }
    }
  }, [loadedView, renderMd, activeEntry, triggerElementFlash]);

  useEffect(() => {
    if (!pathPopoverOpen) return;
    const onDown = (e: PointerEvent) => {
      if (pathPopoverRef.current && !pathPopoverRef.current.contains(e.target as Node)) {
        setPathPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPathPopoverOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pathPopoverOpen]);

  // ESC always closes the drawer (Option A); Alt+Left / Alt+Right steps back/forward in drawer history
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !pathPopoverOpen) {
        onClose();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft' && canGoBack) {
          e.preventDefault();
          navigateDelta(-1);
        } else if (e.key === 'ArrowRight' && canGoForward) {
          e.preventDefault();
          navigateDelta(1);
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, pathPopoverOpen, onClose, canGoBack, canGoForward, navigateDelta]);

  const activeMediaKind = activeRequest && !activeRequest.localContent ? getMediaKindFromPath(activeRequest.path) : null;
  const activeMediaUrl =
    activeMediaKind && activeRequest
      ? activeRequest.attachmentId
        ? api.getAttachmentUrl(activeRequest.attachmentId)
        : api.getWorkspaceMediaUrl(activeRequest.path, activeRequest.cwd)
      : null;
  const activeMediaDownloadUrl =
    activeMediaKind && activeRequest
      ? activeRequest.attachmentId
        ? api.getAttachmentUrl(activeRequest.attachmentId, true)
        : api.getWorkspaceMediaUrl(activeRequest.path, activeRequest.cwd, true)
      : null;

  const lines = useMemo(() => {
    if (!data) return [];
    return data.content.split(/\r?\n/);
  }, [data]);

  const lineLabel = activeRequest?.startLine
    ? activeRequest.endLine && activeRequest.endLine !== activeRequest.startLine
      ? `L${activeRequest.startLine}-${activeRequest.endLine}`
      : `L${activeRequest.startLine}`
    : '';

  const fullPath = data?.path || activeRequest?.path || '';
  const relativeBasePath = data?.displayPath || toDisplayRelativePath(activeRequest?.path || '', activeRequest?.cwd);
  const fullCopyTarget = lineLabel ? `${fullPath}:${lineLabel}` : fullPath;
  const relativeCopyTarget = lineLabel ? `${relativeBasePath}:${lineLabel}` : relativeBasePath;
  const markdownBaseFilePath =
    !activeRequest?.localContent && !activeRequest?.attachmentId && data?.path ? data.path : undefined;

  const handleCopyPath = (mode: 'relative' | 'full') => {
    const value = mode === 'relative' ? relativeCopyTarget : fullCopyTarget;
    if (!value) return;
    void copyText(value).then((ok) => {
      if (!ok) return;
      setCopiedTarget(mode);
      window.setTimeout(() => setCopiedTarget((curr) => (curr === mode ? null : curr)), 1500);
    });
  };

  return (
    <div
      ref={overlayRef}
      className={`fixed inset-0 z-50 flex justify-end transition-opacity duration-200 ease-out ${
        visible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
      }`}
      aria-hidden={!open}
    >
      <div
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs transition-opacity duration-200"
        onClick={onClose}
      />
      <div
        className={`relative z-10 flex h-full w-full max-w-3xl flex-col border-l border-slate-200 bg-white shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] dark:border-slate-800 dark:bg-slate-900 ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        {/* Header */}
        <div className="relative z-20 flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div ref={pathPopoverRef} className="relative flex min-w-0 flex-1 items-center gap-1.5">
            {hasHistory && (
              <div className="flex shrink-0 items-center gap-0.5 pr-0.5">
                <button
                  type="button"
                  disabled={!canGoBack}
                  onClick={() => navigateDelta(-1)}
                  className="rounded-lg border border-slate-200 p-1 text-slate-600 transition hover:bg-slate-100 active:scale-95 disabled:cursor-not-allowed disabled:opacity-35 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  title={prevEntry ? `返回 ${getShortFileName(prevEntry.request)} (Alt+←)` : '无上一文件'}
                  aria-label="返回上一个文件"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!canGoForward}
                  onClick={() => navigateDelta(1)}
                  className="rounded-lg border border-slate-200 p-1 text-slate-600 transition hover:bg-slate-100 active:scale-95 disabled:cursor-not-allowed disabled:opacity-35 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  title={nextEntry ? `前进 ${getShortFileName(nextEntry.request)} (Alt+→)` : '无下一文件'}
                  aria-label="前进到下一个文件"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {activeMediaKind === 'image' ? (
              <ImageIcon className="h-4 w-4 shrink-0 text-sky-500" />
            ) : activeMediaKind === 'video' ? (
              <Film className="h-4 w-4 shrink-0 text-indigo-500" />
            ) : (
              <FileCode2 className="h-4 w-4 shrink-0 text-indigo-500" />
            )}
            <button
              type="button"
              onClick={() => setPathPopoverOpen((v) => !v)}
              className="flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-left transition hover:bg-slate-100 active:scale-[0.99] dark:hover:bg-slate-800"
              title="点击查看完整文件路径"
            >
              {data?.workspaceName && (
                <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                  {data.workspaceName}
                </span>
              )}
              <span className="truncate font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                {relativeBasePath}
              </span>
              {lineLabel && (
                <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                  {lineLabel}
                </span>
              )}
            </button>

            {/* Tap-to-inspect full file path popover */}
            {pathPopoverOpen && fullPath && (
              <div className="agy-pop-down absolute top-full left-0 z-50 mt-2 w-80 max-w-[88vw] space-y-2 rounded-xl border border-slate-300 bg-white p-3 text-xs shadow-2xl ring-1 ring-slate-900/10 dark:border-slate-600 dark:bg-slate-800 dark:ring-white/10">
                <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-slate-400">
                  <span>完整路径{lineLabel ? ` (${lineLabel})` : ''}</span>
                  <button
                    type="button"
                    onClick={() => handleCopyPath('full')}
                    className="inline-flex items-center gap-1 text-indigo-500 hover:text-indigo-400"
                  >
                    {copiedTarget === 'full' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedTarget === 'full' ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <div className="break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-700 dark:bg-slate-950 dark:text-slate-200">
                  {fullCopyTarget}
                </div>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {activeMediaKind && mediaDims && (
              <span className="hidden rounded-md border border-slate-200 px-2 py-0.5 font-mono text-[11px] text-slate-500 sm:inline dark:border-slate-700 dark:text-slate-300">
                {mediaDims.width} × {mediaDims.height}
              </span>
            )}
            {activeMediaKind === 'image' && activeMediaUrl && onPreviewImage && (
              <button
                type="button"
                onClick={() =>
                  onPreviewImage({
                    src: activeMediaUrl,
                    name: getShortFileName(activeRequest ?? undefined),
                    downloadUrl: activeMediaDownloadUrl || undefined,
                  })
                }
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 active:scale-95 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                title="全屏原图查看"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">原图放大</span>
              </button>
            )}
            {activeMediaDownloadUrl && (
              <a
                href={activeMediaDownloadUrl}
                download={getShortFileName(activeRequest ?? undefined) || 'media'}
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 active:scale-95 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                title="下载文件"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">下载</span>
              </a>
            )}
            {data?.isMarkdown && (
              <button
                type="button"
                onClick={() => setRenderMd((v) => !v)}
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 active:scale-95 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                title={renderMd ? '切换为带行号源码视图' : '切换为 Markdown 渲染视图'}
              >
                {renderMd ? <Code2 className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                <span>{renderMd ? '源码' : '预览'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => handleCopyPath('relative')}
              className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 active:scale-95 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              title="复制相对路径"
            >
              {copiedTarget === 'relative' ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">{copiedTarget === 'relative' ? '已复制' : '复制相对路径'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 active:scale-95 dark:hover:bg-slate-800"
              aria-label="关闭文件预览"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Truncation notice (pinned above scroll container so horizontal scroll never shifts it) */}
        {!displayLoading && !displayError && data && data.truncated && (
          <div className="shrink-0 border-b border-amber-300/70 bg-amber-50 px-4 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/60 dark:text-amber-300">
            文件较大，当前仅预览前 512 KB 内容。
          </div>
        )}

        {/* Body */}
        <div ref={codeScrollRef} className="agy-code-scroll flex-1 overflow-auto bg-slate-50 dark:bg-slate-950">
          {displayLoading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-500 dark:text-indigo-400" />
              正在读取文件内容...
            </div>
          ) : displayError ? (
            <div className="m-4 space-y-3 rounded-xl border border-amber-300/80 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              <div className="font-medium">{displayError}</div>
              <div className="break-all font-mono text-[11px] text-slate-600 dark:text-slate-400">{fullCopyTarget}</div>
              <button
                type="button"
                onClick={() => handleCopyPath('full')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {copiedTarget === 'full' ? <Check className="h-3.5 w-3.5 text-emerald-500 dark:text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedTarget === 'full' ? '已复制路径' : '复制完整路径'}
              </button>
            </div>
          ) : activeMediaKind === 'image' && activeMediaUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              {mediaLoadError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-400">
                  图片无法读取或不在允许的工作空间范围内
                </div>
              ) : (
                <img
                  key={activeMediaUrl}
                  src={activeMediaUrl}
                  alt={activeRequest?.path || 'image preview'}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setMediaDims({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                  onError={() => setMediaLoadError(true)}
                  onClick={() =>
                    onPreviewImage?.({
                      src: activeMediaUrl,
                      name: getShortFileName(activeRequest ?? undefined),
                      downloadUrl: activeMediaDownloadUrl || undefined,
                    })
                  }
                  className={`max-h-full max-w-full rounded-xl object-contain shadow-xl ${
                    onPreviewImage ? 'cursor-zoom-in' : ''
                  }`}
                />
              )}
            </div>
          ) : activeMediaKind === 'video' && activeMediaUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              {mediaLoadError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-400">
                  视频无法加载或编码不受浏览器支持（可点击右上角下载本地播放）
                </div>
              ) : (
                <video
                  key={activeMediaUrl}
                  src={activeMediaUrl}
                  controls
                  playsInline
                  preload="metadata"
                  aria-label={activeRequest?.path || 'video preview'}
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setMediaDims({ width: v.videoWidth, height: v.videoHeight });
                    }
                  }}
                  onError={() => setMediaLoadError(true)}
                  className="okw-workspace-video max-h-full max-w-full rounded-xl shadow-xl"
                />
              )}
            </div>
          ) : data && renderMd ? (
            <div
              ref={mdScrollRef}
              className="agy-md h-full overflow-y-auto bg-white p-5 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <MarkdownContent
                text={data.content}
                onOpenFile={handleNestedOpenFile}
                onPreviewImage={onPreviewImage}
                baseFilePath={markdownBaseFilePath}
                cwd={activeRequest?.cwd}
              />
            </div>
          ) : data ? (
            <div className="w-max min-w-full py-2 font-mono text-xs leading-6">
              {lines.map((lineText, idx) => {
                const lineNum = idx + 1;
                const isHighlighted =
                  activeRequest?.startLine !== undefined &&
                  lineNum >= activeRequest.startLine &&
                  lineNum <= (activeRequest.endLine ?? activeRequest.startLine);
                const isFirstHighlight = activeRequest?.startLine !== undefined && lineNum === activeRequest.startLine;

                return (
                  <div
                    key={lineNum}
                    ref={isFirstHighlight ? firstHighlightRef : undefined}
                    className={`flex px-3 ${
                      isHighlighted
                        ? 'border-l-2 border-indigo-500 bg-indigo-500/15 text-slate-900 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-slate-100'
                        : 'border-l-2 border-transparent text-slate-800 hover:bg-slate-200/60 dark:text-slate-300 dark:hover:bg-slate-900/70'
                    }`}
                  >
                    <span
                      className={`mr-4 inline-block w-11 shrink-0 select-none text-right text-[11px] ${
                        isHighlighted
                          ? 'font-medium text-indigo-600 dark:text-indigo-300'
                          : 'text-slate-400 dark:text-slate-500'
                      }`}
                    >
                      {lineNum}
                    </span>
                    <span className="whitespace-pre">{lineText || ' '}</span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
