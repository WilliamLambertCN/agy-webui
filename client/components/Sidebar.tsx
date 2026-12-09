import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  CornerLeftUp,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Gauge,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { SessionSummary, UsageSummary, WorkspaceBrowseResponse, WorkspaceInfo } from '@shared/protocol';
import { api } from '../lib/api';
import {
  formatRelativeTime,
  formatResetCountdown,
  quotaBarClass,
  quotaColorClass,
} from '../lib/format';
import type { InfoModalTab } from '../hooks/useAgyWebUI';

const GITHUB_REPO_URL = 'https://github.com/kjqg-cn/agy-webui';

function isPlainLeftClick(e: React.MouseEvent<HTMLAnchorElement>): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.8 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  webuiVersion?: string;
  agyVersion?: string;
  workspaces: WorkspaceInfo[];
  selectedWorkspace: string;
  onSelectWorkspace: (path: string) => void;
  onAddWorkspace?: (path: string) => Promise<WorkspaceInfo>;
  onRemoveWorkspace?: (path: string) => Promise<WorkspaceInfo[]>;
  showAllWorkspacesSessions: boolean;
  onToggleShowAll: (all: boolean) => void;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  activeSessionId: string | null;
  onRefreshSessions: () => void;
  onCreateSession: () => void;
  onOpenSession: (sessionId: string, cwd: string) => void;
  usage: UsageSummary | null;
  usageLoading: boolean;
  onRefreshUsage: () => void;
  onOpenInfoModal: (tab: InfoModalTab) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
}

