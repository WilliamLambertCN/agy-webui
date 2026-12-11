import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'agy_webui.session_row_preferences';

export interface SessionRowPreferences {
  pinned?: boolean;
  done?: boolean;
  unread?: boolean;
  emoji?: string;
}

function readPreferences(): Map<string, SessionRowPreferences> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (!Array.isArray(raw)) return new Map();
    return new Map(raw.flatMap((entry) => {
      if (!Array.isArray(entry)) return [];
      const [id, prefs] = entry;
      if (typeof id !== 'string' || !prefs || typeof prefs !== 'object') return [];
      return [[id, {
        pinned: prefs.pinned === true,
        done: prefs.done === true,
        unread: prefs.unread === true,
        emoji: typeof prefs.emoji === 'string' ? prefs.emoji.slice(0, 32) : undefined,
      }]];
    }));
  } catch {
    return new Map();
  }
}

export function useSessionRowPreferences(activeSessionId: string | null) {
  const [preferences, setPreferences] = useState(readPreferences);
  const update = useCallback((id: string, patch?: SessionRowPreferences) => {
    setPreferences((previous) => {
      const value = patch && { ...previous.get(id), ...patch };
      const next = new Map(previous);
      if (value && Object.values(value).some(Boolean)) next.set(id, value);
      else if (!next.delete(id)) return previous;
      return next;
    });
  }, []);

  useEffect(() => {
    if (activeSessionId) update(activeSessionId, { unread: false });
  }, [activeSessionId, update]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...preferences]));
    } catch {}
  }, [preferences]);

  return { preferences, update };
}
