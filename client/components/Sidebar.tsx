import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  CornerLeftUp,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Palette,
  PanelLeftClose,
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
import type { InfoModalTab } from '../hooks/useAgyWebUI';
import { useSessionRowPreferences, type SessionRowPreferences } from '../hooks/useSessionRowPreferences';
import { api } from '../lib/api';
import {
  formatResetCountdown,
  quotaBarClass,
  quotaColorClass,
} from '../lib/format';
import { OKW_THEMES, type OkwThemeId } from '../lib/theme';
import { OkwHexMark } from './OkwHexMark';
import { SessionRow, type SessionMenuAnchor } from './SessionRow';
import { SessionRowActions, type SessionMenuTarget, type SessionOperations } from './SessionRowActions';

const NO_PREFERENCES: SessionRowPreferences = {};
const SIDEBAR_VIEW_STORAGE_KEY = 'agy_webui.sidebar_view_mode';
const COLLAPSED_GROUPS_STORAGE_KEY = 'agy_webui.collapsed_groups';

type SidebarViewMode = 'flat' | 'grouped';

function readStoredViewMode(): SidebarViewMode {
  try {
    return localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) === 'flat' ? 'flat' : 'grouped';
  } catch {
    return 'grouped';
  }
}

function readCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function matchesSession(session: SessionSummary, query: string) {
  return [session.title, session.workspaceName, session.cwd, session.sessionId]
    .some((text) => text.toLowerCase().includes(query));
}

function useSessionList(sessions: SessionSummary[], query: string, visible: boolean, activeId: string | null) {
  const { preferences, update } = useSessionRowPreferences(activeId);
  const [showDone, setShowDone] = useState(false);
  const [target, setTarget] = useState<SessionMenuTarget | null>(null);
  const menuId = useId();
  const dismiss = useCallback(() => setTarget(null), []);
  useEffect(() => { if (!visible) dismiss(); }, [visible, dismiss]);
  const filtered = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return sessions.filter((session) =>
      Boolean(preferences.get(session.sessionId)?.done) === showDone && matchesSession(session, normalizedQuery)
    ).sort((a, b) => Number(Boolean(preferences.get(b.sessionId)?.pinned)) - Number(Boolean(preferences.get(a.sessionId)?.pinned)));
  }, [sessions, preferences, query, showDone]);
  const menuSession = filtered.find((session) => session.sessionId === target?.id);
  const open = (id: string, anchor: SessionMenuAnchor) => {
    setTarget((previous) => {
      if (!anchor.point && previous?.anchor.trigger === anchor.trigger) return null;
      return { id, anchor };
    });
  };
  return { filtered, preferences, update, showDone, setShowDone, target, menuId, menuSession, open, dismiss };
}

function SessionListScope({ viewMode, showAll, workspaceName, showDone, onToggleShowAll, onToggleDone }: {
  viewMode: SidebarViewMode;
  showAll: boolean;
  workspaceName: string;
  showDone: boolean;
  onToggleShowAll: (all: boolean) => void;
  onToggleDone: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      {viewMode === 'flat' && (
        <button
          type="button"
          onClick={() => onToggleShowAll(!showAll)}
          className="min-w-0 truncate rounded px-1.5 py-0.5 text-[10px] opacity-60 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
          title={showAll ? '点击仅看当前项目' : '点击查看全部项目'}
        >
          {showAll ? '全部项目' : workspaceName}
        </button>
      )}
      <button
        type="button"
        aria-pressed={showDone}
        title={showDone ? '查看进行中的会话' : '查看已完成的会话'}
        onClick={onToggleDone}
        className="shrink-0 rounded px-1.5 py-0.5 text-[11px] opacity-65 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 aria-pressed:bg-[var(--color-hover,rgba(148,163,184,0.12))] aria-pressed:opacity-100"
      >
        已完成
      </button>
    </div>
  );
}

