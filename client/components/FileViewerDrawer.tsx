import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Eye, FileCode2, Loader2, X } from 'lucide-react';
import type { FilePreviewRequest, FilePreviewResponse } from '@shared/protocol';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { toDisplayRelativePath } from '../lib/fileLinks';
import { MarkdownContent } from './MarkdownContent';

interface FileViewerDrawerProps {
  request: FilePreviewRequest | null;
  onOpenFile?: (req: FilePreviewRequest) => void;
  onClose: () => void;
}

export function FileViewerDrawer({ request, onOpenFile, onClose }: FileViewerDrawerProps) {
  const [data, setData] = useState<FilePreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'relative' | 'full' | null>(null);
  const [renderMd, setRenderMd] = useState(false);
  const [pathPopoverOpen, setPathPopoverOpen] = useState(false);
  const [entered, setEntered] = useState(false);
  const firstHighlightRef = useRef<HTMLDivElement | null>(null);
  const pathPopoverRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const open = Boolean(request);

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

  useEffect(() => {
    if (!request) {
      setPathPopoverOpen(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setCopiedTarget(null);
    setRenderMd(false);
    setPathPopoverOpen(false);

    if (request.localContent) {
      const content = request.localContent.content;
      const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const isMd = Boolean(request.localContent.isMarkdown || /\.(md|markdown|mdx)$/i.test(request.path));
      setData({
        path: request.path,
        displayPath: request.path,
        workspaceName: '待发送附件',
        content,
        totalLines,
        truncated: Boolean(request.localContent.truncated),
        isMarkdown: isMd,
      });
      if (isMd && !request.startLine) {
        setRenderMd(true);
      }
      setLoading(false);
      return;
    }

    const reqPromise = request.attachmentId
      ? api.getAttachmentPreview(request.attachmentId)
      : api.getFilePreview(request.path, request.cwd);

    void reqPromise
      .then((res) => {
        if (cancelled) return;
        setData(res);
        if (res.isMarkdown && !request.startLine) {
          setRenderMd(true);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [request]);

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

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !pathPopoverOpen) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, pathPopoverOpen, onClose]);

  const lines = useMemo(() => {
    if (!data) return [];
    return data.content.split(/\r?\n/);
  }, [data]);

  useEffect(() => {
    if (!data || renderMd || !request?.startLine) return;
    const timer = window.setTimeout(() => {
      firstHighlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [data, renderMd, request?.startLine, request?.endLine]);

  const lineLabel = request?.startLine
    ? request.endLine && request.endLine !== request.startLine
      ? `L${request.startLine}-${request.endLine}`
      : `L${request.startLine}`
    : '';

  const fullPath = data?.path || request?.path || '';
  const relativeBasePath = data?.displayPath || toDisplayRelativePath(request?.path || '', request?.cwd);
  const fullCopyTarget = lineLabel ? `${fullPath}:${lineLabel}` : fullPath;
  const relativeCopyTarget = lineLabel ? `${relativeBasePath}:${lineLabel}` : relativeBasePath;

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
          <div ref={pathPopoverRef} className="relative flex min-w-0 flex-1 items-center gap-2">
            <FileCode2 className="h-4 w-4 shrink-0 text-indigo-500" />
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
        {!loading && !error && data && !renderMd && data.truncated && (
          <div className="shrink-0 border-b border-amber-300/70 bg-amber-50 px-4 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/60 dark:text-amber-300">
            文件较大，当前仅预览前 512 KB 内容。
          </div>
        )}

        {/* Body */}
        <div className="agy-code-scroll flex-1 overflow-auto bg-slate-50 dark:bg-slate-950">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-indigo-500 dark:text-indigo-400" />
              正在读取文件内容...
            </div>
          ) : error ? (
            <div className="m-4 space-y-3 rounded-xl border border-amber-300/80 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
              <div className="font-medium">{error}</div>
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
          ) : data && renderMd ? (
            <div className="agy-md h-full overflow-y-auto bg-white p-5 text-sm text-slate-800 dark:bg-slate-900 dark:text-slate-100">
              <MarkdownContent text={data.content} onOpenFile={onOpenFile} />
            </div>
          ) : data ? (
            <div className="w-max min-w-full py-2 font-mono text-xs leading-6">
              {lines.map((lineText, idx) => {
                const lineNum = idx + 1;
                const isHighlighted =
                  request?.startLine !== undefined &&
                  lineNum >= request.startLine &&
                  lineNum <= (request.endLine ?? request.startLine);
                const isFirstHighlight = request?.startLine !== undefined && lineNum === request.startLine;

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
