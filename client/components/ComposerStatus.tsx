import React, { useEffect, useId, useRef, useState } from 'react';
import type { ContextUsage } from '@shared/protocol';
import { formatTokens } from '../lib/format';

function contextReading(usage?: ContextUsage | null) {
  if (!usage?.size) return { label: '—', progress: null, details: '上下文用量暂不可用' };
  const percentage = Math.max(0, usage.percentage);
  const label = `${usage.estimated ? '≈' : ''}${Math.round(percentage)}%`;
  const amount = `${formatTokens(usage.used)} / ${formatTokens(usage.size)} tokens（${usage.percentage}%）`;
  const details = usage.estimated ? `约 ${amount}\n压缩后估算，下一次请求更新` : `使用 ${amount}`;
  return { label, progress: Math.min(100, percentage), details };
}

export function ComposerContextUsage({ usage }: { usage?: ContextUsage | null }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const { label, progress, details } = contextReading(usage);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="agy-context-meter"
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setOpen(true); }}
      onPointerLeave={(event) => { if (event.pointerType === 'mouse') setOpen(false); }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    >
      {progress === null ? (
        <span className="agy-context-empty" aria-hidden="true" />
      ) : (
        <progress
          className="agy-context-progress"
          value={progress}
          max={100}
          aria-label="上下文使用率"
          aria-valuetext={details}
          style={{ '--context-progress': `${progress}%` } as React.CSSProperties}
        />
      )}
      <button
        type="button"
        className="agy-context-trigger"
        aria-label={`查看上下文用量 ${label}`}
        aria-expanded={open}
        aria-controls={tooltipId}
        aria-describedby={open ? tooltipId : undefined}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
      >
        <span aria-hidden="true" className={label.length > 4 ? 'tracking-tighter' : undefined}>{label}</span>
      </button>
      <div id={tooltipId} role="tooltip" hidden={!open} className="okw-menu agy-context-tooltip w-max rounded-lg border px-2.5 py-2 text-xs shadow-lg">
        <span className="whitespace-pre-line">{details}</span>
      </div>
    </div>
  );
}
