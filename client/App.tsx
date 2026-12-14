import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { ChatArea } from './components/ChatArea';
import { Composer } from './components/Composer';
import { SubagentContext } from './lib/subagent-feed';
import { SubagentDock } from './components/SubagentPanel';
import { ElicitationBar } from './components/ElicitationBar';
import { FileViewerDrawer } from './components/FileViewerDrawer';
import { ImageLightbox, type ImagePreviewTarget } from './components/ImageLightbox';
import { InfoModal } from './components/InfoModal';
import { LoginScreen } from './components/LoginScreen';
import { PermissionBar } from './components/PermissionBar';
import { RightPanel, type RightPanelTab } from './components/RightPanel';
import { Sidebar } from './components/Sidebar';
import { ThemePicker } from './components/ThemePicker';
import { TopBar } from './components/TopBar';
import { useAgyWebUI } from './hooks/useAgyWebUI';
import { computeNextQuotaTimerDelayMs, resolveDisplayUsage } from './lib/format';
import {
  applyOkwTheme,
  readStoredDarkTheme,
  readStoredOkwTheme,
  type OkwThemeId,
} from './lib/theme';

function isElementClippedOutsideView(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;

  let visibleTop = 0;
  let visibleBottom = window.innerHeight;
  let visibleLeft = 0;
  let visibleRight = window.innerWidth;

  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    const clipsY =
      style.overflowY === 'auto' ||
      style.overflowY === 'scroll' ||
      style.overflowY === 'hidden' ||
      style.overflowY === 'clip';
    const clipsX =
      style.overflowX === 'auto' ||
      style.overflowX === 'scroll' ||
      style.overflowX === 'hidden' ||
      style.overflowX === 'clip';
    if (clipsY || clipsX) {
      const parentRect = parent.getBoundingClientRect();
      if (clipsY) {
        visibleTop = Math.max(visibleTop, parentRect.top);
        visibleBottom = Math.min(visibleBottom, parentRect.bottom);
      }
      if (clipsX) {
        visibleLeft = Math.max(visibleLeft, parentRect.left);
        visibleRight = Math.min(visibleRight, parentRect.right);
      }
    }
    parent = parent.parentElement;
  }

  const visibleHeight = visibleBottom - visibleTop;
  const visibleWidth = visibleRight - visibleLeft;
  if (visibleHeight <= 0 || visibleWidth <= 0) return true;

  const clippedY =
    rect.height <= visibleHeight
      ? rect.top < visibleTop - 2 || rect.bottom > visibleBottom + 2
      : rect.bottom <= visibleTop + 4 || rect.top >= visibleBottom - 4;
  const clippedX =
    rect.width <= visibleWidth
      ? rect.left < visibleLeft - 2 || rect.right > visibleRight + 2
      : rect.right <= visibleLeft + 4 || rect.left >= visibleRight - 4;
  return clippedY || clippedX;
}

type AppUI = ReturnType<typeof useAgyWebUI>;

function useSessionHeader({ authenticated, activeSession }: AppUI) {
  const sessionTitle = activeSession?.title || '';
  const pageTitle = authenticated ? sessionTitle.trim() : '';
  useEffect(() => {
    document.title = pageTitle ? `${pageTitle} - AGY WebUI` : 'AGY WebUI';
  }, [pageTitle]);

  return {
    sessionId: activeSession?.sessionId || null,
    sessionTitle,
    isRunning: Boolean(activeSession?.isRunning),
    contextUsage: activeSession?.usage || null,
  };
}

function resolveWorkspace({ status, selectedWorkspace }: AppUI, activeCwd: string) {
  const workspaces = status?.workspaces || [];
  const activeWsInfo = workspaces.find((w) => w.path === activeCwd) || workspaces.find((w) => w.path === selectedWorkspace);
  return { workspaces, selectedWorkspaceName: activeWsInfo?.name || activeCwd };
}

