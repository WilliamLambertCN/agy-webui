import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ShieldCheck } from 'lucide-react';
import type { AcpModesState, ToolPermissionOption } from '@shared/protocol';

interface ExecutionModeMenuProps {
  modes: AcpModesState | null;
  toolPermission?: ToolPermissionOption;
  onSetMode: (modeId: string) => void;
  onSetTurbo: (enabled: boolean) => Promise<void>;
}

const nativeFocusGroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
const itemTabIndex = nativeFocusGroup ? undefined : -1;
const itemClass = 'flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--okw-accent,#6366f1)] aria-checked:bg-[var(--okw-selected,rgba(99,102,241,0.16))]';

type MenuEdge = 'first' | 'last';

function menuItems(menu: HTMLDivElement | null): HTMLButtonElement[] {
  return Array.from(menu?.querySelectorAll<HTMLButtonElement>('button:not([aria-disabled="true"])') ?? []);
}

function focusMenuEdge(menu: HTMLDivElement | null, edge: MenuEdge) {
  menuItems(menu).at(edge === 'first' ? 0 : -1)?.focus();
}

function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>, menu: HTMLDivElement | null) {
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    focusMenuEdge(menu, event.key === 'Home' ? 'first' : 'last');
    return;
  }
  if (nativeFocusGroup || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
  const items = menuItems(menu);
  const index = items.indexOf(event.target as HTMLButtonElement);
  const direction = event.key === 'ArrowUp' ? -1 : 1;
  event.preventDefault();
  items[(index + direction + items.length) % items.length]?.focus();
}

function useExecutionMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const enterAt = useRef<MenuEdge | null>(null);

  const enter = (edge: MenuEdge) => {
    if (open) focusMenuEdge(menu.current, edge);
    else {
      enterAt.current = edge;
      setOpen(true);
    }
  };

  const close = () => {
    trigger.current?.focus();
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (open && event.key === 'Tab') {
      close();
      return;
    }
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.target === trigger.current && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      enter(event.key === 'ArrowDown' ? 'first' : 'last');
      return;
    }
    if (open) moveMenuFocus(event, menu.current);
  };

  useLayoutEffect(() => {
    if (open && enterAt.current) focusMenuEdge(menu.current, enterAt.current);
    enterAt.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [open]);

  return { open, root, trigger, menu, enter, close, onKeyDown, setOpen };
}

interface TurboMenuItemProps {
  enabled: boolean;
  unavailable: boolean;
  saving: boolean;
  onToggle: () => void;
  onClose: () => void;
}

function TurboMenuItem({ enabled, unavailable, saving, onToggle, onClose }: TurboMenuItemProps) {
  const description = useId();
  const disabled = saving || unavailable;
  const toggle = () => { if (!disabled) onToggle(); };
  const stateLabel = saving ? '保存中…' : unavailable ? '不可用' : enabled ? '已开启' : '已关闭';
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      tabIndex={itemTabIndex}
      aria-checked={enabled}
      aria-disabled={disabled}
      aria-label="Turbo"
      aria-describedby={`${description} ${description}-state`}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || disabled) return;
        event.preventDefault();
        toggle();
        onClose();
      }}
      className={`${itemClass} items-center aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
    >
      <span className="min-w-0 flex-1">
        <span data-option-label className="block text-xs font-medium">Turbo</span>
        <span id={description} className="mt-0.5 block text-[10px] leading-snug opacity-65">全局工具审批：未命中拒绝或询问规则时自动放行</span>
      </span>
      <span id={`${description}-state`} className="shrink-0 rounded-md border border-current/25 px-1.5 py-0.5 text-[10px]">{stateLabel}</span>
    </button>
  );
}

function ModeChoices({ modes, onSetMode, onClose }: Pick<ExecutionModeMenuProps, 'modes' | 'onSetMode'> & { onClose: () => void }) {
  if (!modes?.availableModes.length) return null;
  return (
    <>
      <div role="group" aria-label="会话执行模式">
        {modes.availableModes.map((mode) => (
          <button
            key={mode.id}
            type="button"
            role="menuitemradio"
            tabIndex={itemTabIndex}
            aria-checked={modes.currentModeId === mode.id}
            onClick={() => { onSetMode(mode.id); onClose(); }}
            className={`${itemClass} agy-mode-choice`}
          >
            <span className="min-w-0 flex-1">
              <span data-option-label className="block truncate text-xs font-medium">{mode.name}</span>
              {mode.description && <span className="mt-0.5 line-clamp-2 text-[10px] leading-snug opacity-55">{mode.description}</span>}
            </span>
          </button>
        ))}
      </div>
      <hr aria-hidden="true" className="mx-2 my-1 border-current/15" />
    </>
  );
}

export function ExecutionModeMenu({ modes, toolPermission, onSetMode, onSetTurbo }: ExecutionModeMenuProps) {
  const { open, root, trigger, menu, enter, close, onKeyDown, setOpen } = useExecutionMenu();
  const id = useId();
  const label = modes?.availableModes.find((mode) => mode.id === modes.currentModeId)?.name ?? '执行模式';
  const [saving, setSaving] = useState(false);
  const turboEnabled = toolPermission === 'always-proceed';
  const description = turboEnabled ? `${label} · Turbo 已开启` : label;
  const toggle = async () => {
    setSaving(true);
    try {
      await onSetTurbo(!turboEnabled);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div ref={root} className="agy-mode-select relative shrink-0" onKeyDown={onKeyDown}>
      <button
        id={`${id}-trigger`}
        ref={trigger}
        type="button"
        onClick={(event) => event.detail === 0 && !open ? enter('first') : setOpen(!open)}
        aria-label="执行模式"
        aria-description={description}
        aria-haspopup="menu"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        title={description}
        className="okw-pill inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition active:scale-[0.98] aria-expanded:border-[var(--okw-accent-line,#6366f1)]"
      >
        <span data-select-icon aria-hidden="true" className={turboEnabled ? 'shrink-0 text-amber-500' : 'shrink-0 text-[var(--okw-accent,#6366f1)]'}>
          <ShieldCheck className="h-3.5 w-3.5" />
        </span>
        <span className="hidden shrink-0 opacity-55 sm:inline">模式:</span>
        <span data-select-value className="min-w-0 truncate">{label}</span>
        <ChevronDown data-select-chevron aria-hidden="true" className={`h-3 w-3 shrink-0 opacity-55 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div
          id={id}
          ref={menu}
          role={nativeFocusGroup ? undefined : 'menu'}
          {...{ focusgroup: 'menu nomemory wrap' }}
          aria-labelledby={`${id}-trigger`}
          className="okw-menu agy-execution-menu agy-pop-up absolute right-0 bottom-full z-40 mb-1.5 min-w-56 max-w-72 overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-xl"
        >
          <ModeChoices modes={modes} onSetMode={onSetMode} onClose={close} />
          <TurboMenuItem enabled={turboEnabled} unavailable={toolPermission === undefined} saving={saving} onToggle={() => void toggle()} onClose={close} />
        </div>
      )}
    </div>
  );
}