interface SidebarProps {
  open: boolean;
  desktopCollapsed: boolean;
  onToggleDesktopCollapse: () => void;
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
  onCreateSession: (cwdOverride?: string) => void;
  onOpenSession: (sessionId: string, cwd: string) => void;
  sessionOperations: SessionOperations;
  usage: UsageSummary | null;
  usageLoading: boolean;
  onRefreshUsage: () => void;
  onOpenInfoModal: (tab: InfoModalTab) => void;
  theme: OkwThemeId;
  onOpenThemePicker: () => void;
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
  desktopCollapsed,
  onToggleDesktopCollapse,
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
  sessionOperations,
  usage,
  usageLoading,
  onRefreshUsage,
  onOpenInfoModal,
  theme,
  onOpenThemePicker,
  searchInputRef,
}: SidebarProps) {
  const isDesktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<SidebarViewMode>(readStoredViewMode);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(readCollapsedGroups);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const [browseData, setBrowseData] = useState<WorkspaceBrowseResponse | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [addSubmitting, setAddSubmitting] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const internalRef = useRef<HTMLInputElement | null>(null);
  const mobileOverlayRef = useRef<HTMLDivElement | null>(null);
  const inputRef = searchInputRef || internalRef;

  useEffect(() => {
    const el = mobileOverlayRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = !open;
    }
  }, [open, isDesktop]);

  const changeViewMode = (mode: SidebarViewMode) => {
    setViewMode(mode);
    try {
      localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, mode);
    } catch {
      // ignore
    }
    if (mode === 'grouped' && !showAllWorkspacesSessions) {
      onToggleShowAll(true);
    }
  };

  const toggleGroupCollapsed = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      try {
        localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const sidebarVisible = isDesktop ? !desktopCollapsed : open;
  const sessionList = useSessionList(sessions, query, sidebarVisible, activeSessionId);
  const filteredSessions = sessionList.filtered;
  const menuPreferences = sessionList.preferences.get(sessionList.target?.id ?? '') ?? NO_PREFERENCES;

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        name: string;
        path: string;
        exists: boolean;
        source?: WorkspaceInfo['source'];
        sessions: SessionSummary[];
      }
    >();

    for (const ws of workspaces) {
      map.set(ws.normalizedPath, {
        key: ws.normalizedPath,
        name: ws.name,
        path: ws.path,
        exists: ws.exists,
        source: ws.source,
        sessions: [],
      });
    }

    for (const s of filteredSessions) {
      const key = s.normalizedCwd || s.cwd.toLowerCase();
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          name: s.workspaceName || s.cwd.split(/[\\/]/).filter(Boolean).pop() || s.cwd,
          path: s.cwd,
          exists: true,
          sessions: [],
        };
        map.set(key, group);
      }
      group.sessions.push(s);
    }

    const q = query.trim().toLowerCase();
    const list = Array.from(map.values());
    if (!q) return list;
    return list.filter((g) => g.sessions.length > 0 || g.name.toLowerCase().includes(q) || g.path.toLowerCase().includes(q));
  }, [workspaces, filteredSessions, query]);

  const activeWs = workspaces.find((w) => w.path === selectedWorkspace);
  const activeWsName =
    activeWs?.name ||
    (selectedWorkspace ? selectedWorkspace.split(/[\\/]/).filter(Boolean).pop() || selectedWorkspace : '工作区');

  const currentThemeMeta = OKW_THEMES.find((t) => t.id === theme) ?? OKW_THEMES[OKW_THEMES.length - 1];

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

  const renderSessionRow = (session: SessionSummary, showWorkspace = false) => (
    <SessionRow
      key={session.sessionId}
      session={session}
      preferences={sessionList.preferences.get(session.sessionId) ?? NO_PREFERENCES}
      active={session.sessionId === activeSessionId}
      showWorkspace={showWorkspace}
      menuId={sessionList.menuId}
      menuOpen={session.sessionId === sessionList.menuSession?.sessionId}
      onOpen={() => {
        sessionList.update(session.sessionId, { unread: false });
        onOpenSession(session.sessionId, session.cwd);
        onClose();
      }}
      onMenu={(anchor) => sessionList.open(session.sessionId, anchor)}
      onUpdate={(patch) => sessionList.update(session.sessionId, patch)}
    />
  );

  const g5h = usage?.gemini5h;
  const g7d = usage?.geminiWeekly;

  const content = (
    <aside className="okw-sidebar flex h-full w-[min(19.5rem,86vw)] flex-col border-r lg:w-[292px]">
      {/* Brand Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5">
        <button
          type="button"
          onClick={() => onOpenInfoModal('updates')}
          className="group flex min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:bg-[var(--color-hover,rgba(148,163,184,0.1))]"
          title="检查 WebUI 与 CLI 更新"
        >
          <OkwHexMark className="h-5 w-5" />
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <span className="truncate text-xs font-semibold tracking-widest uppercase">
                AGY WEBUI
              </span>
              {webuiVersion && (
                <span className="shrink-0 font-mono text-[10px] opacity-45">
                  v{webuiVersion}
                </span>
              )}
            </div>
            {agyVersion && (
              <div className="truncate font-mono text-[10px] leading-tight opacity-45">
                CLI v{agyVersion}
              </div>
            )}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={onToggleDesktopCollapse}
            className="hidden h-7 w-7 items-center justify-center rounded-md opacity-60 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.1))] hover:opacity-100 lg:inline-flex"
            title="收起侧边栏"
            aria-label="收起侧边栏"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md opacity-60 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.1))] hover:opacity-100 lg:hidden"
            aria-label="关闭侧边栏"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Primary Action Strip (OKW vertical navigation style) */}
      <div className="space-y-2 px-3 pb-2.5">
        <button
          type="button"
          onClick={() => {
            onCreateSession();
            onClose();
          }}
          className="okw-btn-new-chat flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-[13px] font-medium transition active:scale-[0.99]"
        >
          <span className="flex items-center gap-2">
            <Plus className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            <span>新建会话</span>
          </span>
          <span className="max-w-28 truncate font-mono text-[10px] opacity-55">
            {activeWsName}
          </span>
        </button>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 opacity-45" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话或项目 (/resume)..."
            className="w-full rounded-md border border-[var(--color-line,rgba(148,163,184,0.22))] bg-transparent py-1.5 pr-3 pl-8 text-xs outline-none transition placeholder:opacity-45 focus:border-[var(--okw-accent-line,#6366f1)] focus:bg-[var(--okw-surface,rgba(148,163,184,0.08))]"
          />
        </div>
      </div>

      {/* OKW Conversation Bar Header + Flat/Grouped Switch */}
      <div className="border-t border-[var(--color-line,rgba(148,163,184,0.15))] px-3 pt-2.5 pb-1.5">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] font-medium tracking-wider uppercase opacity-55">
            {viewMode === 'grouped' ? '项目' : '会话'}
          </span>
          <div className="flex items-center gap-0.5">
            {onAddWorkspace && (
              <button
                type="button"
                onClick={openAddWorkspaceModal}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
                title="添加工作文件夹"
              >
                <FolderPlus className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
                <span>添加目录</span>
              </button>
            )}
            <button
              type="button"
              onClick={onRefreshSessions}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md opacity-60 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
              title="刷新会话列表"
              aria-label="刷新会话列表"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div
            role="group"
            aria-label="列表视图"
            className="inline-flex items-center gap-0.5 rounded-md bg-[var(--color-hover,rgba(148,163,184,0.12))] p-0.5 text-[11px]"
          >
            <button
              type="button"
              aria-pressed={viewMode === 'flat'}
              onClick={() => changeViewMode('flat')}
              className={`rounded-sm px-2.5 py-0.5 font-medium transition ${
                viewMode === 'flat'
                  ? 'bg-[var(--okw-surface,rgba(255,255,255,0.9))] shadow-xs ring-1 ring-[var(--color-line,rgba(148,163,184,0.2))]'
                  : 'opacity-55 hover:opacity-90'
              }`}
            >
              平铺
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'grouped'}
              onClick={() => changeViewMode('grouped')}
              className={`rounded-sm px-2.5 py-0.5 font-medium transition ${
                viewMode === 'grouped'
                  ? 'bg-[var(--okw-surface,rgba(255,255,255,0.9))] shadow-xs ring-1 ring-[var(--color-line,rgba(148,163,184,0.2))]'
                  : 'opacity-55 hover:opacity-90'
              }`}
            >
              按项目
            </button>
          </div>

          <SessionListScope
            viewMode={viewMode}
            showAll={showAllWorkspacesSessions}
            workspaceName={activeWsName}
            showDone={sessionList.showDone}
            onToggleShowAll={onToggleShowAll}
            onToggleDone={() => sessionList.setShowDone((show) => !show)}
          />
        </div>
      </div>

      {/* Session / Project Tree List */}
      <div className="flex-1 overflow-y-auto px-2 py-1">
        {sessionsLoading && sessions.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-xs opacity-55">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            加载历史会话...
          </div>
        ) : viewMode === 'grouped' ? (
          projectGroups.length === 0 ? (
            <div className="py-8 text-center text-xs opacity-55">
              暂无匹配的项目或会话
            </div>
          ) : (
            <div className="space-y-1.5">
              {projectGroups.map((group) => {
                const isCollapsed = collapsedGroups.has(group.key) && !query.trim();
                const isSelectedGroup = group.path === selectedWorkspace;
                return (
                  <div key={group.key} className="space-y-0.5">
                    <div
                      className={`group/proj flex items-center gap-1 rounded-md px-1.5 py-1 transition ${
                        isSelectedGroup
                          ? 'bg-[var(--color-hover,rgba(148,163,184,0.1))]'
                          : 'hover:bg-[var(--color-hover,rgba(148,163,184,0.08))]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectWorkspace(group.path);
                          toggleGroupCollapsed(group.key);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        title={group.path}
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-45" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-45" />
                        )}
                        {isCollapsed ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 opacity-65" />
                        ) : (
                          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-xs font-medium">
                          {group.name}
                        </span>
                        {!group.exists && (
                          <span className="shrink-0 rounded bg-rose-500/15 px-1 text-[9px] text-rose-400">
                            缺失
                          </span>
                        )}
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/proj:opacity-100 focus-within:opacity-100">
                        <button
                          type="button"
                          onClick={() => {
                            onCreateSession(group.path);
                            onClose();
                          }}
                          className="rounded p-1 opacity-75 hover:bg-[var(--color-hover,rgba(148,163,184,0.16))] hover:opacity-100"
                          title={`在 ${group.name} 新建会话`}
                          aria-label={`在 ${group.name} 新建会话`}
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        {onRemoveWorkspace && group.source === 'settings' && (
                          <button
                            type="button"
                            onClick={() => void onRemoveWorkspace(group.path)}
                            className="rounded p-1 opacity-70 hover:bg-rose-500/15 hover:text-rose-400 hover:opacity-100"
                            title="从列表移除此目录"
                            aria-label={`移除 ${group.name}`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {!isCollapsed && (
                      <div className="space-y-0.5 pl-3">
                        {group.sessions.length > 0 ? (
                          group.sessions.map((s) => renderSessionRow(s, false))
                        ) : (
                          <div className="px-2.5 py-1 text-[11px] opacity-40">暂无对话</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : filteredSessions.length === 0 ? (
          <div className="py-8 text-center text-xs opacity-55">
            暂无匹配的历史会话
          </div>
        ) : (
          <div className="space-y-0.5">
            {filteredSessions.map((s) => renderSessionRow(s, showAllWorkspacesSessions))}
          </div>
        )}
      </div>

      {/* Compact Frosted Footer: Quota Mini Bar + Theme & Tools */}
      <div className="border-t border-[var(--color-line,rgba(148,163,184,0.15))] px-3 py-2">
        <div
          onClick={() => onOpenInfoModal('usage')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenInfoModal('usage');
            }
          }}
          className="mb-2 cursor-pointer rounded-lg border border-[var(--color-line,rgba(148,163,184,0.16))] bg-[var(--okw-surface,rgba(148,163,184,0.06))] px-2.5 py-1.5 transition hover:border-[var(--okw-accent-line,rgba(99,102,241,0.4))]"
          title="点击查看详细模型额度与刷新倒计时"
        >
          {usage?.error && !g5h && !g7d ? (
            <div className="flex items-center justify-between text-[11px] text-amber-400">
              <span className="flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" />
                额度获取失败
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRefreshUsage();
                }}
                className="underline opacity-85 hover:opacity-100"
              >
                重试
              </button>
            </div>
          ) : (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="opacity-65">
                  5H{' '}
                  <strong className={`font-mono ${g5h ? quotaColorClass(g5h.remainingPercent) : 'opacity-60'}`}>
                    {g5h ? `${g5h.remainingPercent}%` : '--'}
                  </strong>
                  {g5h?.resetTime && (
                    <span className="ml-1 font-mono text-[10px] opacity-50">
                      {formatResetCountdown(g5h.resetTime)}
                    </span>
                  )}
                </span>
                <span className="opacity-65">
                  7D{' '}
                  <strong className={`font-mono ${g7d ? quotaColorClass(g7d.remainingPercent) : 'opacity-60'}`}>
                    {g7d ? `${g7d.remainingPercent}%` : '--'}
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRefreshUsage();
                  }}
                  className="rounded p-0.5 opacity-55 transition hover:opacity-100"
                  title="刷新额度"
                >
                  <RefreshCw className={`h-3 w-3 ${usageLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              {(g5h || g7d) && (
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="h-1 overflow-hidden rounded-full bg-white/10">
                    <div
                      className={`h-full rounded-full ${g5h ? quotaBarClass(g5h.remainingPercent) : ''}`}
                      style={{ width: `${Math.max(2, g5h?.remainingPercent ?? 0)}%` }}
                    />
                  </div>
                  <div className="h-1 overflow-hidden rounded-full bg-white/10">
                    <div
                      className={`h-full rounded-full ${g7d ? quotaBarClass(g7d.remainingPercent) : ''}`}
                      style={{ width: `${Math.max(2, g7d?.remainingPercent ?? 0)}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-5 gap-1">
          <button
            type="button"
            onClick={onOpenThemePicker}
            className="flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[10px] opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 active:scale-95"
            title={`当前主题：${currentThemeMeta.label}`}
          >
            <span className="relative inline-flex">
              <Palette className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            </span>
            <span>主题</span>
          </button>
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
              className="flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[10px] opacity-65 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 active:scale-95"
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
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-xs"
        onClick={() => !addSubmitting && setAddModalOpen(false)}
      >
        <div
          className="okw-dialog agy-modal-in flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-[var(--color-line,rgba(148,163,184,0.2))] px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <FolderPlus className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
              添加工作文件夹
            </div>
            <button
              type="button"
              onClick={() => !addSubmitting && setAddModalOpen(false)}
              className="rounded-lg p-1 opacity-65 hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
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
                className="min-w-0 flex-1 rounded-xl border border-[var(--color-line-strong,rgba(148,163,184,0.3))] bg-black/15 px-3 py-2 font-mono text-xs outline-none focus:border-[var(--okw-accent-line,#6366f1)]"
              />
              <button
                type="submit"
                disabled={addSubmitting || !pathInput.trim()}
                className="okw-send-btn inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium transition disabled:opacity-50"
              >
                {addSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                添加
              </button>
            </form>

            {addError && (
              <div className="rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-400">
                {addError}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--color-hover,rgba(148,163,184,0.1))] px-2.5 py-1.5 text-[11px]">
              <div className="min-w-0 flex-1 truncate font-mono opacity-80">
                {browseData?.currentPath || '全部磁盘'}
              </div>
              {browseData && browseData.parentPath !== null && (
                <button
                  type="button"
                  disabled={browseLoading}
                  onClick={() => void loadBrowseDir(browseData.parentPath || undefined)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--okw-accent,#6366f1)] hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]"
                >
                  <CornerLeftUp className="h-3 w-3" />
                  上一级
                </button>
              )}
            </div>

            <div className="max-h-64 space-y-1 overflow-y-auto rounded-xl border border-[var(--color-line,rgba(148,163,184,0.2))] p-1.5">
              {browseLoading ? (
                <div className="flex items-center justify-center py-8 text-xs opacity-60">
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  读取目录中...
                </div>
              ) : browseData && browseData.entries.length > 0 ? (
                browseData.entries.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--color-hover,rgba(148,163,184,0.1))]"
                  >
                    <button
                      type="button"
                      onClick={() => void loadBrowseDir(entry.path)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#f59e0b)]" />
                      <span className="truncate">{entry.name}</span>
                    </button>
                    <button
                      type="button"
                      disabled={addSubmitting}
                      onClick={() => void handleConfirmAddWorkspace(entry.path)}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--okw-accent,#6366f1)] hover:bg-[var(--color-hover,rgba(148,163,184,0.14))]"
                    >
                      选择
                    </button>
                  </div>
                ))
              ) : (
                <div className="py-6 text-center text-xs opacity-55">此目录下没有子文件夹</div>
              )}
            </div>
          </div>
        </div>
      </div>,
      document.body
    );

  const sidebar = isDesktop ? (
    <div
      inert={desktopCollapsed}
      className={`h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
        desktopCollapsed ? 'w-0' : 'w-[292px]'
      }`}
    >
      {content}
    </div>
  ) : createPortal(
    <div
      ref={mobileOverlayRef}
      className={`fixed inset-0 z-40 overflow-hidden transition-opacity duration-200 ease-out ${
        open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
      }`}
      aria-hidden={!open}
    >
      <div
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs transition-opacity duration-200"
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
    document.body,
  );

  return (
    <>
      {sidebar}
      {addWorkspaceModal}
      <SessionRowActions
        menuId={sessionList.menuId}
        target={sessionList.target}
        session={sessionList.menuSession}
        preferences={menuPreferences}
        operations={sessionOperations}
        onDismiss={sessionList.dismiss}
        onUpdate={sessionList.update}
      />
    </>
  );
}
