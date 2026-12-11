import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  Image as ImageIcon,
  Loader2,
  MessagesSquare,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Square,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AcpConfigOption,
  FilePreviewRequest,
  GitStatusSummary,
  PendingPermission,
  SessionSnapshot,
  WorkspaceTreeEntry,
} from '@shared/protocol';
import { api } from '../lib/api';
import { getMediaKindFromPath } from '../lib/fileLinks';
import { formatRequestMetricsSummary } from '../lib/format';
import { CustomSelect } from './CustomSelect';
import type { ImagePreviewTarget } from './ImageLightbox';
import { ElicitationBar } from './ElicitationBar';
import { MarkdownContent } from './MarkdownContent';
import { OkwHexMark } from './OkwHexMark';

export type RightPanelTab = 'explorer' | 'sidechat' | 'git';

interface RightPanelProps {
  openTab: RightPanelTab | null;
  onSelectTab: (tab: RightPanelTab) => void;
  onClose: () => void;
  cwd: string;
  workspaceName: string;
  gitStatus: GitStatusSummary | null;
  onRefreshGitStatus: () => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage?: (img: ImagePreviewTarget) => void;
  // Side Chat (/btw)
  sideSession: SessionSnapshot | null;
  sideSessionLoading: boolean;
  defaultConfigOptions: AcpConfigOption[];
  onSendSidePrompt: (text: string) => Promise<boolean>;
  onCancelSideTurn: () => void;
  onResetSideChat: () => void;
  onSetSideConfig: (configId: string, value: string) => void;
  onRespondElicitation: React.ComponentProps<typeof ElicitationBar>['onRespond'];
  onRespondPermission: (
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ) => void;
  sideInputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

function useIsDesktopLg(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(min-width: 1024px)').matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isDesktop;
}

function formatFileBytes(bytes?: number): string {
  if (bytes === undefined || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export function RightPanel({
  openTab,
  onSelectTab,
  onClose,
  cwd,
  workspaceName,
  gitStatus,
  onRefreshGitStatus,
  onOpenFile,
  onPreviewImage,
  sideSession,
  sideSessionLoading,
  defaultConfigOptions,
  onSendSidePrompt,
  onCancelSideTurn,
  onResetSideChat,
  onSetSideConfig,
  onRespondPermission,
  onRespondElicitation,
  sideInputRef,
}: RightPanelProps) {
  const isDesktop = useIsDesktopLg();
  const isOpen = openTab !== null;

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDesktop) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, isDesktop, onClose]);