function useIsDesktop(): boolean {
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

export function Sidebar({
  open,
  onClose,
  webuiVersion,
  agyVersion,
  workspaces,
  selectedWorkspace,
  onSelectWorkspace,
  onAddWorkspace,
  onRemoveWorkspace,
  showAllWorkspacesSessions,
  onToggleShowAll,
  sessions,
  sessionsLoading,
  activeSessionId,
  onRefreshSessions,
  onCreateSession,
  onOpenSession,
  usage,
  usageLoading,
  onRefreshUsage,
  onOpenInfoModal,
  searchInputRef,
}: SidebarProps) {
  const isDesktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [wsDropdownOpen, setWsDropdownOpen] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const [browseData, setBrowseData] = useState<WorkspaceBrowseResponse | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [addSubmitting, setAddSubmitting] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const internalRef = useRef<HTMLInputElement | null>(null);
  const wsDropdownRef = useRef<HTMLDivElement | null>(null);
  const mobileOverlayRef = useRef<HTMLDivElement | null>(null);
  const inputRef = searchInputRef || internalRef;

  useEffect(() => {
    const el = mobileOverlayRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = !open;
    }
  }, [open, isDesktop]);

  useEffect(() => {
    if (!wsDropdownOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wsDropdownRef.current && !wsDropdownRef.current.contains(e.target as Node)) {
        setWsDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWsDropdownOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [wsDropdownOpen]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.workspaceName.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
    );
  }, [sessions, query]);

  const activeWs = workspaces.find((w) => w.path === selectedWorkspace);
  const activeWsDisplayName =
    activeWs?.name ||
    (selectedWorkspace ? selectedWorkspace.split(/[\\/]/).filter(Boolean).pop() || selectedWorkspace : '选择工作空间');

  const loadBrowseDir = async (targetPath?: string) => {
    setBrowseLoading(true);
    setAddError(null);
    try {
      const data = await api.browseWorkspaces(targetPath);
      setBrowseData(data);
      if (data.currentPath) {
        setPathInput(data.currentPath);
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : '读取目录失败');
    } finally {
      setBrowseLoading(false);
    }
  };

  const openAddWorkspaceModal = () => {
    setWsDropdownOpen(false);
    setAddError(null);
    setPathInput(selectedWorkspace || '');
    setAddModalOpen(true);
    void loadBrowseDir(selectedWorkspace || undefined);
  };

  const handleConfirmAddWorkspace = async (target?: string) => {
    if (!onAddWorkspace) return;
    const raw = (target ?? pathInput).trim();
    if (!raw) {
      setAddError('请输入或选择一个文件夹路径');
      return;
    }
    setAddSubmitting(true);
    setAddError(null);
    try {
      await onAddWorkspace(raw);
      setAddModalOpen(false);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : '添加工作空间失败');
    } finally {
      setAddSubmitting(false);
    }
  };

  const content = (
    <aside className="flex h-full w-[min(19rem,85vw)] flex-col border-r border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900 lg:w-76">
      {/* Header + Workspace Selector */}
      <div className="space-y-3 border-b border-slate-200 p-3 dark:border-slate-800">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onOpenInfoModal('updates')}
            className="group flex min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:bg-slate-200/70 active:scale-[0.99] dark:hover:bg-slate-800/80"
            title="点击检查 WebUI 与 CLI 更新"
            aria-label="检查 AGY WebUI 与 CLI 更新"
          >
            <img src="/icon.svg" alt="AGY" className="h-7 w-7 shrink-0 rounded-lg" />
            <div className="min-w-0">
              <div className="flex items-baseline gap-1.5">
                <span className="truncate text-sm font-semibold leading-tight tracking-tight text-slate-900 dark:text-slate-100">
                  AGY WebUI
                </span>
                {webuiVersion && (
                  <span className="shrink-0 font-mono text-[10px] font-normal text-slate-400 group-hover:text-indigo-500 dark:text-slate-500 dark:group-hover:text-indigo-400">
                    v{webuiVersion}
                  </span>
                )}
              </div>
              {agyVersion && (
                <div className="mt-0.5 truncate font-mono text-[10px] leading-none text-slate-400 group-hover:text-slate-600 dark:text-slate-500 dark:group-hover:text-slate-300">
                  CLI v{agyVersion}
                </div>
              )}
            </div>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              title="GitHub 仓库 (kjqg-cn/agy-webui)"
              aria-label="打开 GitHub 项目主页"
            >
              <GitHubIcon className="h-4 w-4" />
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 lg:hidden"
              aria-label="关闭侧边栏"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Trusted Workspace Selector (Custom Styled Dropdown) */}
        <div ref={wsDropdownRef} className="relative">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-1">
              <FolderOpen className="h-3 w-3" />
              工作空间
            </span>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[10px] opacity-70">{workspaces.length}</span>
              {onAddWorkspace && (
                <button
                  type="button"
                  onClick={openAddWorkspaceModal}
                  className="inline-flex items-center gap-0.5 rounded-md bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold normal-case text-indigo-600 transition hover:bg-indigo-500/20 dark:text-indigo-400"
                  title="添加工作文件夹"
                >
                  <Plus className="h-3 w-3" />
                  添加
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setWsDropdownOpen((v) => !v)}
            aria-expanded={wsDropdownOpen}
            aria-haspopup="listbox"
            className={`group flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition ${
              wsDropdownOpen
                ? 'border-indigo-500 bg-white ring-2 ring-indigo-500/20 dark:bg-slate-950'
                : 'border-slate-200/90 bg-white hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/80 dark:hover:border-indigo-500/50'
            }`}
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/12 text-indigo-600 dark:text-indigo-400">
              <FolderGit2 className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                {activeWsDisplayName}
              </div>
              {selectedWorkspace && (
                <div className="truncate font-mono text-[10px] text-slate-400" title={selectedWorkspace}>
                  {selectedWorkspace}
                </div>
              )}
            </div>
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150 ${
                wsDropdownOpen ? 'rotate-180 text-indigo-500' : 'group-hover:text-slate-600 dark:group-hover:text-slate-200'
              }`}
            />
          </button>

          {wsDropdownOpen && (
            <div
              role="listbox"
              className="agy-pop-down absolute top-full right-0 left-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-1.5 shadow-xl shadow-slate-900/15 backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:shadow-slate-950/60"
            >
              {workspaces.map((ws) => {
                const isSelected = ws.path === selectedWorkspace;
                return (
                  <div
                    key={ws.id}
                    className={`group/item flex w-full items-center gap-1 rounded-lg transition ${
                      !ws.exists
                        ? 'opacity-45'
                        : isSelected
                          ? 'bg-indigo-600/15 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800/90'
                    }`}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={!ws.exists}
                      onClick={() => {
                        onSelectWorkspace(ws.path);
                        setWsDropdownOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left disabled:cursor-not-allowed"
                    >
                      <FolderGit2
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isSelected ? 'text-indigo-500 dark:text-indigo-300' : 'text-slate-400'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium">{ws.name}</span>
                          {!ws.exists && (
                            <span className="shrink-0 rounded bg-rose-500/15 px-1 py-0.5 text-[9px] text-rose-500">
                              不存在
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono text-[10px] text-slate-400">{ws.path}</div>
                      </div>
                      {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-300" />}
                    </button>
                    {onRemoveWorkspace && ws.source === 'settings' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void onRemoveWorkspace(ws.path);
                        }}
                        className="mr-1 rounded p-1 text-slate-400 opacity-70 transition hover:bg-rose-500/15 hover:text-rose-500 group-hover/item:opacity-100"
                        title="从工作空间列表移除"
                        aria-label={`移除 ${ws.name}`}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
              {onAddWorkspace && (
                <button
                  type="button"
                  onClick={openAddWorkspaceModal}
                  className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-2.5 py-1.5 text-xs font-medium text-indigo-600 transition hover:border-indigo-400 hover:bg-indigo-500/10 dark:border-slate-700 dark:text-indigo-400"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  添加新工作文件夹...
                </button>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            onCreateSession();
            onClose();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.99]"
        >
          <MessageSquarePlus className="h-4 w-4" />
          新建会话
        </button>
      </div>

      {/* Sessions Filter + Search */}
      <div className="space-y-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
        <div className="flex items-center justify-between gap-1">
          <div className="flex rounded-lg bg-slate-200/70 p-0.5 text-[11px] dark:bg-slate-800">
            <button
              type="button"
              onClick={() => onToggleShowAll(false)}
              className={`rounded-md px-2 py-1 font-medium transition ${
                !showAllWorkspacesSessions
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              当前项目
            </button>
            <button
              type="button"
              onClick={() => onToggleShowAll(true)}
              className={`rounded-md px-2 py-1 font-medium transition ${
                showAllWorkspacesSessions
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              全部项目
            </button>
          </div>

          <button
            type="button"
            onClick={onRefreshSessions}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
            title="刷新历史会话"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索历史会话 (/resume)..."
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
          />
        </div>
      </div>

      {/* Session List */}
      <div className="flex-1 overflow-y-auto p-2">
        {sessionsLoading && sessions.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-xs text-slate-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            加载历史会话...
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            暂无匹配的历史会话
          </div>
        ) : (
          <div className="space-y-1">
            {filteredSessions.map((s) => {
              const isActive = s.sessionId === activeSessionId;
              return (
                <a
                  key={s.sessionId}
                  href={`#s=${encodeURIComponent(s.sessionId)}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={(e) => {
                    if (!isPlainLeftClick(e)) return;
                    e.preventDefault();
                    onOpenSession(s.sessionId, s.cwd);
                    onClose();
                  }}
                  className={`group block w-full rounded-xl px-2.5 py-2 text-left transition ${
                    isActive
                      ? 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200'
                      : 'text-slate-700 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800/80'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="line-clamp-2 text-xs font-medium leading-snug">
                      {s.title}
                    </span>
                    <div className="flex shrink-0 items-center gap-1 pt-0.5">
                      {s.isRunning && <Loader2 className="h-3 w-3 animate-spin text-sky-400" />}
                      {(s.pendingPermissionCount || 0) + (s.pendingElicitationCount || 0) > 0 && (
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                      )}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-slate-400">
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
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom: Quota Summary + Quick CLI Tools */}
      <div className="space-y-2.5 border-t border-slate-200 p-3 dark:border-slate-800">
        <div
          onClick={() => onOpenInfoModal('usage')}
          className="cursor-pointer rounded-xl border border-slate-200 bg-white p-2.5 transition hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/70"
        >
          <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
            <span className="flex items-center gap-1">
              <Gauge className="h-3.5 w-3.5 text-indigo-400" />
              Gemini 额度
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRefreshUsage();
              }}
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              title="立即刷新额度"
            >
              <RefreshCw className={`h-3 w-3 ${usageLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="space-y-2">
            {[
              { label: '5H 窗口', bucket: usage?.gemini5h },
              { label: '7D 周额度', bucket: usage?.geminiWeekly },
            ].map(({ label, bucket }) => (
              <div key={label}>
                <div className="mb-0.5 flex items-center justify-between text-[10px]">
                  <span className="text-slate-500 dark:text-slate-400">{label}</span>
                  <span className="flex items-center gap-1.5 font-mono">
                    {bucket && (
                      <span className="text-slate-400">{formatResetCountdown(bucket.resetTime)}</span>
                    )}
                    <span className={`font-semibold ${bucket ? quotaColorClass(bucket.remainingPercent) : 'text-slate-400'}`}>
                      {bucket ? `${bucket.remainingPercent}%` : '--'}
                    </span>
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all ${bucket ? quotaBarClass(bucket.remainingPercent) : 'bg-slate-500'}`}
                    style={{ width: `${bucket ? Math.max(0, Math.min(100, bucket.remainingPercent)) : 0}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-4 gap-1">
          {[
            { tab: 'config' as const, label: '配置', icon: Settings },
            { tab: 'permissions' as const, label: '权限', icon: Shield },
            { tab: 'skills' as const, label: 'Skills', icon: Sparkles },
            { tab: 'agents' as const, label: 'Agents', icon: Bot },
          ].map(({ tab, label, icon: Icon }) => (
            <button
              key={tab}
              type="button"
              onClick={() => onOpenInfoModal(tab)}
              className="flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[10px] text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-900 active:scale-95 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>
    </aside>
  );

  const addWorkspaceModal =
    addModalOpen &&
    createPortal(
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-xs"
        onClick={() => !addSubmitting && setAddModalOpen(false)}
      >
        <div
          className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <FolderPlus className="h-4 w-4 text-indigo-500" />
              添加工作文件夹
            </div>
            <button
              type="button"
              onClick={() => !addSubmitting && setAddModalOpen(false)}
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              aria-label="关闭"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="space-y-3 p-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleConfirmAddWorkspace();
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder="输入路径，如 F:\Projects\my-app"
                className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={addSubmitting || !pathInput.trim()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {addSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                添加
              </button>
            </form>

            {addError && (
              <div className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
                {addError}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] dark:bg-slate-800/70">
              <div className="min-w-0 flex-1 truncate font-mono text-slate-600 dark:text-slate-300">
                {browseData?.currentPath || '全部磁盘'}
              </div>
              {browseData && browseData.parentPath !== null && (
                <button
                  type="button"
                  disabled={browseLoading}
                  onClick={() => void loadBrowseDir(browseData.parentPath || undefined)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-indigo-600 hover:bg-indigo-500/10 dark:text-indigo-400"
                >
                  <CornerLeftUp className="h-3 w-3" />
                  上一级
                </button>
              )}
            </div>

            <div className="max-h-64 space-y-1 overflow-y-auto rounded-xl border border-slate-200 p-1.5 dark:border-slate-800">
              {browseLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-slate-400">
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  读取目录中...
                </div>
              ) : browseData && browseData.entries.length > 0 ? (
                browseData.entries.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800/80"
                  >
                    <button
                      type="button"
                      onClick={() => void loadBrowseDir(entry.path)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-slate-700 dark:text-slate-200"
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      <span className="truncate">{entry.name}</span>
                    </button>
                    <button
                      type="button"
                      disabled={addSubmitting}
                      onClick={() => void handleConfirmAddWorkspace(entry.path)}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-indigo-600 hover:bg-indigo-500/10 dark:text-indigo-400"
                    >
                      选择
                    </button>
                  </div>
                ))
              ) : (
                <div className="py-6 text-center text-xs text-slate-400">此目录下没有子文件夹</div>
              )}
            </div>
          </div>
        </div>
      </div>,
      document.body
    );

  if (isDesktop) {
    return (
      <>
        <div className="h-full shrink-0">{content}</div>
        {addWorkspaceModal}
      </>
    );
  }

  return (
    <>
      {createPortal(
        <div
          ref={mobileOverlayRef}
          className={`fixed inset-0 z-40 overflow-hidden transition-opacity duration-200 ease-out ${
            open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
          }`}
          aria-hidden={!open}
        >
          <div
            className="fixed inset-0 bg-slate-950/55 backdrop-blur-xs transition-opacity duration-200"
            onClick={onClose}
          />
          <div
            className={`fixed inset-y-0 left-0 z-10 h-full shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              open ? 'translate-x-0' : '-translate-x-full'
            }`}
          >
            {content}
          </div>
        </div>,
        document.body
      )}
      {addWorkspaceModal}
    </>
  );
}
