import React, { useEffect, useRef, useState } from 'react';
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
import { applyDocumentTheme, readStoredDarkTheme } from './lib/theme';

export default function App() {
  const ui = useAgyWebUI();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [gitDrawerOpen, setGitDrawerOpen] = useState(false);
  const [gitDrawerMounted, setGitDrawerMounted] = useState(false);
  const [filePreviewReq, setFilePreviewReq] = useState<FilePreviewRequest | null>(null);
  const [fileDrawerMounted, setFileDrawerMounted] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null);
  const activeCwdRef = useRef<string>('');
  const currentActiveCwd = ui.activeSession?.cwd || ui.selectedWorkspace || '';
  useEffect(() => {
    activeCwdRef.current = currentActiveCwd;
  }, [currentActiveCwd]);

  const openFilePreview = React.useCallback((req: FilePreviewRequest) => {
    setFileDrawerMounted(true);
    setFilePreviewReq({ ...req, cwd: req.cwd || activeCwdRef.current || undefined });
  }, []);
  const closeGitDrawer = React.useCallback(() => {
    setGitDrawerOpen(false);
  }, []);
  const closeFilePreview = React.useCallback(() => {
    setFilePreviewReq(null);
  }, []);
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

  if (!ui.authChecked) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-slate-50 text-slate-400 dark:bg-slate-950">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-500" />
      </div>
    );
  }

  if (!ui.authenticated) {
    return <LoginScreen onLogin={ui.login} dark={dark} onToggleDark={() => setDark((v) => !v)} />;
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
        usage={ui.usage}
        usageLoading={ui.usageLoading}
        onRefreshUsage={() => void ui.refreshUsage(true)}
        onOpenInfoModal={ui.setInfoModalTab}
        searchInputRef={searchInputRef}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBar
          status={ui.status}
          usage={ui.usage}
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
          onLogout={() => void ui.logout()}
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
          usage={ui.usage}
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
