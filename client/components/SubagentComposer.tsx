import React, { useId, useRef, useState } from 'react';
import { ArrowUp, ListEnd, Square } from 'lucide-react';
import type { SubagentControl } from '@shared/protocol';
import { api, ApiError } from '../lib/api';
import type { SubagentContent } from '../lib/subagent-feed';

interface Props {
  rootId: string;
  id: string;
  content: SubagentContent;
}

const muted = 'text-[var(--color-text-muted,#64748b)]';
const instructions = {
  queue: '将在当前步骤结束后处理',
  continue: '在此 Agent 的原会话中继续',
  queued: '已排队，等待当前步骤结束',
  running: '已提交，等待本轮结束',
  cancelling: '正在请求停止整个子任务…',
};

function getControl(content: SubagentContent): SubagentControl {
  if (content.phase !== 'ready') return { mode: 'disabled', reason: '等待子会话连接' };
  if (!content.live) return { mode: 'disabled', reason: '独立进程快照仅供查看，无法安全续聊' };
  return content.snapshot.subagentControl ?? { mode: 'disabled', reason: '当前服务未确认续聊权限' };
}

function submitOnEnter(event: React.KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.form?.requestSubmit();
}

function ActionButton({ mode, disabled, cancel }: { mode: SubagentControl['mode']; disabled: boolean; cancel: () => void }) {
  if (mode === 'queued' || mode === 'running' || mode === 'cancelling') return (
    <button type="button" disabled={disabled || mode === 'cancelling'} onClick={cancel}
      className="flex min-h-11 shrink-0 items-center gap-1 rounded-xl border border-rose-500/40 px-3 text-rose-600 disabled:opacity-50 sm:min-h-9 dark:text-rose-300">
      <Square aria-hidden="true" className="h-3.5 w-3.5" />停止子任务
    </button>
  );
  const Icon = mode === 'queue' ? ListEnd : ArrowUp;
  return (
    <button type="submit" disabled={disabled} className="okw-send-btn flex min-h-11 shrink-0 items-center gap-1 rounded-xl px-3 font-medium disabled:cursor-not-allowed sm:min-h-9">
      <Icon aria-hidden="true" className="h-4 w-4" />{mode === 'queue' ? '排队追加' : '发送'}
    </button>
  );
}

function messageFor(error: unknown) {
  if (!(error instanceof ApiError)) return '请求结果未知，请先核对会话记录。';
  if (error.status === 401) return '请重新登录后查看会话状态。';
  return error.message;
}

export function SubagentComposer({ rootId, id, content }: Props) {
  const control = getControl(content);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const field = useId();
  const writable = control.mode === 'queue' || control.mode === 'continue';
  const send = async (action: 'prompt' | 'cancel') => {
    if (submitting.current || control.mode === 'disabled') return;
    if (action === 'prompt' && (!writable || !draft.trim())) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await api.subagentAction(rootId, id, action, control.key, action === 'prompt' ? draft : undefined);
      if (!result?.accepted) throw new Error();
      if (action === 'prompt') setDraft('');
    } catch (err) {
      setError(messageFor(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const note = control.mode === 'disabled' ? control.reason : instructions[control.mode];
  const queued = 'queuedText' in control && control.queuedText;
  return (
    <form aria-labelledby={`${field}-label`} className="mt-auto shrink-0 space-y-2 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-xs"
      onSubmit={event => { event.preventDefault(); void send('prompt'); }}>
      {queued && <p className="okw-user-bubble max-h-[15dvh] overflow-y-auto rounded-xl border px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{queued}</p>}
      {error && <p role="alert" className="text-rose-600 dark:text-rose-300">{error}</p>}
      <div className="okw-composer-card space-y-2 rounded-2xl border p-2.5 focus-within:border-[var(--okw-accent,#6366f1)]">
        <label id={`${field}-label`} htmlFor={field} className="sr-only">给 Agent {id.slice(0, 8)} 发消息</label>
        <textarea id={field} rows={2} maxLength={16000} value={draft} disabled={!writable || busy}
          className="block w-full resize-none bg-transparent px-1 text-base outline-none placeholder:text-[var(--color-text-muted,#64748b)] sm:text-sm"
          placeholder={`给 Agent ${id.slice(0, 8)} 发消息`} aria-describedby={`${field}-note`} onKeyDown={submitOnEnter}
          onChange={event => { setError(''); setDraft(event.target.value); }} />
        <div className="flex items-center justify-between gap-2">
          <p id={`${field}-note`} role="status" className={`min-w-0 pl-1 leading-relaxed ${muted}`}>{note}</p>
          <ActionButton mode={control.mode} disabled={busy || control.mode === 'disabled' || (writable && !draft.trim())} cancel={() => void send('cancel')} />
        </div>
      </div>
    </form>
  );
}
