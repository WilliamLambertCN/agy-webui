import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Check, Moon, Palette, Sun, X } from 'lucide-react';
import { OKW_THEMES, type OkwThemeId } from '../lib/theme';

interface ThemePickerProps {
  open: boolean;
  theme: OkwThemeId;
  originalDark: boolean;
  onSelectTheme: (theme: OkwThemeId) => void;
  onToggleOriginalDark: (dark: boolean) => void;
  onClose: () => void;
}

export function ThemePicker({
  open,
  theme,
  originalDark,
  onSelectTheme,
  onToggleOriginalDark,
  onClose,
}: ThemePickerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/65 p-3 backdrop-blur-xs sm:items-center"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="氛围主题"
        className="okw-dialog agy-modal-in w-full max-w-md rounded-2xl border p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Palette className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            <span>氛围主题 · Atmospheric Theme</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 opacity-70 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.14))] hover:opacity-100"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mb-3 text-xs opacity-70">
          选择后立即应用；Original 可恢复原生浅色/深色外观。
        </p>

        <div className="grid grid-cols-2 gap-2">
          {OKW_THEMES.map((item) => {
            const selected = item.id === theme;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectTheme(item.id)}
                className={`flex min-h-11 items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${
                  selected
                    ? 'border-[var(--okw-accent-line,#6366f1)] bg-[var(--okw-selected,rgba(99,102,241,0.16))]'
                    : 'border-[var(--color-line,rgba(148,163,184,0.25))] bg-[var(--okw-surface,transparent)] hover:border-[var(--okw-accent-line,rgba(99,102,241,0.45))] hover:bg-[var(--color-hover,rgba(148,163,184,0.1))]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-6 w-6 shrink-0 rounded-md border border-white/25 shadow-xs"
                  style={{ background: item.swatchGradient }}
                />
                <span className="min-w-0 flex-1 truncate text-xs font-medium">
                  {item.label}
                </span>
                {selected && (
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" />
                )}
              </button>
            );
          })}
        </div>

        {theme === 'original' && (
          <div className="mt-3 flex items-center justify-between rounded-xl border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-700/70">
            <span className="opacity-80">Original 外观明暗模式</span>
            <div className="flex items-center gap-1 rounded-lg bg-slate-200/70 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => onToggleOriginalDark(false)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  !originalDark ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                }`}
              >
                <Sun className="h-3 w-3" />
                浅色
              </button>
              <button
                type="button"
                onClick={() => onToggleOriginalDark(true)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  originalDark ? 'bg-slate-700 text-white shadow-xs' : 'text-slate-400'
                }`}
              >
                <Moon className="h-3 w-3" />
                深色
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
