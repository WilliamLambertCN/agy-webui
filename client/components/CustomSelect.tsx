import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  prefix?: string;
  hidePrefixOnMobile?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  icon?: React.ReactNode;
  placement?: 'top' | 'bottom';
  align?: 'left' | 'right';
  menuWidthClass?: string;
  wrapperClassName?: string;
  triggerClassName?: string;
}

export function CustomSelect({
  value,
  options,
  onChange,
  prefix,
  hidePrefixOnMobile = false,
  placeholder = '请选择',
  ariaLabel,
  icon,
  placement = 'bottom',
  align = 'left',
  menuWidthClass = 'min-w-52 max-w-72',
  wrapperClassName = '',
  triggerClassName = '',
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        const selectedIndex = options.findIndex((o) => o.value === value && !o.disabled);
        setActiveIdx(selectedIndex >= 0 ? selectedIndex : options.findIndex((o) => !o.disabled));
      }
      return next;
    });
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        return;
      }
      if (options.length === 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        setActiveIdx((curr) => {
          for (let step = 1; step <= options.length; step++) {
            const next = (curr + dir * step + options.length) % options.length;
            if (!options[next]?.disabled) return next;
          }
          return curr;
        });
      } else if (e.key === 'Enter' && activeIdx >= 0) {
        const chosen = options[activeIdx];
        if (chosen && !chosen.disabled) {
          e.preventDefault();
          onChange(chosen.value);
          setOpen(false);
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, options, activeIdx, onChange]);

  const current = options.find((o) => o.value === value);

  return (
    <div ref={rootRef} className={`relative ${wrapperClassName}`}>
      <button
        type="button"
        onClick={toggleOpen}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition active:scale-[0.98] ${
          open
            ? 'border-indigo-500 bg-white text-slate-900 ring-2 ring-indigo-500/20 dark:bg-slate-950 dark:text-slate-100'
            : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-indigo-400/60 hover:bg-white dark:border-slate-800 dark:bg-slate-950/80 dark:text-slate-200 dark:hover:border-indigo-500/50 dark:hover:bg-slate-900'
        } ${triggerClassName}`}
      >
        {icon && <span className="shrink-0 text-indigo-500 dark:text-indigo-400">{icon}</span>}
        {prefix && (
          <span className={`shrink-0 text-slate-400 ${hidePrefixOnMobile ? 'hidden sm:inline' : ''}`}>
            {prefix}
          </span>
        )}
        <span className="min-w-0 truncate">{current?.label || placeholder}</span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 text-slate-400 transition-transform duration-150 ${
            open ? 'rotate-180 text-indigo-500' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute z-40 max-h-64 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-1 shadow-xl shadow-slate-900/15 backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:shadow-slate-950/60 ${menuWidthClass} ${
            placement === 'top' ? 'agy-pop-up bottom-full mb-1.5' : 'agy-pop-down top-full mt-1.5'
          } ${align === 'right' ? 'right-0' : 'left-0'}`}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === activeIdx;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={opt.disabled}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition active:scale-[0.99] ${
                  opt.disabled
                    ? 'cursor-not-allowed opacity-45'
                    : isSelected
                      ? 'bg-indigo-600/15 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                      : isHighlighted
                        ? 'bg-slate-100 text-slate-900 dark:bg-slate-800/90 dark:text-slate-100'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800/90'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium">{opt.label}</div>
                  {opt.description && (
                    <div className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-slate-400">
                      {opt.description}
                    </div>
                  )}
                </div>
                {isSelected && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-300" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
