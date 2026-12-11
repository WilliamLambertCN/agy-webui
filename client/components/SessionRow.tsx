import { useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { CircleCheck, Ellipsis, Pin, PinOff, Undo2 } from 'lucide-react';
import type { SessionSummary } from '@shared/protocol';
import type { SessionRowPreferences } from '../hooks/useSessionRowPreferences';
import { formatRelativeTime } from '../lib/format';

export interface SessionMenuAnchor {
  trigger: HTMLElement;
  point?: { x: number; y: number };
}

interface SessionRowProps {
  session: SessionSummary;
  preferences: SessionRowPreferences;
  active: boolean;
  showWorkspace: boolean;
  menuId: string;
  menuOpen: boolean;
  onOpen: () => void;
  onMenu: (anchor: SessionMenuAnchor) => void;
  onUpdate: (patch: SessionRowPreferences) => void;
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function isMenuShortcut(event: KeyboardEvent): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

export function sessionPinLabel(pinned?: boolean): string {
  return pinned ? '取消置顶' : '置顶';
}

export function sessionDoneLabel(done?: boolean): string {
  return done ? '恢复进行中' : '标记为完成';
}

function SessionRowTitle({ session, preferences }: Pick<SessionRowProps, 'session' | 'preferences'>) {
  const pending = Boolean(session.pendingPermissionCount || session.pendingElicitationCount);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {session.isRunning && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" title="运行中" />}
      {pending && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="待确认" />}
      {preferences.unread && <span className="agy-session-unread" title="未读" />}
      {preferences.emoji && <span className="shrink-0 text-[13px]">{preferences.emoji}</span>}
      <span className="truncate text-[13px] font-medium leading-snug" title={session.title}>{session.title}</span>
    </div>
  );
}

export function SessionRow({ session, preferences, active, showWorkspace, menuId, menuOpen, onOpen, onMenu, onUpdate }: SessionRowProps) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const PinIcon = preferences.pinned ? PinOff : Pin;
  const DoneIcon = preferences.done ? Undo2 : CircleCheck;
  const pinLabel = sessionPinLabel(preferences.pinned);
  const doneLabel = sessionDoneLabel(preferences.done);
  return (
    <div
      className={`okw-session-row agy-session-row rounded-lg ${active ? 'okw-session-active' : ''}`}
      data-menu-open={menuOpen || undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ trigger: linkRef.current!, point: { x: event.clientX, y: event.clientY } });
      }}
      onKeyDown={(event) => {
        if (!isMenuShortcut(event)) return;
        event.preventDefault();
        onMenu({ trigger: event.target as HTMLElement });
      }}
    >
      <a
        ref={linkRef}
        className="agy-session-link flex w-full min-w-0 items-center gap-2 rounded-[inherit] text-left"
        href={`#s=${encodeURIComponent(session.sessionId)}`}
        aria-current={active ? 'page' : undefined}
        onClick={(event) => {
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          onOpen();
        }}
      >
        <div className="min-w-0 flex-1">
          <SessionRowTitle session={session} preferences={preferences} />
          {showWorkspace && <div className="mt-0.5 truncate text-[10px] opacity-55">{session.workspaceName}</div>}
        </div>
        <span className="agy-session-time flex shrink-0 items-center gap-1 font-mono text-[11px] opacity-50">
          {preferences.pinned && <span title="已置顶"><Pin className="h-3 w-3" aria-label="已置顶" /></span>}
          <span>{formatRelativeTime(session.updatedAt)}</span>
        </span>
      </a>
      <div className="agy-session-actions">
        <button className="agy-session-quick" type="button" title={pinLabel} aria-label={pinLabel} onClick={() => onUpdate({ pinned: !preferences.pinned })}>
          <PinIcon aria-hidden="true" />
        </button>
        <button className="agy-session-quick" type="button" title={doneLabel} aria-label={doneLabel} onClick={() => onUpdate({ done: !preferences.done })}>
          <DoneIcon aria-hidden="true" />
        </button>
        <button
          type="button"
          title="会话选项"
          aria-label={`会话选项：${session.title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          onClick={(event) => onMenu({ trigger: event.currentTarget })}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            if (!menuOpen) onMenu({ trigger: event.currentTarget });
          }}
        >
          <Ellipsis aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
