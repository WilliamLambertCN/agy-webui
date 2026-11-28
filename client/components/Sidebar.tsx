import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  FolderGit2,
  FolderOpen,
  Gauge,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import type { SessionSummary, UsageSummary, WorkspaceInfo } from '@shared/protocol';
import {
  formatRelativeTime,
  formatResetCountdown,
  quotaBarClass,
  quotaColorClass,
} from '../lib/format';
import type { InfoModalTab } from '../hooks/useAgyWebUI';

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  agyVersion?: string;
  workspaces: WorkspaceInfo[];
  selectedWorkspace: string;
  onSelectWorkspace: (path: string) => void;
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
  agyVersion,
  workspaces,
  selectedWorkspace,
  onSelectWorkspace,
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

  const content = (
    <aside className="flex h-full w-[min(19rem,85vw)] flex-col border-r border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900 lg:w-76">
      {/* Header + Workspace Selector */}
      <div className="space-y-3 border-b border-slate-200 p-3 dark:border-slate-800">
        <div className="flex items-center justify-between">
          <div className="flex items-baseline gap-1.5">
            <img src="/icon.svg" alt="AGY" className="h-6 w-6 self-center rounded-md" />
            <span className="text-sm font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              AGY WebUI
            </span>
            {agyVersion && (
              <span className="font-mono text-[10px] font-normal text-slate-400 dark:text-slate-500">
                v{agyVersion}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 lg:hidden"
            aria-label="关闭侧边栏"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Trusted Workspace Selector (Custom Styled Dropdown) */}
        <div ref={wsDropdownRef} className="relative">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-1">
              <FolderOpen className="h-3 w-3" />
              受信任工作空间
            </span>
            <span className="font-mono text-[10px] opacity-70">{workspaces.length}</span>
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
                {activeWs?.name || '选择工作空间'}
              </div>
              {activeWs && (
                <div className="truncate font-mono text-[10px] text-slate-400" title={activeWs.path}>
                  {activeWs.path}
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
                  <button
                    key={ws.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={!ws.exists}
                    onClick={() => {
                      onSelectWorkspace(ws.path);
                      setWsDropdownOpen(false);
                    }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition ${
                      !ws.exists
                        ? 'cursor-not-allowed opacity-45'
                        : isSelected
                          ? 'bg-indigo-600/15 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800/90'
                    }`}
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
                );
              })}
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
                <button
                  key={s.sessionId}
                  type="button"
                  onClick={() => {
                    onOpenSession(s.sessionId, s.cwd);
                    onClose();
                  }}
                  className={`group w-full rounded-xl px-2.5 py-2 text-left transition ${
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
                  <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                    <span className="truncate">{s.workspaceName}</span>
                    <span className="shrink-0">{formatRelativeTime(s.updatedAt)}</span>
                  </div>
                </button>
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
            { tab: 'usage' as const, label: '额度', icon: Cpu },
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

  if (isDesktop) {
    return <div className="h-full shrink-0">{content}</div>;
  }

  return createPortal(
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
  );
}
