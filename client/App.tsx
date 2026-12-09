import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { ChatArea } from './components/ChatArea';
import { Composer } from './components/Composer';
import { ElicitationBar } from './components/ElicitationBar';
import { FileViewerDrawer } from './components/FileViewerDrawer';
import { GitDrawer } from './components/GitDrawer';
import { ImageLightbox, type ImagePreviewTarget } from './components/ImageLightbox';
import { InfoModal } from './components/InfoModal';
import { LoginScreen } from './components/LoginScreen';
import { PermissionBar } from './components/PermissionBar';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { useAgyWebUI } from './hooks/useAgyWebUI';
import { computeNextQuotaTimerDelayMs, resolveDisplayUsage } from './lib/format';
import { applyDocumentTheme, readStoredDarkTheme } from './lib/theme';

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

export default function App() {
  const ui = useAgyWebUI();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [gitDrawerOpen, setGitDrawerOpen] = useState(false);
  const [gitDrawerMounted, setGitDrawerMounted] = useState(false);
  const [filePreviewReq, setFilePreviewReq] = useState<FilePreviewRequest | null>(null);
  const [fileDrawerMounted, setFileDrawerMounted] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null);
  const activeCwdRef = useRef<string>('');
  const fileReturnTargetRef = useRef<HTMLElement | null>(null);
  const flashedFileSourceRef = useRef<HTMLElement | null>(null);
  const fileReturnDelayTimerRef = useRef<number | null>(null);
  const fileReturnFlashTimerRef = useRef<number | null>(null);
  const currentActiveCwd = ui.activeSession?.cwd || ui.selectedWorkspace || '';
  useEffect(() => {
    activeCwdRef.current = currentActiveCwd;
  }, [currentActiveCwd]);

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
  const closeGitDrawer = React.useCallback(() => {
    setGitDrawerOpen(false);
  }, []);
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
  const [dark, setDark] = useState<boolean>(readStoredDarkTheme);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    applyDocumentTheme(dark, true);
  }, [dark]);

  const activeSessionTitle = ui.authenticated ? ui.activeSession?.title?.trim() || '' : '';
  useEffect(() => {
    document.title = activeSessionTitle ? `${activeSessionTitle} - AGY WebUI` : 'AGY WebUI';
  }, [activeSessionTitle]);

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
      <div className="flex h-full w-full items-center justify-center bg-slate-50 text-slate-400 dark:bg-slate-950">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-500" />
      </div>
    );
  }

  if (!ui.authenticated) {
    return (
      <LoginScreen
        onLogin={ui.login}
        dark={dark}
        onToggleDark={() => setDark((v) => !v)}
        notice={ui.toastError}
        onDismissNotice={ui.dismissError}
      />
    );
  }

  const workspaces = ui.status?.workspaces || [];
  const activeCwd = ui.activeSession?.cwd || ui.selectedWorkspace;
  const activeWsInfo = workspaces.find((w) => w.path === activeCwd) || workspaces.find((w) => w.path === ui.selectedWorkspace);
  const selectedWorkspaceName = activeWsInfo?.name || activeCwd;

  const handleOpenResume = () => {
    setSidebarOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 100);
  };

  const handleFocusComposer = () => {
    composerInputRef.current?.focus();
  };

  const effectiveConfigOptions =
    ui.activeSession && ui.activeSession.configOptions.length > 0
      ? ui.activeSession.configOptions
      : ui.draftConfigOptions;
  const effectiveModes = ui.activeSession?.modes || ui.draftModes;
  const effectiveCommands =
    ui.activeSession && ui.activeSession.availableCommands.length > 0
      ? ui.activeSession.availableCommands
      : ui.draftCommands;

  return (
    <div className="flex h-full w-full overflow-hidden bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <Sidebar
        open={sidebarOpen}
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
        activeSessionId={ui.activeSession?.sessionId || null}
        onRefreshSessions={() => void ui.refreshSessions(ui.selectedWorkspace, ui.showAllWorkspacesSessions, true)}
        onCreateSession={() => {
          ui.startDraftSession();
          window.setTimeout(() => composerInputRef.current?.focus(), 180);
        }}
        onOpenSession={(id, cwd) => void ui.openSession(id, cwd)}
        usage={displayUsageState.usage}
        usageLoading={ui.usageLoading}
        onRefreshUsage={() => void ui.refreshUsage(true)}
        onOpenInfoModal={ui.setInfoModalTab}
        searchInputRef={searchInputRef}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBar
          status={ui.status}
          usage={displayUsageState.usage}
          usageLoading={ui.usageLoading}
          sessionLoading={ui.sessionLoading}
          contextUsage={ui.activeSession?.usage || null}
          gitStatus={ui.gitStatus}
          selectedWorkspaceName={selectedWorkspaceName}
          selectedWorkspacePath={activeCwd}
          sessionId={ui.activeSession?.sessionId || null}
          sessionTitle={ui.activeSession?.title || ''}
          wsConnected={ui.wsConnected}
          dark={dark}
          soundEnabled={ui.soundEnabled}
          pendingPermissionCount={ui.globalPermissions.length + ui.globalElicitations.length}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onToggleDark={() => setDark((v) => !v)}
          onToggleSound={() => ui.setSoundEnabled((v) => !v)}
          onOpenGitDrawer={() => {
            if (activeCwd) void ui.refreshGitStatus(activeCwd);
            setGitDrawerMounted(true);
            setGitDrawerOpen(true);
          }}
          onOpenInfoModal={ui.setInfoModalTab}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onSyncSession={() => void ui.syncActiveSession()}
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
            currentSessionId={ui.activeSession?.sessionId || null}
            allPermissions={ui.globalPermissions}
            onRespond={ui.respondPermission}
            onJumpToSession={(sid) => void ui.openSession(sid)}
          />

          <ElicitationBar
            currentSessionId={ui.activeSession?.sessionId || null}
            allElicitations={ui.globalElicitations}
            onRespond={ui.respondElicitation}
            onJumpToSession={(sid) => void ui.openSession(sid)}
          />
        </div>

        <Composer
          sessionId={ui.activeSession?.sessionId || null}
          cwd={activeCwd}
          isRunning={Boolean(ui.activeSession?.isRunning)}
          disabled={false}
          configOptions={effectiveConfigOptions}
          modes={effectiveModes}
          availableCommands={effectiveCommands}
          onSend={ui.sendPrompt}
          onCancel={ui.cancelTurn}
          onSetConfig={ui.setConfigOption}
          onSetMode={ui.setMode}
          onOpenResume={handleOpenResume}
          onPreviewImage={setPreviewImage}
          onOpenFile={openFilePreview}
          onError={ui.showError}
          inputRef={composerInputRef}
        />
      </main>

      {gitDrawerMounted && (
        <GitDrawer
          open={gitDrawerOpen}
          cwd={activeCwd}
          gitStatus={ui.gitStatus}
          onRefreshStatus={() => {
            if (activeCwd) void ui.refreshGitStatus(activeCwd);
          }}
          onClose={closeGitDrawer}
        />
      )}

      {fileDrawerMounted && (
        <FileViewerDrawer
          request={filePreviewReq}
          onClose={closeFilePreview}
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
        />
      )}
      <ImageLightbox image={previewImage} onClose={closeImagePreview} />
    </div>
  );
}
