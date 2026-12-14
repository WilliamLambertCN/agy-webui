import { ChevronRight } from 'lucide-react';
import type { ContextCompaction } from '@shared/protocol';
import { formatTokens } from '../lib/format';

function compactionDetails(entry: ContextCompaction): string {
  if (entry.tokensAfter === undefined) return ' Antigravity 尚未提供压缩后用量；下次实际模型请求返回可用数据后会自动更新。';
  if (entry.estimated) return ' 当前用量根据本地检查点和模型上下文估算，下一次请求返回输入用量后会自动更新。';
  return ' 用量来自压缩后第一次实际模型请求的输入，包含缓存和新消息，并非压缩完成瞬间的精确长度。';
}

function CompactionUsage({ tokensBefore: before, tokensAfter: after, estimated }: ContextCompaction) {
  const saved = before !== undefined && after !== undefined ? before - after : 0;
  const prefix = before === undefined ? '压缩后 ' : `${formatTokens(before).toLowerCase()} → `;
  const suffix = estimated ? '压缩后估算，下一次请求更新' : '（下一次请求）';
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[var(--color-text-muted,#64748b)] dark:text-[var(--color-text-muted,#a1aabd)]">
      <span className="tabular-nums">
        {after === undefined ? '压缩后用量待更新' : `${prefix}${estimated ? '约 ' : ''}${formatTokens(after).toLowerCase()} tokens`}
      </span>
      {after !== undefined && <span>{suffix}</span>}
      {saved > 0 && (
        <span data-compaction-saved className="rounded-md bg-green-500/10 px-1.5 text-green-700 tabular-nums dark:text-green-400">
          约 −{formatTokens(saved).toLowerCase()}
        </span>
      )}
    </span>
  );
}

export function CompactionCard({ entry }: { entry: ContextCompaction }) {
  return (
    <details className="okw-compaction-card group rounded-xl border border-[var(--color-line-strong,#dbe2ea)] bg-slate-500/[.05] text-sm dark:border-[var(--color-line-strong,rgba(226,238,255,0.18))] dark:bg-white/[.055]">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-2 py-1.5 text-[var(--color-text,#1e293b)] hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent,#6366f1)] dark:text-[var(--color-text,#e2e8f0)] [&::-webkit-details-marker]:hidden">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-pink-500/15 text-pink-700 dark:text-pink-300">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M13 3v8h8M3 13h8v8" />
          </svg>
        </span>
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug">
          <span className="font-medium">{entry.trigger === 'auto' ? '已自动压缩上下文' : '上下文已压缩'}</span>
          <CompactionUsage {...entry} />
        </span>
        <ChevronRight aria-hidden="true" className="ml-auto size-4 shrink-0 opacity-55 group-open:rotate-90 motion-safe:transition-transform" />
      </summary>
      <div className="space-y-2 border-t border-[var(--color-line,rgba(148,163,184,0.2))] px-3 py-2.5">
        <p className="text-xs text-[var(--color-text-muted,#64748b)] dark:text-[var(--color-text-muted,#a1aabd)]">
          Antigravity 已保存当前会话的原生检查点，后续在同一会话继续。
          {compactionDetails(entry)}
        </p>
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {entry.summary ?? 'Antigravity 截断了日志，无法预览完整摘要。'}
        </div>
      </div>
    </details>
  );
}