function resolveComposerOptions({ activeSession, draftConfigOptions, draftModes, draftCommands }: AppUI) {
  return {
    configOptions: activeSession?.configOptions.length ? activeSession.configOptions : draftConfigOptions,
    modes: activeSession?.modes || draftModes,
    availableCommands: activeSession?.availableCommands.length ? activeSession.availableCommands : draftCommands,
  };
}

export default function App() {
  const ui = useAgyWebUI();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [desktopCollapsed, setDesktopCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agy_webui.sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab | null>(null);
  const [filePreviewReq, setFilePreviewReq] = useState<FilePreviewRequest | null>(null);
  const [fileDrawerMounted, setFileDrawerMounted] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null);
  const [pendingSend, setPendingSend] = useState<{ sessionId: string | null } | null>(null);
  const activeCwdRef = useRef<string>('');
  const fileReturnTargetRef = useRef<HTMLElement | null>(null);
  const flashedFileSourceRef = useRef<HTMLElement | null>(null);
  const fileReturnDelayTimerRef = useRef<number | null>(null);
  const fileReturnFlashTimerRef = useRef<number | null>(null);
  const activeCwd = ui.activeSession?.cwd || ui.selectedWorkspace;
  useEffect(() => {
    activeCwdRef.current = activeCwd || '';
  }, [activeCwd]);

  const clearFileReturnFlash = React.useCallback(() => {
    if (fileReturnDelayTimerRef.current !== null) {
      window.clearTimeout(fileReturnDelayTimerRef.current);
      fileReturnDelayTimerRef.current = null;
    }
    if (fileReturnFlashTimerRef.current !== null) {
      window.clearTimeout(fileReturnFlashTimerRef.current);
      fileReturnFlashTimerRef.current = null;
    }
    if (flashedFileSourceRef.current) {
      flashedFileSourceRef.current.classList.remove('agy-return-flash');
      flashedFileSourceRef.current = null;
    }
  }, []);

  useEffect(() => clearFileReturnFlash, [clearFileReturnFlash]);

  const openFilePreview = React.useCallback(
    (req: FilePreviewRequest, sourceEl?: HTMLElement) => {
      clearFileReturnFlash();
      fileReturnTargetRef.current = sourceEl ?? null;
      setFileDrawerMounted(true);
      setFilePreviewReq({ ...req, cwd: req.cwd || activeCwdRef.current || undefined });
    },
    [clearFileReturnFlash]
  );
  const closeRightPanel = React.useCallback(() => {
    setRightPanelTab(null);
  }, []);
  const toggleRightPanelTab = React.useCallback((tab: RightPanelTab) => {
    if (tab === 'git' && activeCwdRef.current) {
      void ui.refreshGitStatus(activeCwdRef.current);
    }
    setRightPanelTab((curr) => (curr === tab ? null : tab));
  }, [ui]);
  const closeFilePreview = React.useCallback(() => {
    setFilePreviewReq(null);
    const targetEl = fileReturnTargetRef.current;
    fileReturnTargetRef.current = null;
    if (!targetEl || !targetEl.isConnected) return;
    clearFileReturnFlash();
    // Wait for drawer fade-out transition so the full two-pulse amber flash is clearly visible
    fileReturnDelayTimerRef.current = window.setTimeout(() => {
      fileReturnDelayTimerRef.current = null;
      if (!targetEl.isConnected) return;
      if (isElementClippedOutsideView(targetEl)) {
        targetEl.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
      targetEl.classList.remove('agy-return-flash');
      void targetEl.offsetWidth;
      targetEl.classList.add('agy-return-flash');
      flashedFileSourceRef.current = targetEl;
      fileReturnFlashTimerRef.current = window.setTimeout(() => {
        targetEl.classList.remove('agy-return-flash');
        if (flashedFileSourceRef.current === targetEl) flashedFileSourceRef.current = null;
        fileReturnFlashTimerRef.current = null;
      }, 1550);
    }, 180);
  }, [clearFileReturnFlash]);
  const closeImagePreview = React.useCallback(() => {
    setPreviewImage(null);
  }, []);
  const [okwTheme, setOkwTheme] = useState<OkwThemeId>(readStoredOkwTheme);
  const [dark, setDark] = useState<boolean>(readStoredDarkTheme);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sideInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    applyOkwTheme(okwTheme, dark, true);
  }, [okwTheme, dark]);

  const toggleDesktopCollapsed = React.useCallback(() => {
    setDesktopCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('agy_webui.sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const { sessionId, sessionTitle, isRunning, contextUsage } = useSessionHeader(ui);

  const [quotaNowMs, setQuotaNowMs] = useState<number>(() => Date.now());
  const fetchedUsageMs = ui.usage?.fetchedAt ? Date.parse(ui.usage.fetchedAt) : NaN;
  const effectiveQuotaNowMs = Math.max(
    quotaNowMs,
    ui.usageUpdatedAtMs,
    Number.isFinite(fetchedUsageMs) ? fetchedUsageMs : 0
  );
  const displayUsageState = useMemo(
    () => resolveDisplayUsage(ui.usage, effectiveQuotaNowMs),
    [ui.usage, effectiveQuotaNowMs]
  );

  useEffect(() => {
    if (ui.infoModalTab === 'usage') {
      setQuotaNowMs(Date.now());
    }
  }, [ui.infoModalTab]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setQuotaNowMs(Date.now());
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const delay = computeNextQuotaTimerDelayMs(displayUsageState.nextResetAtMs, Date.now());
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      setQuotaNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [displayUsageState.nextResetAtMs, effectiveQuotaNowMs]);

  if (!ui.authChecked) {
    return (
      <div className="okw-app-shell flex h-full w-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--okw-accent,#6366f1)]" />
      </div>
    );
  }

  if (!ui.authenticated) {
    return (
      <>
        <LoginScreen
          onLogin={ui.login}
          theme={okwTheme}
          onOpenThemePicker={() => setThemePickerOpen(true)}
          notice={ui.toastError}
          onDismissNotice={ui.dismissError}
        />
        <ThemePicker
          open={themePickerOpen}
          theme={okwTheme}
          originalDark={dark}
          onSelectTheme={setOkwTheme}
          onToggleOriginalDark={setDark}
          onClose={() => setThemePickerOpen(false)}
        />
      </>
    );
  }

  const { workspaces, selectedWorkspaceName } = resolveWorkspace(ui, activeCwd);

  const handleOpenResume = () => {
    setSidebarOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 100);
  };

  const handleFocusComposer = () => {
    composerInputRef.current?.focus();
  };

  const handleOpenSideChat = (initialQuestion?: string) => {
    setRightPanelTab('sidechat');
    if (initialQuestion) {
      void ui.sendSidePrompt(initialQuestion);
    } else {
      window.setTimeout(() => sideInputRef.current?.focus(), 140);
    }
  };

  const { configOptions, modes, availableCommands } = resolveComposerOptions(ui);
  const turboEnabled = ui.status?.toolPermission === 'always-proceed';

  return (
    <div className="okw-app-shell flex h-full w-full overflow-hidden text-slate-900 dark:text-slate-100">
      <Sidebar
        open={sidebarOpen}
        desktopCollapsed={desktopCollapsed}
        onToggleDesktopCollapse={toggleDesktopCollapsed}
        onClose={() => setSidebarOpen(false)}
        webuiVersion={ui.status?.webuiVersion}
        agyVersion={ui.status?.agyVersion}
        workspaces={workspaces}
        selectedWorkspace={ui.selectedWorkspace}
        onSelectWorkspace={ui.setSelectedWorkspace}
        onAddWorkspace={ui.addWorkspace}
        onRemoveWorkspace={ui.removeWorkspace}
        showAllWorkspacesSessions={ui.showAllWorkspacesSessions}
        onToggleShowAll={ui.setShowAllWorkspacesSessions}
        sessions={ui.sessions}
        sessionsLoading={ui.sessionsLoading}
        activeSessionId={sessionId}
        onRefreshSessions={() => void ui.refreshSessions(ui.selectedWorkspace, ui.showAllWorkspacesSessions, true)}
        onCreateSession={(cwdOverride) => {
          if (cwdOverride) ui.setSelectedWorkspace(cwdOverride);
          ui.startDraftSession();
          window.setTimeout(() => composerInputRef.current?.focus(), 180);
        }}
        onOpenSession={(id, cwd) => void ui.openSession(id, cwd)}
        sessionOperations={{
          fork: async (id) => { await ui.forkSession(id); setSidebarOpen(false); },
          reload: ui.reloadSidebarSession,
          rename: ui.renameSession,
          delete: ui.deleteSession,
        }}
        usage={displayUsageState.usage}
        usageLoading={ui.usageLoading}
        onRefreshUsage={() => void ui.refreshUsage(true)}
        onOpenInfoModal={ui.setInfoModalTab}
        theme={okwTheme}
        onOpenThemePicker={() => setThemePickerOpen(true)}
        searchInputRef={searchInputRef}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-transparent">
        <TopBar
          status={ui.status}
          usage={displayUsageState.usage}
          usageLoading={ui.usageLoading}
          sessionLoading={ui.sessionLoading}
          isSessionRunning={isRunning}
          compacting={ui.compacting}
          contextUsage={contextUsage}
          gitStatus={ui.gitStatus}
          selectedWorkspaceName={selectedWorkspaceName}
          selectedWorkspacePath={activeCwd}
          sessionId={sessionId}
          sessionTitle={sessionTitle}
          wsConnected={ui.wsConnected}
          desktopSidebarCollapsed={desktopCollapsed}
          rightPanelTab={rightPanelTab}
          sideRunning={Boolean(ui.sideSession?.isRunning)}
          soundEnabled={ui.soundEnabled}
          turboEnabled={turboEnabled}
          pendingPermissionCount={ui.globalPermissions.length + ui.globalElicitations.length}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onExpandDesktopSidebar={toggleDesktopCollapsed}
          onToggleRightPanel={toggleRightPanelTab}
          onOpenThemePicker={() => setThemePickerOpen(true)}
          onToggleSound={() => ui.setSoundEnabled((v) => !v)}
          onOpenInfoModal={ui.setInfoModalTab}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onSyncSession={() => void ui.syncActiveSession()}
          onCompactSession={() => void ui.compactSession()}
          onForkSession={() => void ui.forkSession()}
          onLogout={(scope, signal) => ui.logout(scope, signal)}
        />

        {ui.toastError && (
          <div className="flex shrink-0 items-center justify-between gap-2 bg-rose-600 px-4 py-2 text-xs text-white">
            <span className="truncate">{ui.toastError}</span>
            <button
              type="button"
              onClick={ui.dismissError}
              className="rounded p-0.5 hover:bg-rose-500"
              aria-label="关闭错误提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ChatArea
            session={ui.activeSession}
            compacting={ui.compacting}
            sending={pendingSend?.sessionId === sessionId}
            sessionLoading={ui.sessionLoading}
            loadingOlderMessages={ui.loadingOlderMessages}
            clockOffsetMs={ui.clockOffsetMs}
            selectedWorkspaceName={selectedWorkspaceName}
            recentSessions={ui.sessions}
            onFocusComposer={handleFocusComposer}
            onOpenSession={(id, cwd) => void ui.openSession(id, cwd)}
            onLoadOlderMessages={ui.loadOlderMessages}
            onOpenFile={openFilePreview}
            onPreviewImage={setPreviewImage}
          />

          <PermissionBar
            currentSessionId={sessionId}
            allPermissions={ui.globalPermissions}
            onRespond={ui.respondPermission}
            onJumpToSession={(sid) => void ui.openSession(sid)}
          />

          <ElicitationBar
            currentSessionId={sessionId}
            allElicitations={ui.globalElicitations}
            onRespond={ui.respondElicitation}
            onJumpToSession={(sid) => void ui.openSession(sid)}
          />
        </div>

        <SubagentContext.Provider value={ui.subagentFeed}>
          <Composer
            sessionId={sessionId}
            cwd={activeCwd}
            isRunning={isRunning}
            sending={pendingSend !== null}
            onPendingSendChange={setPendingSend}
            contextUsage={ui.activeSession?.usage}
            activitySession={ui.activeSession}
            clockOffsetMs={ui.clockOffsetMs}
            disabled={false}
            configOptions={configOptions}
            modes={modes}
            toolPermission={ui.status?.toolPermission}
            availableCommands={availableCommands}
            onSend={ui.sendPrompt}
            onCancel={ui.cancelTurn}
            onSetConfig={ui.setConfigOption}
            onSetMode={ui.setMode}
            onSetTurbo={ui.setTurbo}
            onOpenResume={handleOpenResume}
            onOpenSideChat={handleOpenSideChat}
            onPreviewImage={setPreviewImage}
            onOpenFile={openFilePreview}
            onError={ui.showError}
            inputRef={composerInputRef}
          />
        </SubagentContext.Provider>
      </main>

      <SubagentDock feed={ui.subagentFeed} session={ui.activeSession} onOpen={closeRightPanel} otherPanel={rightPanelTab} />
      <RightPanel
        openTab={rightPanelTab}
        onSelectTab={(tab) => {
          if (tab === 'git' && activeCwd) void ui.refreshGitStatus(activeCwd);
          setRightPanelTab(tab);
        }}
        onClose={closeRightPanel}
        cwd={activeCwd}
        workspaceName={selectedWorkspaceName}
        gitStatus={ui.gitStatus}
        onRefreshGitStatus={() => {
          if (activeCwd) void ui.refreshGitStatus(activeCwd);
        }}
        onOpenFile={openFilePreview}
        onPreviewImage={setPreviewImage}
        sideSession={ui.sideSession}
        sideSessionLoading={ui.sideSessionLoading}
        defaultConfigOptions={ui.status?.defaultConfigOptions || ui.draftConfigOptions}
        onSendSidePrompt={ui.sendSidePrompt}
        onCancelSideTurn={ui.cancelSideTurn}
        onResetSideChat={ui.resetSideChat}
        onSetSideConfig={ui.setSideConfigOption}
        onRespondPermission={ui.respondPermission}
        onRespondElicitation={ui.respondElicitation}
        sideInputRef={sideInputRef}
      />

      {fileDrawerMounted && (
        <FileViewerDrawer
          request={filePreviewReq}
          onClose={closeFilePreview}
          onPreviewImage={setPreviewImage}
        />
      )}

      {ui.infoModalTab && (
        <InfoModal
          tab={ui.infoModalTab}
          bootId={ui.status?.bootId}
          usage={displayUsageState.usage}
          usageLocalReset={displayUsageState.hasLocalReset}
          usageNowMs={effectiveQuotaNowMs}
          usageLoading={ui.usageLoading}
          onSelectTab={ui.setInfoModalTab}
          onEnsureUsage={() => void ui.refreshUsage(false)}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onRefreshStatus={ui.refreshStatus}
          onOpenThemePicker={() => {
            ui.setInfoModalTab(null);
            setThemePickerOpen(true);
          }}
        />
      )}
      <ImageLightbox image={previewImage} onClose={closeImagePreview} />
      <ThemePicker
        open={themePickerOpen}
        theme={okwTheme}
        originalDark={dark}
        onSelectTheme={setOkwTheme}
        onToggleOriginalDark={setDark}
        onClose={() => setThemePickerOpen(false)}
      />
    </div>
  );
}
