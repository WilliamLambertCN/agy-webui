import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { CircleCheck, Copy, Download, GitFork, Mail, Pencil, Pin, PinOff, RefreshCw, Smile, Trash2, Undo2 } from 'lucide-react';
import type { SessionSummary } from '@shared/protocol';
import type { SessionRowPreferences } from '../hooks/useSessionRowPreferences';
import { sessionDoneLabel, sessionPinLabel, type SessionMenuAnchor } from './SessionRow';

export type SessionAction = 'emoji' | 'unread' | 'fork' | 'reload' | 'pin' | 'done' | 'rename' | 'copy' | 'export' | 'delete';

interface SessionRowMenuProps {
  id: string;
  anchor: SessionMenuAnchor;
  session: SessionSummary;
  preferences: SessionRowPreferences;
  onAction: (action: SessionAction) => void;
  onClose: (restoreFocus: boolean) => void;
}

const EDGE = 8;

function placeMenu(menu: HTMLElement, { trigger, point }: SessionMenuAnchor) {
  const { right, top, bottom } = trigger.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const wantedLeft = point?.x ?? right - width;
  const wantedTop = point?.y ?? bottom + 4;
  const fitsBelow = wantedTop + height <= window.innerHeight - EDGE;
  const flippedTop = (point?.y ?? top - 4) - height;
  menu.style.left = `${Math.max(EDGE, Math.min(wantedLeft, window.innerWidth - width - EDGE))}px`;
  menu.style.top = `${Math.max(EDGE, fitsBelow ? wantedTop : flippedTop)}px`;
}

function useMenuFocus(anchor: SessionMenuAnchor, onClose: SessionRowMenuProps['onClose']) {
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = menuRef.current!;
    placeMenu(menu, anchor);
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const dismissOutside = (event: Event) => {
      const target = event.target as Node;
      if (!menu.contains(target) && !anchor.trigger.contains(target)) onClose(false);
    };
    const dismissOnScroll = (event: Event) => {
      if (!menu.contains(event.target as Node)) onClose(false);
    };
    const dismissOnResize = () => onClose(true);
    const dismissOnContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (menu.contains(event.target as Node)) event.preventDefault();
      else onClose(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('contextmenu', dismissOnContextMenu);
    document.addEventListener('scroll', dismissOnScroll, true);
    window.addEventListener('resize', dismissOnResize);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('contextmenu', dismissOnContextMenu);
      document.removeEventListener('scroll', dismissOnScroll, true);
      window.removeEventListener('resize', dismissOnResize);
    };
  }, [anchor, onClose]);
  return menuRef;
}

function nextMenuIndex(key: string, index: number, count: number): number | undefined {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return (index + count - 1) % count;
  return undefined;
}

function useMenuKeys(onClose: SessionRowMenuProps['onClose']) {
  return (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      onClose(true);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const index = nextMenuIndex(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
    if (index === undefined) return;
    event.preventDefault();
    items[index]?.focus();
  };
}

export function SessionRowMenu({ id, anchor, session, preferences, onAction, onClose }: SessionRowMenuProps) {
  const menuRef = useMenuFocus(anchor, onClose);
  const onKeyDown = useMenuKeys(onClose);
  const busy = Boolean(session.isRunning || session.pendingPermissionCount || session.pendingElicitationCount);
  const groups = [
    [
      { action: 'emoji', label: '设置 Emoji…', icon: Smile },
      { action: 'unread', label: preferences.unread ? '标记为已读' : '标记为未读', icon: Mail },
      { action: 'fork', label: '分叉会话', icon: GitFork, disabled: busy },
      { action: 'reload', label: '重新加载', icon: RefreshCw, disabled: busy },
      { action: 'pin', label: sessionPinLabel(preferences.pinned), icon: preferences.pinned ? PinOff : Pin },
      { action: 'done', label: sessionDoneLabel(preferences.done), icon: preferences.done ? Undo2 : CircleCheck },
      { action: 'rename', label: '重命名', icon: Pencil },
    ],
    [
      { action: 'copy', label: '复制 Session ID', icon: Copy },
      { action: 'export', label: '导出会话', icon: Download },
    ],
    [{ action: 'delete', label: '删除', icon: Trash2, disabled: busy }],
  ] as const;
  return createPortal(
    <div ref={menuRef} id={id} className="okw-menu agy-session-menu" role="menu" aria-label={`会话选项：${session.title}`} onKeyDown={onKeyDown}>
      {groups.map((group, index) => (
        <div role="group" key={group[0].action}>
          {index > 0 && <hr aria-hidden="true" />}
          {group.map(({ action, label, icon: Icon, ...options }) => (
            <button
              key={action}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={'disabled' in options && options.disabled}
              data-danger={action === 'delete' || undefined}
              onClick={() => onAction(action)}
            >
              <Icon aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body
  );
}
