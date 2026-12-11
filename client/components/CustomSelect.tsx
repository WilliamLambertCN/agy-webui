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
    const next = !open;
    if (next) {
      const selectedIndex = options.findIndex((o) => o.value === value && !o.disabled);
      setActiveIdx(selectedIndex >= 0 ? selectedIndex : options.findIndex((o) => !o.disabled));
    }
    setOpen(next);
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
  const label = current?.label || placeholder;

  return (
    <div ref={rootRef} className={`relative ${wrapperClassName}`}>
      <button
        type="button"
        onClick={toggleOpen}
        aria-label={ariaLabel}
        aria-description={label}
        title={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`okw-pill inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition active:scale-[0.98] ${
          open ? 'border-[var(--okw-accent-line,#6366f1)]' : ''
        } ${triggerClassName}`}
      >
        {icon && <span data-select-icon aria-hidden="true" className="shrink-0 text-[var(--okw-accent,#6366f1)]">{icon}</span>}
        {prefix && (
          <span className={`shrink-0 opacity-55 ${hidePrefixOnMobile ? 'hidden sm:inline' : ''}`}>
            {prefix}
          </span>
        )}
        <span data-select-value className="min-w-0 truncate">{label}</span>
        <ChevronDown
          data-select-chevron
          aria-hidden="true"
          className={`h-3 w-3 shrink-0 opacity-55 transition-transform duration-150 ${
            open ? 'rotate-180 text-[var(--okw-accent,#6366f1)] opacity-100' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`okw-menu absolute z-40 max-h-64 overflow-y-auto rounded-xl border p-1 shadow-xl ${menuWidthClass} ${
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
                      ? 'bg-[var(--okw-selected,rgba(99,102,241,0.16))]'
                      : isHighlighted
                        ? 'bg-[var(--color-hover,rgba(148,163,184,0.12))]'
                        : 'hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div data-option-label className="truncate text-xs font-medium">{opt.label}</div>
                  {opt.description && (
                    <div className="mt-0.5 line-clamp-2 text-[10px] leading-snug opacity-55">
                      {opt.description}
                    </div>
                  )}
                </div>
                {isSelected && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