  // ---------------- File Explorer state ----------------
  const [treeCache, setTreeCache] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');
  const [searchResults, setSearchResults] = useState<string[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const loadTreeDir = useCallback(
    async (relPath = '') => {
      if (!cwd) return;
      setLoadingDirs((prev) => new Set(prev).add(relPath));
      setTreeError(null);
      try {
        const res = await api.getWorkspaceTree(cwd, relPath);
        setTreeCache((prev) => ({ ...prev, [relPath]: res.entries }));
      } catch (err) {
        setTreeError(err instanceof Error ? err.message : '读取文件树失败');
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(relPath);
          return next;
        });
      }
    },
    [cwd]
  );

  useEffect(() => {
    setTreeCache({});
    setExpandedDirs(new Set());
    setSearchResults(null);
    setTreeError(null);
  }, [cwd]);

  useEffect(() => {
    if (openTab === 'explorer' && cwd && !treeCache['']) {
      void loadTreeDir('');
    }
  }, [openTab, cwd, treeCache, loadTreeDir]);

  useEffect(() => {
    const q = fileFilter.trim();
    if (!q || !cwd || openTab !== 'explorer') {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .searchFiles(cwd, q)
        .then((res) => {
          if (!cancelled) setSearchResults(res.files);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fileFilter, cwd, openTab]);

  const toggleDir = (relPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) {
        next.delete(relPath);
      } else {
        next.add(relPath);
        if (!treeCache[relPath]) {
          void loadTreeDir(relPath);
        }
      }
      return next;
    });
  };

  // ---------------- Git Diff state ----------------
  const [selectedGitFile, setSelectedGitFile] = useState<string | undefined>(undefined);
  const [diffData, setDiffData] = useState<{ diff: string; stagedDiff: string }>({ diff: '', stagedDiff: '' });
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);

  useEffect(() => {
    setSelectedGitFile(undefined);
  }, [cwd]);

  useEffect(() => {
    if (openTab !== 'git' || !cwd) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    void api
      .getGitDiff(cwd, selectedGitFile)
      .then((res) => {
        if (!cancelled) {
          setDiffData(res);
          setDiffError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDiffData({ diff: '', stagedDiff: '' });
          setDiffError(err instanceof Error ? err.message : '读取 Git 差异失败');
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openTab, cwd, selectedGitFile, gitRefreshTick]);

  // ---------------- Side Chat (/btw) state ----------------
  const [sideInput, setSideInput] = useState('');
  const [sideSending, setSideSending] = useState(false);
  const sideScrollRef = useRef<HTMLDivElement | null>(null);
  const internalSideInputRef = useRef<HTMLTextAreaElement | null>(null);
  const effectiveSideInputRef = sideInputRef || internalSideInputRef;

  const sideConfigOptions = useMemo(
    () => (sideSession && sideSession.configOptions.length > 0 ? sideSession.configOptions : defaultConfigOptions),
    [sideSession, defaultConfigOptions]
  );
  const sideModelOpt = sideConfigOptions.find((o) => o.id === 'model' || o.category === 'model');
  const sideThoughtOpt = sideConfigOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');

  useEffect(() => {
    const el = sideScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [sideSession?.messages, sideSession?.isRunning, openTab]);

  const handleSendSide = async () => {
    const trimmed = sideInput.trim();
    if (!trimmed || sideSending) return;
    setSideSending(true);
    try {
      const ok = await onSendSidePrompt(trimmed);
      if (ok) setSideInput('');
    } finally {
      setSideSending(false);
    }
  };

  const renderTreeNodes = (relPath: string, depth: number): React.ReactNode => {
    const entries = treeCache[relPath] || [];
    return entries.map((entry) => {
      if (entry.isDirectory) {
        const isExpanded = expandedDirs.has(entry.relPath);
        const isLoading = loadingDirs.has(entry.relPath);
        return (
          <div key={entry.relPath}>
            <button
              type="button"
              onClick={() => toggleDir(entry.relPath)}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]"
            >
              {isLoading ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin opacity-60" />
              ) : isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-50" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-50" />
              )}
              {isExpanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 opacity-70" />
              )}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            </button>
            {isExpanded && <div>{renderTreeNodes(entry.relPath, depth + 1)}</div>}
          </div>
        );
      }

      const mediaKind = getMediaKindFromPath(entry.name);
      const EntryIcon = mediaKind === 'image' ? ImageIcon : mediaKind === 'video' ? Film : FileCode2;
      return (
        <button
          key={entry.relPath}
          type="button"
          onClick={(e) => onOpenFile({ path: entry.relPath, cwd }, e.currentTarget)}
          style={{ paddingLeft: `${26 + depth * 14}px` }}
          className="flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-2 text-left text-xs transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]"
          title={entry.relPath}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <EntryIcon className="h-3.5 w-3.5 shrink-0 opacity-60" />
            <span className="min-w-0 truncate">{entry.name}</span>
          </span>
          {entry.size !== undefined && (
            <span className="shrink-0 font-mono text-[10px] opacity-45">
              {formatFileBytes(entry.size)}
            </span>
          )}
        </button>
      );
    });
  };

  const combinedDiff = [
    diffData.stagedDiff ? `# === Staged Changes ===\n${diffData.stagedDiff}` : '',
    diffData.diff ? `# === Unstaged Changes ===\n${diffData.diff}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const panelBody = (
    <aside className="okw-sidebar flex h-full w-[min(27rem,94vw)] flex-col border-l lg:w-[390px] xl:w-[420px]">
      {/* Tab Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--color-line,rgba(148,163,184,0.18))] px-3 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onSelectTab('explorer')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              openTab === 'explorer'
                ? 'bg-[var(--okw-selected,rgba(99,102,241,0.16))] ring-1 ring-[var(--okw-accent-line,rgba(99,102,241,0.4))]'
                : 'opacity-65 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100'
            }`}
          >
            <FolderTree className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            <span>文件</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('sidechat')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              openTab === 'sidechat'
                ? 'bg-[var(--okw-selected,rgba(99,102,241,0.16))] ring-1 ring-[var(--okw-accent-line,rgba(99,102,241,0.4))]'
                : 'opacity-65 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100'
            }`}
          >
            <MessagesSquare className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            <span>侧聊 /btw</span>
            {sideSession?.isRunning && (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            )}
          </button>

          {gitStatus?.isRepo && (
            <button
              type="button"
              onClick={() => onSelectTab('git')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                openTab === 'git'
                  ? 'bg-[var(--okw-selected,rgba(99,102,241,0.16))] ring-1 ring-[var(--okw-accent-line,rgba(99,102,241,0.4))]'
                  : 'opacity-65 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5 text-[var(--okw-accent,#38bdf8)]" />
              <span>Git</span>
              {gitStatus.changedCount > 0 && (
                <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] text-amber-300">
                  {gitStatus.changedCount}
                </span>
              )}
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 opacity-65 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
          aria-label="关闭右侧面板"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Tab 1: File Explorer */}
      {openTab === 'explorer' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 border-b border-[var(--color-line,rgba(148,163,184,0.15))] px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold">{workspaceName || '工作空间'}</div>
                {cwd && (
                  <div className="truncate font-mono text-[10px] opacity-50" title={cwd}>
                    {cwd}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setTreeCache({});
                  void loadTreeDir('');
                }}
                className="rounded-md p-1.5 opacity-65 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
                title="刷新文件树"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingDirs.has('') ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 opacity-45" />
              <input
                type="text"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
                placeholder="过滤工作区文件名..."
                className="w-full rounded-md border border-[var(--color-line,rgba(148,163,184,0.22))] bg-transparent py-1.5 pr-3 pl-8 text-xs outline-none transition placeholder:opacity-45 focus:border-[var(--okw-accent-line,#6366f1)]"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2">
            {!cwd ? (
              <div className="py-10 text-center text-xs opacity-55">请先选择一个工作空间</div>
            ) : treeError ? (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-400">
                {treeError}
              </div>
            ) : fileFilter.trim() ? (
              searchLoading ? (
                <div className="flex items-center justify-center py-8 text-xs opacity-60">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  搜索文件中...
                </div>
              ) : searchResults && searchResults.length > 0 ? (
                <div className="space-y-0.5">
                  {searchResults.map((rel) => {
                    const mk = getMediaKindFromPath(rel);
                    const SearchIcon = mk === 'image' ? ImageIcon : mk === 'video' ? Film : FileText;
                    return (
                      <button
                        key={rel}
                        type="button"
                        onClick={(e) => onOpenFile({ path: rel, cwd }, e.currentTarget)}
                        className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]"
                        title={rel}
                      >
                        <SearchIcon className="h-3.5 w-3.5 shrink-0 opacity-60" />
                        <span className="truncate font-mono text-[11px]">{rel}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="py-8 text-center text-xs opacity-55">没有匹配的文件</div>
              )
            ) : loadingDirs.has('') && !treeCache[''] ? (
              <div className="flex items-center justify-center py-8 text-xs opacity-60">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                读取文件树...
              </div>
            ) : (treeCache[''] || []).length === 0 ? (
              <div className="py-8 text-center text-xs opacity-55">目录为空</div>
            ) : (
              <div className="space-y-0.5">{renderTreeNodes('', 0)}</div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Side Chat (/btw) */}
      {openTab === 'sidechat' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Side Chat Controls */}
          <div className="space-y-2 border-b border-[var(--color-line,rgba(148,163,184,0.15))] px-3 py-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="opacity-65">
                {sideSession ? '已继承主会话上下文；回复不写入主会话' : '从当前主会话开始临时侧聊'}
              </span>
              {sideSession && (
                <button
                  type="button"
                  onClick={onResetSideChat}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.14))] hover:opacity-100"
                  title="清空并重置侧聊"
                >
                  <RotateCcw className="h-3 w-3" />
                  重置
                </button>
              )}
            </div>

            {(sideModelOpt || sideThoughtOpt) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {sideModelOpt && (
                  <CustomSelect
                    value={sideModelOpt.currentValue}
                    onChange={(val) => onSetSideConfig(sideModelOpt.id, val)}
                    ariaLabel="侧聊模型"
                    icon={<Cpu className="h-3 w-3" />}
                    placement="bottom"
                    align="left"
                    wrapperClassName="min-w-0 max-w-[62%]"
                    menuWidthClass="min-w-52 max-w-72"
                    options={sideModelOpt.options.map((opt) => ({
                      value: opt.value,
                      label: opt.name,
                      description: opt.description,
                    }))}
                  />
                )}
                {sideThoughtOpt && (
                  <CustomSelect
                    value={sideThoughtOpt.currentValue}
                    onChange={(val) => onSetSideConfig(sideThoughtOpt.id, val)}
                    ariaLabel="侧聊思考深度"
                    icon={<Brain className="h-3 w-3" />}
                    placement="bottom"
                    align="right"
                    wrapperClassName="shrink-0"
                    menuWidthClass="min-w-36 max-w-52"
                    options={sideThoughtOpt.options.map((opt) => ({
                      value: opt.value,
                      label: opt.value.toLowerCase() === 'xhigh' ? 'Xhigh' : opt.name,
                    }))}
                  />
                )}
              </div>
            )}
          </div>

          {/* Side Chat Feed */}
          <div ref={sideScrollRef} className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
            {sideSessionLoading && !sideSession ? (
              <div className="flex items-center justify-center py-10 text-xs opacity-60">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-[var(--okw-accent,#6366f1)]" />
                正在创建侧聊会话...
              </div>
            ) : !sideSession || sideSession.messages.length === 0 ? (
              <div className="space-y-2 py-10 text-center text-xs opacity-60">
                <OkwHexMark className="mx-auto h-8 w-8 opacity-80" />
                <div className="font-medium">临时侧聊 (/btw)</div>
                <p className="px-4 leading-relaxed opacity-80">
                  适合临时查个问题、看某段代码解释或切换轻量模型快问快答，完全不打断也不污染主会话上下文。
                </p>
              </div>
            ) : (
              sideSession.messages.map((m) =>
                m.role === 'user' ? (
                  <div key={m.id} className="flex justify-end">
                    <div className="okw-user-bubble max-w-[88%] rounded-xl border px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words">
                      {m.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('')}
                    </div>
                  </div>
                ) : (
                  <div key={m.id} className="relative space-y-2 pl-7">
                    <div className="absolute top-0.5 left-0">
                      <OkwHexMark className="h-5 w-5" />
                    </div>
                    {m.blocks.map((b) => {
                      if (b.kind === 'thought') {
                        return (
                          <div
                            key={b.id}
                            className="okw-glass-card rounded-lg border px-2.5 py-1.5 text-[11px] opacity-70"
                          >
                            思考中 ({b.text.length} 字符)
                          </div>
                        );
                      }
                      if (b.kind === 'tool') {
                        const st = (b.tool.status || '').toLowerCase();
                        const done = st === 'completed' || st === 'done';
                        const failed = st === 'failed' || st === 'error';
                        return (
                          <div
                            key={b.id}
                            className="okw-glass-card flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px]"
                          >
                            {done ? (
                              <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
                            ) : failed ? (
                              <XCircle className="h-3 w-3 shrink-0 text-rose-500" />
                            ) : (
                              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-400" />
                            )}
                            <Terminal className="h-3 w-3 shrink-0 opacity-55" />
                            <span className="truncate font-mono opacity-85">{b.tool.title || b.tool.name}</span>
                          </div>
                        );
                      }
                      if (b.kind === 'text') {
                        return (
                          <div key={b.id} className="agy-md text-xs leading-relaxed">
                            <MarkdownContent
                              text={b.text}
                              onOpenFile={onOpenFile}
                              onPreviewImage={onPreviewImage}
                              cwd={cwd}
                            />
                          </div>
                        );
                      }
                      return null;
                    })}
                    {m.metrics && (
                      <div className="okw-request-metrics pt-0.5">
                        {formatRequestMetricsSummary(m.metrics)}
                      </div>
                    )}
                  </div>
                )
              )
            )}

            {sideSession?.isRunning && (
              <div className="flex items-center gap-1.5 pl-7 text-[11px] opacity-65">
                <Loader2 className="h-3 w-3 animate-spin text-[var(--okw-accent,#6366f1)]" />
                <span>思考并生成回复中...</span>
              </div>
            )}

            {/* Inline permissions for side chat if triggered */}
            {(sideSession?.pendingPermissions || []).map((perm: PendingPermission) => (
              <div
                key={perm.requestId}
                className="okw-glass-card space-y-2 rounded-xl border border-amber-500/40 p-2.5 text-xs"
              >
                <div className="font-medium text-amber-300">
                  侧聊请求权限：{perm.toolCall.title || perm.toolCall.kind || '工具操作'}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {perm.options.map((opt) => (
                    <button
                      key={opt.optionId}
                      type="button"
                      onClick={() =>
                        onRespondPermission(perm.sessionId, perm.requestId, 'selected', opt.optionId)
                      }
                      className="okw-pill rounded-md border px-2 py-1 text-[11px] font-medium"
                    >
                      {opt.name}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => onRespondPermission(perm.sessionId, perm.requestId, 'cancelled')}
                    className="rounded-md bg-rose-500/20 px-2 py-1 text-[11px] text-rose-300"
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
          {sideSession && (
            <ElicitationBar
              currentSessionId={sideSession.sessionId}
              allElicitations={sideSession.pendingElicitations}
              onRespond={onRespondElicitation}
            />
          )}

          {/* Side Chat Input */}
          <div className="border-t border-[var(--color-line,rgba(148,163,184,0.15))] p-2.5">
            <div className="okw-composer-card flex items-end gap-2 rounded-xl border px-2.5 py-2">
              <textarea
                ref={effectiveSideInputRef}
                rows={1}
                value={sideInput}
                onChange={(e) => setSideInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSendSide();
                  }
                }}
                placeholder="在侧聊中顺便问一句... (Enter 发送)"
                className="max-h-28 min-w-0 flex-1 resize-none bg-transparent py-1 text-xs leading-5 outline-none placeholder:opacity-45"
              />
              {sideSession?.isRunning && (
                <button
                  type="button"
                  onClick={onCancelSideTurn}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-rose-600 text-white"
                  title="停止"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleSendSide()}
                disabled={sideSending || !sideInput.trim()}
                className="okw-send-btn flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition disabled:opacity-40"
                title="发送侧聊消息"
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: Git Diff & Changes */}
      {openTab === 'git' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[var(--color-line,rgba(148,163,184,0.15))] px-3 py-2">
            <div className="flex items-center gap-2 text-xs">
              <GitBranch className="h-3.5 w-3.5 text-[var(--okw-accent,#38bdf8)]" />
              <span className="font-mono font-semibold">{gitStatus?.branch || 'Git'}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                onRefreshGitStatus();
                setGitRefreshTick((n) => n + 1);
              }}
              className="rounded-md p-1.5 opacity-65 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
              title="刷新 Git 状态与 Diff"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${diffLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-3">
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium opacity-65">
                <span>变更文件 ({gitStatus?.files.length || 0})</span>
                {selectedGitFile && (
                  <button
                    type="button"
                    onClick={() => setSelectedGitFile(undefined)}
                    className="text-[var(--okw-accent,#6366f1)] hover:underline"
                  >
                    查看全部
                  </button>
                )}
              </div>

              {gitStatus && gitStatus.files.length > 0 ? (
                <div className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-[var(--color-line,rgba(148,163,184,0.18))] p-1.5">
                  {gitStatus.files.map((f) => {
                    const active = selectedGitFile === f.path;
                    return (
                      <div key={f.path} className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setSelectedGitFile(active ? undefined : f.path)}
                          className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] transition ${
                            active
                              ? 'bg-[var(--okw-selected,rgba(99,102,241,0.18))]'
                              : 'hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]'
                          }`}
                        >
                          <span className="w-5 shrink-0 font-bold text-amber-400">{f.status}</span>
                          <span className="truncate">{f.path}</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => onOpenFile({ path: f.path, cwd }, e.currentTarget)}
                          className="shrink-0 rounded p-1 opacity-55 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
                          title="打开完整文件"
                        >
                          <FileCode2 className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border border-[var(--color-line,rgba(148,163,184,0.18))] py-4 text-center text-xs opacity-55">
                  工作区干净，无未提交改动
                </div>
              )}
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium opacity-65">
                Diff 预览 {selectedGitFile ? `(${selectedGitFile})` : '(全部)'}
              </div>
              {diffLoading ? (
                <div className="flex items-center justify-center rounded-xl border border-[var(--color-line,rgba(148,163,184,0.18))] py-8 text-xs opacity-60">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  读取 Diff...
                </div>
              ) : diffError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
                  {diffError}
                </div>
              ) : combinedDiff ? (
                <pre className="agy-code-scroll max-h-[50vh] overflow-auto rounded-xl border border-[var(--color-line,rgba(148,163,184,0.2))] bg-slate-950/90 p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                  {combinedDiff}
                </pre>
              ) : (
                <div className="rounded-xl border border-[var(--color-line,rgba(148,163,184,0.18))] py-6 text-center text-xs opacity-55">
                  暂无可展示的 Diff 内容
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );

  if (isDesktop) {
    return (
      <div
        className={`h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
          isOpen ? 'w-[390px] xl:w-[420px]' : 'w-0'
        }`}
      >
        {isOpen && panelBody}
      </div>
    );
  }

  return createPortal(
    <div
      className={`fixed inset-0 z-50 flex justify-end transition-opacity duration-200 ease-out ${
        isOpen ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
      }`}
      aria-hidden={!isOpen}
    >
      <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs" onClick={onClose} />
      <div
        className={`relative z-10 h-full shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          isOpen ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        {panelBody}
      </div>
    </div>,
    document.body
  );
}
