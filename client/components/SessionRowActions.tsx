import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from '@shared/protocol';
import type { SessionRowPreferences } from '../hooks/useSessionRowPreferences';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { SessionActionDialog } from './SessionActionDialog';
import type { SessionMenuAnchor } from './SessionRow';
import { SessionRowMenu, type SessionAction } from './SessionRowMenu';

export interface SessionMenuTarget {
  id: string;
  anchor: SessionMenuAnchor;
}

export interface SessionOperations {
  fork: (sessionId: string) => Promise<void>;
  reload: (session: SessionSummary) => Promise<void>;
  rename: (sessionId: string, title: string) => Promise<void>;
  delete: (sessionId: string) => Promise<void>;
}

interface SessionRowActionsProps {
  menuId: string;
  target: SessionMenuTarget | null;
  session?: SessionSummary;
  preferences: SessionRowPreferences;
  operations: SessionOperations;
  onDismiss: () => void;
  onUpdate: (id: string, patch?: SessionRowPreferences) => void;
}

type DialogAction = 'emoji' | 'rename' | 'delete';
interface DialogState {
  action: DialogAction;
  session: SessionSummary;
  anchor: SessionMenuAnchor;
  emoji?: string;
  size?: string;
  error?: string;
  working?: boolean;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function exportConversation(session: SessionSummary) {
  const { sessionId, title, messages, totalMessages, hasMoreMessages } = await api.loadSession(session.sessionId, session.cwd, false, undefined, 0);
  if (hasMoreMessages || messages.length !== (totalMessages ?? messages.length)) {
    throw new Error('没有取到完整的会话消息，未生成导出文件');
  }
  const blob = new Blob([JSON.stringify({ sessionId, title, messages }, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `agy-session-${sessionId.replace(/[^\w-]/g, '_')}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function useSessionActionDialog({ operations, onUpdate }: Pick<SessionRowActionsProps, 'operations' | 'onUpdate'>) {
  const [dialog, setDialog] = useState<DialogState | null>(null);

  const openDialog = (state: DialogState) => {
    setDialog(state);
    if (state.action !== 'delete') return;
    const update = (details: Pick<DialogState, 'size' | 'error'>) => {
      setDialog((previous) => previous === state ? { ...state, ...details } : previous);
    };
    void api.previewSessionDeletion(state.session.sessionId).then(
      ({ size }) => update({ size }),
      (error: unknown) => update({ error: errorMessage(error) }),
    );
  };

  const closeDialog = () => {
    setDialog(null);
    const trigger = dialog?.anchor.trigger;
    window.requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  };

  const submit = async (state: DialogState, value: string) => {
    const id = state.session.sessionId;
    if (state.action === 'emoji') {
      onUpdate(id, { emoji: value });
      closeDialog();
      return;
    }
    setDialog({ ...state, working: true, error: undefined });
    try {
      if (state.action === 'rename') await operations.rename(id, value);
      else {
        await operations.delete(id);
        onUpdate(id);
      }
      closeDialog();
    } catch (error) {
      setDialog({ ...state, error: errorMessage(error) });
    }
  };

  return { dialog, openDialog, closeDialog, submit };
}

function useNotice() {
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.error ? 6000 : 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return { notice, setNotice };
}

function commandHandlers(
  session: SessionSummary,
  preferences: SessionRowPreferences,
  operations: SessionOperations,
  update: (patch: SessionRowPreferences) => void,
) {
  return {
    unread: () => update({ unread: !preferences.unread }),
    pin: () => update({ pinned: !preferences.pinned }),
    done: () => update({ done: !preferences.done }),
    fork: () => operations.fork(session.sessionId),
    reload: async () => { await operations.reload(session); return '会话已重新加载'; },
    copy: async () => {
      if (await copyText(session.sessionId)) return '已复制 Session ID';
      window.prompt('请手动复制 Session ID', session.sessionId);
    },
    export: async () => { await exportConversation(session); return '会话记录已导出'; },
  };
}

function isDialogAction(action: SessionAction): action is DialogAction {
  return action === 'emoji' || action === 'rename' || action === 'delete';
}

export function SessionRowActions({ menuId, target, session, preferences, operations, onDismiss, onUpdate }: SessionRowActionsProps) {
  const { dialog, openDialog, closeDialog, submit } = useSessionActionDialog({ operations, onUpdate });
  const { notice, setNotice } = useNotice();

  const closeMenu = useCallback((restoreFocus: boolean) => {
    onDismiss();
    if (restoreFocus) target?.anchor.trigger.focus({ preventScroll: true });
  }, [target, onDismiss]);

  const run = async (action: SessionAction, session: SessionSummary, anchor: SessionMenuAnchor) => {
    closeMenu(true);
    if (isDialogAction(action)) {
      openDialog({ action, session, anchor, emoji: preferences.emoji });
      return;
    }
    try {
      const handlers = commandHandlers(session, preferences, operations, (patch) => onUpdate(session.sessionId, patch));
      const text = await handlers[action]();
      if (text) setNotice({ text, error: false });
    } catch (error) {
      setNotice({ text: errorMessage(error), error: true });
    }
  };

  return (
    <>
      {target && session && (
        <SessionRowMenu id={menuId} anchor={target.anchor} session={session} preferences={preferences}
          onClose={closeMenu} onAction={(action) => void run(action, session, target.anchor)} />
      )}
      {dialog && (
        <SessionActionDialog action={dialog.action} session={dialog.session} emoji={dialog.emoji} deleteSize={dialog.size}
          error={dialog.error} working={Boolean(dialog.working)} onClose={closeDialog} onSubmit={(value) => void submit(dialog, value)} />
      )}
      {notice && createPortal(
        <div role={notice.error ? 'alert' : 'status'} className="okw-menu fixed bottom-5 left-1/2 z-[65] max-w-[calc(100vw-2rem)] -translate-x-1/2 break-words rounded-lg border px-3 py-2 text-sm shadow-lg">
          {notice.text}
        </div>, document.body,
      )}
    </>
  );
}
