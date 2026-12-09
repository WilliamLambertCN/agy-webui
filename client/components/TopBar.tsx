import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  Bell,
  BellOff,
  Check,
  Copy,
  FolderGit2,
  FolderTree,
  GitBranch,
  Loader2,
  LogOut,
  Menu,
  MessagesSquare,
  Palette,
  PanelLeftOpen,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { ContextUsage, GitStatusSummary, SystemStatus, UsageSummary } from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import {
  contextBarClass,
  formatResetCountdown,
  formatTokens,
  quotaColorClass,
} from '../lib/format';
import type { InfoModalTab } from '../hooks/useAgyWebUI';

interface TopBarProps {
  status: SystemStatus | null;
  usage: UsageSummary | null;
  usageLoading: boolean;
  sessionLoading: boolean;
  isSessionRunning?: boolean;
  compacting?: boolean;
  contextUsage: ContextUsage | null;
  gitStatus: GitStatusSummary | null;
  selectedWorkspaceName: string;
  selectedWorkspacePath: string;
  sessionId: string | null;
  sessionTitle: string;
  wsConnected: boolean;
  desktopSidebarCollapsed: boolean;
  rightPanelTab: 'explorer' | 'sidechat' | 'git' | null;
  sideRunning: boolean;
  soundEnabled: boolean;
  pendingPermissionCount: number;
  onToggleSidebar: () => void;
  onExpandDesktopSidebar: () => void;
  onToggleRightPanel: (tab: 'explorer' | 'sidechat' | 'git') => void;
  onOpenThemePicker: () => void;
  onToggleSound: () => void;
  onOpenInfoModal: (tab: InfoModalTab) => void;
  onRefreshUsage: () => void;
  onSyncSession: () => void;
  onCompactSession?: () => void;
  onLogout: (
    scope: 'current' | 'all',
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; aborted?: boolean; error?: string }> | void;
}

