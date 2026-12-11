import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from '@shared/protocol';

interface SessionActionDialogProps {
  action: 'emoji' | 'rename' | 'delete';
  session: SessionSummary;
  emoji?: string;
  deleteSize?: string;
  error?: string;
  working: boolean;
  onClose: () => void;
  onSubmit: (value: string) => void;
}

const LABELS = {
  emoji: '设置 Emoji',
  rename: '重命名（WebUI 显示名）',
  delete: '永久删除会话',
};

function DeleteDetails({ session, deleteSize, error }: Pick<SessionActionDialogProps, 'session' | 'deleteSize' | 'error'>) {
  return (
    <div className="space-y-2 text-sm">
      <p className="break-words font-medium">{session.title}</p>
      <p className="break-all font-mono text-xs opacity-70">ID: {session.sessionId}</p>
      <p className="text-xs opacity-75">大小：{deleteSize ?? (error ? '无法核对' : '正在核对…')}</p>
      <p>将从 Antigravity CLI 永久删除这条会话，无法撤销。请先结束正在运行的任务，并关闭终端里打开的这条会话。</p>
      <p className="text-xs opacity-75">确认后会短暂停止并恢复空闲的 AGY 连接，不会退出 WebUI 登录。</p>
    </div>
  );
}

function useSessionDialog() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return dialogRef;
}

function actionInputInvalid(action: SessionActionDialogProps['action'], value: string, deleteSize?: string) {
  if (action === 'delete') return !deleteSize;
  return action === 'rename' && !value.trim();
}

function SessionDialogInput({ rename, value, working, onChange }: {
  rename: boolean;
  value: string;
  working: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block text-xs">
      {rename ? '只更改 WebUI 中的名称，不改动 CLI 原标题。' : '输入或粘贴一个 Emoji，清空可移除。'}
      <input
        autoFocus
        className="mt-2 w-full rounded-md border border-slate-500/40 bg-transparent px-2.5 py-2 text-sm"
        aria-label={rename ? '新会话名称' : 'Emoji'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={rename ? 200 : 32}
        disabled={working}
      />
    </label>
  );
}

export function SessionActionDialog({ action, session, emoji, deleteSize, error, working, onClose, onSubmit }: SessionActionDialogProps) {
  const dialogRef = useSessionDialog();
  const [value, setValue] = useState(action === 'rename' ? session.title : (emoji ?? ''));
  const deleting = action === 'delete';
  const invalid = actionInputInvalid(action, value, deleteSize);
  return createPortal(
    <dialog
      ref={dialogRef}
      className="okw-dialog fixed inset-0 m-auto w-[min(24rem,calc(100vw-2rem))] rounded-xl border p-4 shadow-2xl backdrop:bg-black/50"
      aria-labelledby="agy-session-dialog-title"
      onCancel={(event) => { event.preventDefault(); if (!working) onClose(); }}
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!working && !invalid) onSubmit(value.trim()); }}>
        <h2 id="agy-session-dialog-title" className="text-sm font-semibold">{LABELS[action]}</h2>
        {deleting ? <DeleteDetails session={session} deleteSize={deleteSize} error={error} /> : (
          <SessionDialogInput rename={action === 'rename'} value={value} working={working} onChange={setValue} />
        )}
        {error && <p role="alert" className="break-words text-xs text-rose-700 dark:text-rose-300">{error}</p>}
        <div className="flex justify-end gap-2 text-sm">
          <button type="button" autoFocus={deleting} className="rounded-md border border-slate-500/35 px-3 py-1.5" disabled={working} onClick={onClose}>取消</button>
          <button
            type="submit"
            className={`rounded-md px-3 py-1.5 text-white disabled:opacity-45 ${deleting ? 'bg-rose-700' : 'bg-indigo-600'}`}
            disabled={working || invalid}
          >
            {working ? '处理中…' : deleting ? '确认删除' : '保存'}
          </button>
        </div>
      </form>
    </dialog>,
    document.body
  );
}
