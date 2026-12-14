import React from 'react';
import { AlertTriangle, Check, ShieldAlert, X } from 'lucide-react';
import type { PendingPermission } from '@shared/protocol';

interface PermissionBarProps {
  currentSessionId: string | null;
  allPermissions: PendingPermission[];
  onRespond: (
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ) => void;
  onJumpToSession: (sessionId: string) => void;
}

function approvalOwner(permission: PendingPermission) {
  return permission.rootSessionId ?? permission.sessionId;
}

export function PermissionBar({
  currentSessionId,
  allPermissions,
  onRespond,
  onJumpToSession,
}: PermissionBarProps) {
  if (allPermissions.length === 0) return null;

  const currentPerms = allPermissions.filter((p) => approvalOwner(p) === currentSessionId);
  const otherPerms = allPermissions.filter((p) => approvalOwner(p) !== currentSessionId);

  return (
    <div className="agy-slide-up flex min-h-0 max-h-[82%] shrink flex-col gap-2 overflow-y-auto border-t border-amber-500/30 bg-amber-500/10 px-3 py-2 sm:px-6 sm:py-2.5">
      {otherPerms.length > 0 && (
        <div className="mx-auto flex w-full max-w-4xl shrink-0 items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
            <span>另有 {otherPerms.length} 个后台会话正在等待你的权限审批</span>
          </div>
          <button
            type="button"
            onClick={() => onJumpToSession(approvalOwner(otherPerms[0]))}
            className="shrink-0 rounded-lg bg-amber-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400"
          >
            跳转审批
          </button>
        </div>
      )}

      {currentPerms.map((perm) => (
        <div
          key={perm.requestId}
          role="group"
          aria-labelledby={`permission-${perm.requestId}`}
          className="mx-auto flex min-h-0 max-h-full w-full max-w-4xl shrink-0 flex-col overflow-hidden rounded-xl border border-amber-500/45 bg-white shadow-lg dark:bg-slate-900"
        >
          {/* Header (always visible) */}
          <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800/80">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
            <span id={`permission-${perm.requestId}`} className="min-w-0 text-xs font-semibold text-amber-700 dark:text-amber-400">
              {perm.rootSessionId && <span title={perm.sessionId}>后台 Agent {perm.sessionId.slice(0, 8)} · </span>}
              <span className={perm.rootSessionId ? 'max-[359px]:hidden' : ''}>请求操作</span>审批
            </span>
            {perm.toolCall.kind && (
              <span className="max-w-[35%] truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {perm.toolCall.kind}
              </span>
            )}
          </div>

          {/* Scrollable command/input body (capped so action buttons never get pushed off-screen) */}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3.5 py-2.5">
            {perm.toolCall.title && (
              <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-slate-200/80 bg-slate-50 px-2.5 py-2 font-mono text-xs font-medium text-slate-900 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-100">
                {perm.toolCall.title}
              </div>
            )}

            {perm.toolCall.rawInput !== undefined && (
              <pre className="max-h-28 overflow-auto rounded-lg bg-slate-950 p-2 font-mono text-[11px] text-slate-200">
                {typeof perm.toolCall.rawInput === 'string'
                  ? perm.toolCall.rawInput
                  : JSON.stringify(perm.toolCall.rawInput, null, 2)}
              </pre>
            )}
          </div>

          {/* Pinned action bar (always reachable on small mobile screens) */}
          <div className="flex shrink-0 flex-wrap gap-2 border-t border-slate-100 bg-white px-3.5 py-2.5 dark:border-slate-800/80 dark:bg-slate-900">
            {perm.options.map((opt) => {
              const isReject = (opt.kind || '').includes('reject');
              const isAlways = (opt.kind || '').includes('always');
              const cls = isReject
                ? 'border border-rose-500/40 bg-rose-500/10 text-rose-600 hover:bg-rose-500/20 dark:text-rose-300'
                : isAlways
                  ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                  : 'bg-indigo-600 text-white hover:bg-indigo-500';
              return (
                <button
                  key={opt.optionId}
                  type="button"
                  onClick={() => onRespond(perm.sessionId, perm.requestId, 'selected', opt.optionId)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition active:scale-95 ${cls}`}
                >
                  {isReject ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
                  {opt.name}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => onRespond(perm.sessionId, perm.requestId, 'cancelled')}
              className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-600 transition hover:bg-slate-100 active:scale-95 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              取消
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