export function TopBar({
  status,
  usage,
  usageLoading,
  sessionLoading,
  isSessionRunning = false,
  compacting = false,
  contextUsage,
  gitStatus,
  selectedWorkspaceName,
  selectedWorkspacePath,
  sessionId,
  sessionTitle,
  wsConnected,
  desktopSidebarCollapsed,
  rightPanelTab,
  sideRunning,
  soundEnabled,
  pendingPermissionCount,
  onToggleSidebar,
  onExpandDesktopSidebar,
  onToggleRightPanel,
  onOpenThemePicker,
  onToggleSound,
  onOpenInfoModal,
  onRefreshUsage,
  onSyncSession,
  onCompactSession,
  onLogout,
}: TopBarProps) {
  const [copiedField, setCopiedField] = useState<'id' | 'path' | 'title' | null>(null);
  const [infoPopoverOpen, setInfoPopoverOpen] = useState(false);
  const [logoutModalOpen, setLogoutModalOpen] = useState(false);
  const [logoutSubmittingScope, setLogoutSubmittingScope] = useState<'current' | 'all' | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const logoutAbortRef = useRef<AbortController | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const g5h = usage?.gemini5h;
  const g7d = usage?.geminiWeekly;
  const isHealthy = wsConnected && Boolean(status?.acpConnected);

  const computePopoverPos = useCallback((): { top: number; left: number } | null => {
    if (typeof window === 'undefined' || window.innerWidth < 640) return null;
    const rect = titleButtonRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const popoverWidth = 384; // matches sm:w-96
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    return {
      top: Math.round(rect.bottom + 8),
      left: Math.round(Math.max(12, Math.min(rect.left, maxLeft))),
    };
  }, []);

  const closeInfoPopover = useCallback(() => {
    setInfoPopoverOpen(false);
    setPopoverPos(null);
  }, []);

  const toggleInfoPopover = useCallback(() => {
    const next = !infoPopoverOpen;
    setPopoverPos(next ? computePopoverPos() : null);
    setInfoPopoverOpen(next);
  }, [infoPopoverOpen, computePopoverPos]);

  useEffect(() => {
    if (!infoPopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeInfoPopover();
    };
    const onResize = () => {
      setPopoverPos(computePopoverPos());
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [infoPopoverOpen, computePopoverPos, closeInfoPopover]);

  const closeLogoutModal = useCallback(() => {
    logoutAbortRef.current?.abort();
    logoutAbortRef.current = null;
    setLogoutSubmittingScope(null);
    setLogoutError(null);
    setLogoutModalOpen(false);
  }, []);

  useEffect(() => () => logoutAbortRef.current?.abort(), []);

  useEffect(() => {
    if (!logoutModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeLogoutModal();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [logoutModalOpen, closeLogoutModal]);

  const handleConfirmLogout = (scope: 'current' | 'all') => {
    if (logoutSubmittingScope) return;
    const controller = new AbortController();
    logoutAbortRef.current = controller;
    setLogoutSubmittingScope(scope);
    setLogoutError(null);
    void Promise.resolve(onLogout(scope, controller.signal))
      .then((res) => {
        if (logoutAbortRef.current !== controller) return;
        logoutAbortRef.current = null;
        setLogoutSubmittingScope(null);
        if (res && !res.ok) {
          if (res.aborted) {
            setLogoutModalOpen(false);
          } else {
            setLogoutError(res.error || '未能确认服务端已撤销登录凭证，请检查网络后重试');
          }
          return;
        }
        setLogoutModalOpen(false);
      })
      .catch((err) => {
        if (logoutAbortRef.current !== controller) return;
        logoutAbortRef.current = null;
        setLogoutSubmittingScope(null);
        setLogoutError(err instanceof Error ? err.message : '退出失败，请检查网络后重试');
      });
  };

  const copyValue = (field: 'id' | 'path' | 'title', val: string) => {
    if (!val) return;
    void copyText(val).then((ok) => {
      if (!ok) return;
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((c) => (c === field ? null : c)), 1500);
    });
  };

  const handleRequestNotifications = () => {
    const enabling = !soundEnabled;
    onToggleSound();
    if (enabling && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
  };

  return (
    <header className="okw-topbar relative z-30 shrink-0 border-b">
      <div className="flex h-12 items-center justify-between gap-2 px-2.5 sm:px-4">
        {/* Left: Menu + Status + Workspace/Title */}
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg opacity-75 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 lg:hidden"
            aria-label="展开侧边栏"
          >
            <Menu className="h-5 w-5" />
            {pendingPermissionCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-slate-950">
                {pendingPermissionCount}
              </span>
            )}
          </button>

          {desktopSidebarCollapsed && (
            <button
              type="button"
              onClick={onExpandDesktopSidebar}
              className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg opacity-75 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 lg:flex"
              title="展开侧边栏"
              aria-label="展开侧边栏"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          )}

          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isHealthy
                  ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]'
                  : wsConnected
                    ? 'bg-amber-400'
                    : 'bg-rose-500'
              }`}
              title={
                isHealthy
                  ? `ACP 已连接 (${status?.acpServerName})`
                  : wsConnected
                    ? 'ACP 初始化中...'
                    : 'WebSocket 断线重连中...'
              }
            />
            <button
              ref={titleButtonRef}
              type="button"
              onClick={toggleInfoPopover}
              className="flex min-w-0 items-baseline gap-1.5 truncate rounded-md px-1.5 py-0.5 text-left text-sm transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] active:scale-[0.99]"
              title="点击查看完整会话名称、ID 与工作空间路径"
            >
              {selectedWorkspaceName && (
                <span className="hidden shrink-0 text-xs font-medium opacity-55 sm:inline">
                  {selectedWorkspaceName}
                  {sessionTitle ? ' /' : ''}
                </span>
              )}
              <span className="truncate font-semibold">
                {sessionTitle || selectedWorkspaceName || 'AGY WebUI'}
              </span>
            </button>
          </div>
        </div>

        {/* Right: Metrics + Git + Actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Context Window Indicator + Quick /compact */}
          {contextUsage && contextUsage.size > 0 && (() => {
            const isOverLimit = contextUsage.used >= contextUsage.size;
            const isNearLimit = contextUsage.used >= contextUsage.size * 0.85;
            return (
              <div className="hidden items-center gap-1 md:flex">
                <button
                  type="button"
                  onClick={() => onOpenInfoModal('config')}
                  className={`okw-pill flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition ${
                    isOverLimit
                      ? 'border-rose-500/60 bg-rose-500/15 text-rose-500 dark:text-rose-300'
                      : isNearLimit
                        ? 'border-amber-500/50 bg-amber-500/10 text-amber-600 dark:text-amber-300'
                        : ''
                  }`}
                  title={`当前会话上下文：${contextUsage.used.toLocaleString()} / ${contextUsage.size.toLocaleString()} tokens (${contextUsage.percentage}%)${
                    isOverLimit ? ' · 已超设定上限（本轮结束后自动压缩或可手动触发 /compact）' : ' · 点击配置模型上下文长度'
                  }`}
                >
                  <span className="opacity-70">CTX</span>
                  <div className="h-1.5 w-12 overflow-hidden rounded-full bg-white/10">
                    <div
                      className={`h-full rounded-full transition-all ${contextBarClass(contextUsage.percentage)}`}
                      style={{ width: `${Math.min(100, Math.max(2, contextUsage.percentage))}%` }}
                    />
                  </div>
                  <span className="font-mono">
                    {formatTokens(contextUsage.used)}/{formatTokens(contextUsage.size)}
                  </span>
                </button>
                {sessionId && onCompactSession && isNearLimit && (
                  <button
                    type="button"
                    disabled={compacting || isSessionRunning}
                    onClick={onCompactSession}
                    className="okw-pill inline-flex h-7 items-center gap-1 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2 text-[11px] font-medium text-amber-600 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-300"
                    title={
                      isSessionRunning
                        ? '本轮任务执行中；回合结束后将按自动压缩规则处理，或先停止任务后再点此压缩'
                        : '立即压缩上下文总结并创建轻量接续会话 (/compact)'
                    }
                  >
                    {compacting ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Archive className="h-3 w-3" />
                    )}
                    <span>{compacting ? '压缩中' : '压缩'}</span>
                  </button>
                )}
              </div>
            );
          })()}

          {/* 5H & 7D Quota Pills */}
          <button
            type="button"
            onClick={() => onOpenInfoModal('usage')}
            className="okw-pill hidden items-center gap-2 rounded-lg border px-2 py-1 text-[11px] transition sm:flex"
            title={
              g5h && g7d
                ? `Gemini 5H: ${g5h.remainingPercent}% (${formatResetCountdown(g5h.resetTime)}) | 7D: ${g7d.remainingPercent}% (${formatResetCountdown(g7d.resetTime)})`
                : '点击查看模型额度详情'
            }
          >
            <span>
              <span className="opacity-55">5H </span>
              <span className={`font-mono font-semibold ${g5h ? quotaColorClass(g5h.remainingPercent) : 'opacity-50'}`}>
                {g5h ? `${g5h.remainingPercent}%` : '--'}
              </span>
            </span>
            <span className="opacity-25">|</span>
            <span>
              <span className="opacity-55">7D </span>
              <span className={`font-mono font-semibold ${g7d ? quotaColorClass(g7d.remainingPercent) : 'opacity-50'}`}>
                {g7d ? `${g7d.remainingPercent}%` : '--'}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={onRefreshUsage}
            className="hidden h-8 w-8 items-center justify-center rounded-lg opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100 sm:flex"
            title="刷新额度"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${usageLoading ? 'animate-spin' : ''}`} />
          </button>

          {/* File Explorer & Side Chat (/btw) & Git Buttons */}
          <button
            type="button"
            onClick={() => onToggleRightPanel('explorer')}
            className={`okw-pill flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition ${
              rightPanelTab === 'explorer' ? 'border-[var(--okw-accent-line,#6366f1)] bg-[var(--okw-selected,rgba(99,102,241,0.16))]' : ''
            }`}
            title="工作区文件浏览器 (File Explorer)"
            aria-label="打开文件浏览器"
          >
            <FolderTree className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            <span className="hidden md:inline text-[11px]">文件</span>
          </button>

          <button
            type="button"
            onClick={() => onToggleRightPanel('sidechat')}
            className={`okw-pill relative flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition ${
              rightPanelTab === 'sidechat' ? 'border-[var(--okw-accent-line,#6366f1)] bg-[var(--okw-selected,rgba(99,102,241,0.16))]' : ''
            }`}
            title="打开右侧临时侧聊 (/btw)"
            aria-label="打开侧聊"
          >
            <MessagesSquare className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            <span className="hidden md:inline text-[11px]">/btw</span>
            {sideRunning && (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            )}
          </button>

          {gitStatus?.isRepo && (
            <button
              type="button"
              onClick={() => onToggleRightPanel('git')}
              className={`okw-pill flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition ${
                rightPanelTab === 'git' ? 'border-[var(--okw-accent-line,#6366f1)] bg-[var(--okw-selected,rgba(99,102,241,0.16))]' : ''
              }`}
              title="查看 Git 状态与代码 Diff"
            >
              <GitBranch className="h-3.5 w-3.5 text-[var(--okw-accent,#38bdf8)]" />
              <span className="max-w-20 truncate font-mono text-[11px]">{gitStatus.branch}</span>
              {gitStatus.changedCount > 0 && (
                <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] text-amber-300">
                  {gitStatus.changedCount}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={handleRequestNotifications}
            className="flex h-8 w-8 items-center justify-center rounded-lg opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
            title={soundEnabled ? '已开启提醒音/通知' : '已静音'}
          >
            {soundEnabled ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4 opacity-50" />}
          </button>

          <button
            type="button"
            onClick={onOpenThemePicker}
            className="flex h-8 w-8 items-center justify-center rounded-lg opacity-80 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
            title="切换氛围主题"
            aria-label="切换氛围主题"
          >
            <Palette className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
          </button>

          <button
            type="button"
            onClick={() => {
              closeInfoPopover();
              setLogoutError(null);
              setLogoutModalOpen(true);
            }}
            className="flex h-8 w-8 items-center justify-center rounded-lg opacity-70 transition hover:bg-rose-500/15 hover:text-rose-400 hover:opacity-100"
            title="退出登录"
            aria-label="退出登录"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Compact Mobile Telemetry Strip (< sm) */}
      <div className="flex items-center justify-between gap-2 overflow-x-auto border-t border-slate-100 px-3 py-1 text-[11px] text-slate-500 dark:border-slate-800/80 dark:text-slate-400 sm:hidden">
        <button
          type="button"
          onClick={toggleInfoPopover}
          className="flex min-w-0 max-w-44 items-center gap-1 rounded px-1 py-0.5 transition hover:bg-slate-100 active:scale-[0.98] dark:hover:bg-slate-800"
          title="点击查看完整会话与工作空间信息"
        >
          <FolderGit2 className="h-3 w-3 shrink-0 text-indigo-400" />
          <span className="truncate font-medium text-slate-700 dark:text-slate-300">
            {selectedWorkspaceName}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-2">
          {contextUsage && contextUsage.size > 0 && (
            <span className="font-mono text-sky-500 dark:text-sky-400">
              CTX {formatTokens(contextUsage.used)}/{formatTokens(contextUsage.size)} ({contextUsage.percentage}%)
            </span>
          )}
          <button
            type="button"
            onClick={() => onOpenInfoModal('usage')}
            className="flex items-center gap-1.5 font-mono"
          >
            <span className={g5h ? quotaColorClass(g5h.remainingPercent) : ''}>
              5H:{g5h ? `${g5h.remainingPercent}%` : '--'}
            </span>
            <span className={g7d ? quotaColorClass(g7d.remainingPercent) : ''}>
              7D:{g7d ? `${g7d.remainingPercent}%` : '--'}
            </span>
          </button>
        </div>
      </div>

      {/* Portal-rendered Session & Workspace Info Popover (never clipped by ChatArea) */}
      {infoPopoverOpen &&
        createPortal(
          <div className="agy-fade-in fixed inset-0 z-50" onClick={closeInfoPopover}>
            <div className="fixed inset-0 bg-slate-950/25 backdrop-blur-[1px]" />
            <div
              onClick={(e) => e.stopPropagation()}
              style={
                popoverPos
                  ? { top: `${popoverPos.top}px`, left: `${popoverPos.left}px`, right: 'auto' }
                  : undefined
              }
              className="okw-dialog agy-pop-down fixed top-14 right-3 left-3 z-10 space-y-3 rounded-2xl border p-4 text-xs shadow-2xl sm:w-96"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-700">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  会话与工作空间详情
                </span>
                <button
                  type="button"
                  onClick={closeInfoPopover}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭详情"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {sessionTitle && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <span>会话标题</span>
                    <button
                      type="button"
                      onClick={() => copyValue('title', sessionTitle)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                    >
                      {copiedField === 'title' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'title' ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <div className="break-words rounded-lg bg-slate-100 px-2.5 py-2 font-medium text-slate-900 dark:bg-slate-900/90 dark:text-slate-100">
                    {sessionTitle}
                  </div>
                </div>
              )}

              {selectedWorkspacePath && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <span>工作空间（{selectedWorkspaceName}）</span>
                    <button
                      type="button"
                      onClick={() => copyValue('path', selectedWorkspacePath)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                    >
                      {copiedField === 'path' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'path' ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <div className="break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] text-slate-700 dark:bg-slate-900/90 dark:text-slate-200">
                    {selectedWorkspacePath}
                  </div>
                </div>
              )}

              {sessionId && (
                <>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>会话 ID</span>
                      <button
                        type="button"
                        onClick={() => copyValue('id', sessionId)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                      >
                        {copiedField === 'id' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedField === 'id' ? '已复制' : '复制'}</span>
                      </button>
                    </div>
                    <div className="break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] text-slate-700 dark:bg-slate-900/90 dark:text-slate-200">
                      {sessionId}
                    </div>
                  </div>
                  <div className="border-t border-slate-200 pt-2.5 dark:border-slate-700">
                    <button
                      type="button"
                      disabled={sessionLoading}
                      onClick={() => {
                        setInfoPopoverOpen(false);
                        onSyncSession();
                      }}
                      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs font-medium text-indigo-600 transition hover:bg-indigo-500/20 disabled:opacity-50 dark:text-sky-300"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${sessionLoading ? 'animate-spin' : ''}`} />
                      <span>从本地 CLI 同步最新记录</span>
                    </button>
                    <div className="mt-1 text-center text-[10px] text-slate-400">
                      若在电脑终端继续了本会话，点击此处重新从磁盘同步最新消息
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body
        )}

      {/* Logout Confirmation Modal (prevents accidental logout & lets user pick current vs all devices) */}
      {logoutModalOpen &&
        createPortal(
          <div
            className="agy-fade-in fixed inset-0 z-50 flex items-center justify-center p-4"
            onClick={closeLogoutModal}
          >
            <div className="fixed inset-0 bg-slate-950/40 backdrop-blur-[2px]" />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="agy-logout-dialog-title"
              onClick={(e) => e.stopPropagation()}
              className="okw-dialog agy-pop-down relative z-10 w-full max-w-sm space-y-3.5 rounded-2xl border p-4 text-xs shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2.5 dark:border-slate-800">
                <span
                  id="agy-logout-dialog-title"
                  className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100"
                >
                  <LogOut className="h-4 w-4 text-slate-500 dark:text-slate-400" />
                  退出登录
                </span>
                <button
                  type="button"
                  onClick={closeLogoutModal}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  aria-label="取消退出"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                请选择退出范围，避免误触导致其他已连接设备掉线：
              </p>

              {logoutError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-600 dark:text-rose-300"
                >
                  {logoutError}
                </div>
              )}

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={logoutSubmittingScope !== null}
                  onClick={() => handleConfirmLogout('current')}
                  className="flex w-full items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left transition hover:border-indigo-400/70 hover:bg-indigo-500/5 active:scale-[0.99] disabled:opacity-50 dark:border-slate-700/80 dark:bg-slate-800/70 dark:hover:border-indigo-500/60 dark:hover:bg-indigo-500/10"
                >
                  {logoutSubmittingScope === 'current' ? (
                    <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-indigo-500 dark:text-sky-400" />
                  ) : (
                    <LogOut className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500 dark:text-sky-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {logoutSubmittingScope === 'current' ? '正在退出当前设备...' : '仅退出当前设备'}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      仅撤销当前浏览器的登录凭证并断开本端连接，不影响手机/电脑等其他已登录设备
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={logoutSubmittingScope !== null}
                  onClick={() => handleConfirmLogout('all')}
                  className="flex w-full items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/5 px-3 py-2.5 text-left transition hover:border-rose-500/60 hover:bg-rose-500/10 active:scale-[0.99] disabled:opacity-50 dark:border-rose-500/35 dark:bg-rose-500/10 dark:hover:bg-rose-500/15"
                >
                  {logoutSubmittingScope === 'all' ? (
                    <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-rose-500 dark:text-rose-400" />
                  ) : (
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500 dark:text-rose-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-rose-600 dark:text-rose-300">
                      {logoutSubmittingScope === 'all' ? '正在退出所有设备...' : '退出所有设备'}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      立即作废全部设备的登录凭证并强制断开所有 WebSocket 连接（适用于公共设备或凭证泄露）
                    </div>
                  </div>
                </button>
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={closeLogoutModal}
                  className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {logoutSubmittingScope !== null ? '取消请求' : '取消'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </header>
  );
}
