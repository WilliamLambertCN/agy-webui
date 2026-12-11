import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SessionStateVersionTracker,
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type ChatBlock,
  type ChatMessage,
  type GitStatusSummary,
  type PendingElicitation,
  type PendingPermission,
  type ServerWsMessage,
  type SessionDeltaPatch,
  type SessionSnapshot,
  type SessionSummary,
  type SystemStatus,
  type UsageSummary,
} from '@shared/protocol';
import { ApiError, ReconnectingWsClient, api } from '../lib/api';
import { playNotificationChime, showBrowserNotification } from '../lib/format';

function getAdaptiveMessageLimit(): 'auto' | 'auto-desktop' {
  return typeof window !== 'undefined' && window.innerWidth >= 768 ? 'auto-desktop' : 'auto';
}

function readSessionIdFromHash(): string | null {
  const m = window.location.hash.match(/^#s=([a-zA-Z0-9_-]{8,})$/);
  return m ? m[1] : null;
}

function writeSessionIdToHash(sessionId: string | null): void {
  const target = sessionId ? `#s=${sessionId}` : `${window.location.pathname}${window.location.search}`;
  try {
    window.history.replaceState(null, '', target);
  } catch {
    // ignore
  }
}

export type InfoModalTab =
  | 'usage'
  | 'config'
  | 'permissions'
  | 'skills'
  | 'agents'
  | 'plugin'
  | 'hooks'
  | 'changelog'
  | 'updates'
  | 'help'
  | null;

function applyDeltaToSnapshot(prev: SessionSnapshot, patch: SessionDeltaPatch): SessionSnapshot {
  switch (patch.kind) {
    case 'message_append':
      if (prev.messages.some((m) => m.id === patch.message.id)) {
        return prev;
      }
      return {
        ...prev,
        messages: [...prev.messages, patch.message],
        totalMessages:
          typeof prev.totalMessages === 'number'
            ? prev.totalMessages + 1
            : prev.messages.length + 1,
      };

    case 'block_text_delta': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex((b) => b.id === patch.blockId);
        if (idx >= 0) {
          const existing = m.blocks[idx];
          if (existing.kind === 'text') {
            const nextBlocks = [...m.blocks];
            // If a provisionally-finalized text block resumes streaming, clear its interim timing until it settles again
            nextBlocks[idx] = { id: existing.id, kind: 'text', text: existing.text + patch.delta };
            return { ...m, blocks: nextBlocks };
          }
          if (existing.kind === 'thought') {
            const nextBlocks = [...m.blocks];
            nextBlocks[idx] = { ...existing, text: existing.text + patch.delta };
            return { ...m, blocks: nextBlocks };
          }
        }
        const nextBlock: ChatBlock =
          patch.blockKind === 'thought'
            ? {
                id: patch.blockId,
                kind: 'thought',
                text: patch.delta,
                ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
              }
            : {
                id: patch.blockId,
                kind: 'text',
                text: patch.delta,
              };
        return { ...m, blocks: [...m.blocks, nextBlock] };
      });
      return { ...prev, messages };
    }

    case 'tool_upsert': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex(
          (b) => b.kind === 'tool' && b.tool.toolCallId === patch.tool.toolCallId
        );
        const nextBlocks = [...m.blocks];
        if (idx >= 0) {
          nextBlocks[idx] = { id: nextBlocks[idx].id, kind: 'tool', tool: patch.tool };
        } else {
          nextBlocks.push({ id: `blk_${patch.tool.toolCallId}`, kind: 'tool', tool: patch.tool });
        }
        return { ...m, blocks: nextBlocks };
      });
      return { ...prev, messages };
    }

    case 'plan_update': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex((b) => b.kind === 'plan');
        const nextBlocks = [...m.blocks];
        if (idx >= 0) {
          nextBlocks[idx] = { id: nextBlocks[idx].id, kind: 'plan', entries: patch.entries };
        } else {
          nextBlocks.push({ id: `blk_plan_${m.id}`, kind: 'plan', entries: patch.entries });
        }
        return { ...m, blocks: nextBlocks };
      });
      return { ...prev, messages };
    }

    case 'usage_update':
      return { ...prev, usage: patch.usage };

    case 'compaction_state':
      return { ...prev, isCompacting: patch.isCompacting };

    case 'compaction_usage':
      return {
        ...prev,
        messages: prev.messages.map((m) => m.id === patch.messageId && m.compaction
          ? { ...m, compaction: { ...m.compaction, tokensAfter: patch.tokensAfter } }
          : m),
      };

    case 'running_state':
      return {
        ...prev,
        isRunning: patch.isRunning,
        lastError: patch.lastError !== undefined ? patch.lastError : prev.lastError,
        turnStartedAt:
          patch.turnStartedAt !== undefined
            ? patch.turnStartedAt
            : patch.isRunning
              ? (prev.turnStartedAt ?? null)
              : null,
      };

    case 'message_meta_update': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        let nextBlocks = m.blocks;
        if (patch.blockMeta) {
          const bm = patch.blockMeta;
          nextBlocks = m.blocks.map((b) => {
            if (b.id !== bm.blockId) return b;
            if (b.kind === 'text') {
              return {
                ...b,
                ...(bm.timestamp !== undefined ? { timestamp: bm.timestamp } : {}),
                ...(bm.elapsedMs !== undefined ? { elapsedMs: bm.elapsedMs } : {}),
                ...(bm.waitMs !== undefined ? { waitMs: bm.waitMs } : {}),
                ...(bm.isTurnFinal !== undefined ? { isTurnFinal: bm.isTurnFinal } : {}),
                ...(bm.timingSource !== undefined ? { timingSource: bm.timingSource } : {}),
              };
            }
            if (b.kind === 'thought') {
              return {
                ...b,
                ...(bm.startedAt !== undefined ? { startedAt: bm.startedAt } : {}),
                ...(bm.completedAt !== undefined ? { completedAt: bm.completedAt } : {}),
                ...(bm.durationMs !== undefined ? { durationMs: bm.durationMs } : {}),
              };
            }
            return b;
          });
        }
        return {
          ...m,
          ...(patch.messageMeta?.timestamp !== undefined ? { timestamp: patch.messageMeta.timestamp } : {}),
          ...(patch.messageMeta?.completedAt !== undefined ? { completedAt: patch.messageMeta.completedAt } : {}),
          ...(patch.messageMeta?.durationMs !== undefined ? { durationMs: patch.messageMeta.durationMs } : {}),
          ...(patch.messageMeta?.waitMs !== undefined ? { waitMs: patch.messageMeta.waitMs } : {}),
          ...(patch.messageMeta?.timingSource !== undefined ? { timingSource: patch.messageMeta.timingSource } : {}),
          ...(patch.messageMeta?.turnStatus !== undefined ? { turnStatus: patch.messageMeta.turnStatus } : {}),
          ...(patch.messageMeta?.metrics !== undefined ? { metrics: patch.messageMeta.metrics } : {}),
          blocks: nextBlocks,
        };
      });
      return { ...prev, messages };
    }

    case 'metadata_update':
      return {
        ...prev,
        title: patch.title ?? prev.title,
        configOptions: patch.configOptions ?? prev.configOptions,
        modes: patch.modes ?? prev.modes,
        availableCommands: patch.availableCommands ?? prev.availableCommands,
      };
  }
}

const LAST_USAGE_STORAGE_KEY = 'agy_webui_last_usage';
const SESSION_CONFIG_PREFS_STORAGE_KEY = 'agy_webui_session_config_prefs';
const MAX_STORED_SESSION_PREFS = 100;

interface StoredConfigPrefs {
  model?: string;
  thoughtLevel?: string;
}

interface StoredSessionPrefEntry extends StoredConfigPrefs {
  updatedAt: number;
}

function readAllSessionConfigPrefs(): Record<string, StoredSessionPrefEntry> {
  try {
    const raw = localStorage.getItem(SESSION_CONFIG_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredSessionPrefEntry> = {};
    for (const [sid, val] of Object.entries(parsed)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const obj = val as Record<string, unknown>;
      const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
      const thoughtLevel =
        typeof obj.thoughtLevel === 'string' && obj.thoughtLevel.trim() ? obj.thoughtLevel.trim() : undefined;
      if (!model && !thoughtLevel) continue;
      out[sid] = {
        model,
        thoughtLevel,
        updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function readSessionConfigPrefs(sessionId: string): StoredConfigPrefs {
  if (!sessionId) return {};
  const entry = readAllSessionConfigPrefs()[sessionId];
  return entry ? { model: entry.model, thoughtLevel: entry.thoughtLevel } : {};
}

function writeSessionConfigPrefs(sessionId: string, patch: Partial<StoredConfigPrefs>): void {
  if (!sessionId) return;
  try {
    const all = readAllSessionConfigPrefs();
    const prev = all[sessionId];
    const merged: StoredSessionPrefEntry = {
      model: patch.model !== undefined ? patch.model : prev?.model,
      thoughtLevel: patch.thoughtLevel !== undefined ? patch.thoughtLevel : prev?.thoughtLevel,
      updatedAt: Date.now(),
    };
    if (!merged.model && !merged.thoughtLevel) return;
    all[sessionId] = merged;

    const entries = Object.entries(all);
    if (entries.length > MAX_STORED_SESSION_PREFS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const pruned = Object.fromEntries(entries.slice(0, MAX_STORED_SESSION_PREFS));
      localStorage.setItem(SESSION_CONFIG_PREFS_STORAGE_KEY, JSON.stringify(pruned));
    } else {
      localStorage.setItem(SESSION_CONFIG_PREFS_STORAGE_KEY, JSON.stringify(all));
    }
  } catch {
    // ignore storage errors
  }
}

function readStoredUsage(): UsageSummary | null {
  try {
    const raw = localStorage.getItem(LAST_USAGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UsageSummary;
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.groups) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredUsage(usage: UsageSummary | null): void {
  try {
    if (!usage) {
      localStorage.removeItem(LAST_USAGE_STORAGE_KEY);
    } else if (!usage.error && usage.groups.length > 0) {
      localStorage.setItem(LAST_USAGE_STORAGE_KEY, JSON.stringify(usage));
    }
  } catch {
    // ignore storage errors
  }
}

function pickNewerUsage(a: UsageSummary | null, b: UsageSummary | null): UsageSummary | null {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.fetchedAt || '');
  const tb = Date.parse(b.fetchedAt || '');
  if (Number.isFinite(tb) && (!Number.isFinite(ta) || tb >= ta)) return b;
  return a;
}

function mergeSessionSnapshot(prev: SessionSnapshot | null, incoming: SessionSnapshot): SessionSnapshot {
  if (
    !prev ||
    prev.sessionId !== incoming.sessionId ||
    !incoming.hasMoreMessages ||
    prev.messages.length <= incoming.messages.length ||
    incoming.messages.length === 0
  ) {
    return incoming;
  }
  const firstIncomingId = incoming.messages[0].id;
  const overlapIdx = prev.messages.findIndex((m) => m.id === firstIncomingId);
  if (overlapIdx <= 0) {
    return incoming;
  }
  const incomingIds = new Set(incoming.messages.map((m) => m.id));
  const preservedOlder = prev.messages.slice(0, overlapIdx).filter((m) => !incomingIds.has(m.id));
  const mergedMessages = [...preservedOlder, ...incoming.messages];
  const totalMessages = Math.max(incoming.totalMessages ?? mergedMessages.length, mergedMessages.length);
  return {
    ...incoming,
    messages: mergedMessages,
    totalMessages,
    hasMoreMessages: mergedMessages.length < totalMessages,
  };
}

export function useAgyWebUI() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(() => readStoredUsage());
  const [usageUpdatedAtMs, setUsageUpdatedAtMs] = useState<number>(() => Date.now());
  const [usageLoading, setUsageLoading] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('');
  const [showAllWorkspacesSessions, setShowAllWorkspacesSessions] = useState(true);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [activeSession, setActiveSession] = useState<SessionSnapshot | null>(null);
  const [sideSession, setSideSession] = useState<SessionSnapshot | null>(null);
  const [sideSessionLoading, setSideSessionLoading] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [draftConfigOptions, setDraftConfigOptions] = useState<AcpConfigOption[]>([]);
  const [draftModes, setDraftModes] = useState<AcpModesState | null>(null);
  const [globalPermissions, setGlobalPermissions] = useState<PendingPermission[]>([]);
  const [globalElicitations, setGlobalElicitations] = useState<PendingElicitation[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [toastError, setToastError] = useState<string | null>(null);
  const [infoModalTab, setInfoModalTab] = useState<InfoModalTab>(null);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('agy_webui_sound') !== '0';
    } catch {
      return true;
    }
  });

  const wsRef = useRef<ReconnectingWsClient | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sideSessionIdRef = useRef<string | null>(null);
  const sideSessionRef = useRef<SessionSnapshot | null>(null);
  const sideChatRequestIdRef = useRef(0);
  const pendingSideChatRef = useRef<Promise<SessionSnapshot | null> | null>(null);
  const sideDraftPrefsRef = useRef<StoredConfigPrefs>({});
  const activeSessionMetaRef = useRef<{ title: string; cwd: string }>({ title: '', cwd: '' });
  const activeSessionConfigRef = useRef<AcpConfigOption[]>([]);
  const selectedWorkspaceRef = useRef<string>('');
  const showAllWorkspacesRef = useRef<boolean>(true);
  const openRequestIdRef = useRef(0);
  const draftWorkspaceEpochRef = useRef(0);
  const sessionsReqIdRef = useRef(0);
  const gitStatusReqIdRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const olderMessagesReqIdRef = useRef(0);
  const clockOffsetMsRef = useRef(0);
  const hasClockCalibrationRef = useRef(false);
  const soundEnabledRef = useRef(soundEnabled);
  const prevRunningRef = useRef(false);
  const versionTrackerRef = useRef<SessionStateVersionTracker>(new SessionStateVersionTracker());
  const wsBootEpochRef = useRef(0);
  const pendingPromptAttemptRef = useRef<{
    clientMessageId: string;
    sessionId: string;
    cwd?: string;
    attachmentIds: string[];
  } | null>(null);
  const statusDefaultsRef = useRef<{ configOptions: AcpConfigOption[]; modes: AcpModesState | null }>({
    configOptions: [],
    modes: null,
  });
  const draftOverridesRef = useRef<StoredConfigPrefs>({});

  const invalidateOlderMessagesLoad = useCallback(() => {
    olderMessagesReqIdRef.current += 1;
    loadingOlderRef.current = false;
    setLoadingOlderMessages(false);
  }, []);

  const updateClockOffset = useCallback((serverNow?: string) => {
    if (!serverNow) return;
    const serverMs = Date.parse(serverNow);
    if (!Number.isFinite(serverMs)) return;
    const nextOffset = Date.now() - serverMs;
    if (!hasClockCalibrationRef.current || Math.abs(nextOffset - clockOffsetMsRef.current) >= 500) {
      hasClockCalibrationRef.current = true;
      clockOffsetMsRef.current = nextOffset;
      setClockOffsetMs(nextOffset);
    }
  }, []);

  const resetSideChat = useCallback(() => {
    sideChatRequestIdRef.current += 1;
    const oldId = sideSessionIdRef.current;
    if (oldId) wsRef.current?.send({ type: 'unsubscribe', sessionId: oldId });
    sideSessionIdRef.current = null;
    sideSessionRef.current = null;
    pendingSideChatRef.current = null;
    setSideSession(null);
    setSideSessionLoading(false);
  }, []);

  const setActiveSessionSync = useCallback(
    (snap: SessionSnapshot | null) => {
      const nextId = snap?.sessionId || null;
      if (nextId !== activeSessionIdRef.current) resetSideChat();
      invalidateOlderMessagesLoad();
      if (snap?.serverNow) {
        updateClockOffset(snap.serverNow);
      }
      activeSessionIdRef.current = nextId;
      activeSessionMetaRef.current = snap ? { title: snap.title, cwd: snap.cwd } : { title: '', cwd: '' };
      activeSessionConfigRef.current = snap?.configOptions || [];
      setActiveSession(snap);
    },
    [invalidateOlderMessagesLoad, resetSideChat, updateClockOffset]
  );

  const syncPendingFromSnapshot = useCallback((snap: SessionSnapshot) => {
    setGlobalPermissions((prev) => {
      const others = prev.filter((p) => p.sessionId !== snap.sessionId);
      return [...others, ...snap.pendingPermissions];
    });
    setGlobalElicitations((prev) => {
      const others = prev.filter((e) => e.sessionId !== snap.sessionId);
      return [...others, ...(snap.pendingElicitations || [])];
    });
  }, []);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    try {
      localStorage.setItem('agy_webui_sound', soundEnabled ? '1' : '0');
    } catch {
      // ignore
    }
  }, [soundEnabled]);

  useEffect(() => {
    if (usage) {
      writeStoredUsage(usage);
    }
  }, [usage]);

  useEffect(() => {
    activeSessionIdRef.current = activeSession?.sessionId || null;
    activeSessionConfigRef.current = activeSession?.configOptions || [];
    if (activeSession) {
      activeSessionMetaRef.current = { title: activeSession.title, cwd: activeSession.cwd };
    }
  }, [activeSession]);

  const showError = useCallback((msg: string) => {
    setToastError(msg);
    window.setTimeout(() => {
      setToastError((curr) => (curr === msg ? null : curr));
    }, 6000);
  }, []);

  const setSelectedWorkspaceSync = useCallback((next: string | ((prev: string) => string)) => {
    const resolved = typeof next === 'function' ? next(selectedWorkspaceRef.current) : next;
    if (resolved !== selectedWorkspaceRef.current) {
      selectedWorkspaceRef.current = resolved;
      draftWorkspaceEpochRef.current += 1;
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
    }
    setSelectedWorkspace(resolved);
  }, []);

  const setShowAllWorkspacesSessionsSync = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(showAllWorkspacesRef.current) : next;
    if (resolved !== showAllWorkspacesRef.current) {
      showAllWorkspacesRef.current = resolved;
      sessionsReqIdRef.current += 1;
    }
    setShowAllWorkspacesSessions(resolved);
  }, []);

  const refreshGitStatus = useCallback(async (cwd: string) => {
    if (!cwd) {
      if (!selectedWorkspaceRef.current) {
        gitStatusReqIdRef.current += 1;
        setGitStatus(null);
      }
      return;
    }
    // Check active workspace scope BEFORE bumping sequence so out-of-scope refreshes never invalidate current requests (R13-03)
    if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) {
      return;
    }
    const reqId = ++gitStatusReqIdRef.current;
    try {
      const gs = await api.getGitStatus(cwd);
      if (gitStatusReqIdRef.current !== reqId) return;
      if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) return;
      setGitStatus(gs);
    } catch {
      if (gitStatusReqIdRef.current !== reqId) return;
      if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) return;
      setGitStatus(null);
    }
  }, []);

  const refreshSessions = useCallback(
    async (workspace?: string, all = showAllWorkspacesRef.current, force = false) => {
      // Check active scope BEFORE bumping sequence or toggling loading state (R13-03)
      if (showAllWorkspacesRef.current !== all) return;
      if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
        return;
      }
      const reqId = ++sessionsReqIdRef.current;
      setSessionsLoading(true);
      try {
        const res = await api.listSessions(all ? undefined : workspace, force);
        if (sessionsReqIdRef.current !== reqId) return;
        if (showAllWorkspacesRef.current !== all) return;
        if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
          return;
        }
        setSessions(res.sessions);
        const currentId = activeSessionIdRef.current;
        if (currentId) {
          const matched = res.sessions.find((s) => s.sessionId === currentId);
          if (matched?.title) {
            setActiveSession((prev) =>
              prev && prev.sessionId === currentId && prev.title !== matched.title
                ? { ...prev, title: matched.title }
                : prev
            );
          }
        }
      } catch (err) {
        if (sessionsReqIdRef.current !== reqId) return;
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
      } finally {
        if (sessionsReqIdRef.current === reqId) {
          setSessionsLoading(false);
        }
      }
    },
    []
  );

  const refreshStatus = useCallback(async () => {
    const wsEpochBefore = wsBootEpochRef.current;
    try {
      const st = await api.getStatus();
      if (wsBootEpochRef.current === wsEpochBefore) {
        versionTrackerRef.current.syncBootId(st.bootId);
      }
      setStatus(st);
      statusDefaultsRef.current = {
        configOptions: st.defaultConfigOptions || [],
        modes: st.defaultModes || null,
      };
      if (!activeSessionIdRef.current) {
        setDraftConfigOptions(st.defaultConfigOptions || []);
        setDraftModes(st.defaultModes || null);
      }
    } catch {
      // Ignore transient status refresh errors
    }
  }, []);

  const refreshUsage = useCallback(async (force = false) => {
    setUsageLoading(true);
    try {
      const u = await api.getUsage(force);
      setUsage(u);
      setUsageUpdatedAtMs(Date.now());
    } catch {
      // keep previous cached value
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const refreshBootstrap = useCallback(async () => {
    const wsEpochBefore = wsBootEpochRef.current;
    const st = await api.getStatus();
    if (wsBootEpochRef.current === wsEpochBefore) {
      versionTrackerRef.current.syncBootId(st.bootId);
    }
    setStatus(st);
    statusDefaultsRef.current = {
      configOptions: st.defaultConfigOptions || [],
      modes: st.defaultModes || null,
    };
    if (st.cachedUsage) {
      setUsage((curr) => pickNewerUsage(curr, st.cachedUsage || null));
    }
    setUsageUpdatedAtMs(Date.now());
    // New/draft sessions always start from settings.json defaults provided by /api/status
    setDraftConfigOptions((curr) => (curr.length > 0 ? curr : st.defaultConfigOptions || []));
    setDraftModes((curr) => curr || st.defaultModes || null);
    const savedWs = (() => {
      try {
        return localStorage.getItem('agy_webui_workspace') || '';
      } catch {
        return '';
      }
    })();
    const validSaved = st.workspaces.find((w) => w.path === savedWs && w.exists);
    const defaultWs = validSaved?.path || st.workspaces.find((w) => w.exists)?.path || st.workspaces[0]?.path || '';
    setSelectedWorkspaceSync((curr) => (curr && st.workspaces.some((w) => w.path === curr) ? curr : defaultWs));

    // Restore active session across browser refresh if hash #s=<id> is present (lightweight load, no ACP recycle)
    const hashSid = readSessionIdFromHash();
    if (hashSid && !activeSessionIdRef.current) {
      const reqId = ++openRequestIdRef.current;
      setSessionLoading(true);
      try {
        const snap = await api.loadSession(
          hashSid,
          undefined,
          false,
          readSessionConfigPrefs(hashSid),
          getAdaptiveMessageLimit()
        );
        if (openRequestIdRef.current !== reqId) return;
        if (!versionTrackerRef.current.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId)) {
          return;
        }
        setActiveSessionSync(snap);
        syncPendingFromSnapshot(snap);
        prevRunningRef.current = snap.isRunning;
        const workspaceChanged = Boolean(snap.cwd && snap.cwd !== selectedWorkspaceRef.current);
        if (snap.cwd) setSelectedWorkspaceSync(snap.cwd);
        wsRef.current?.send({
          type: 'subscribe',
          sessionId: snap.sessionId,
          skipSnapshot: true,
          messageLimit: getAdaptiveMessageLimit(),
        });
        if (!workspaceChanged) {
          void refreshGitStatus(snap.cwd);
        }
      } catch {
        if (openRequestIdRef.current === reqId) {
          writeSessionIdToHash(null);
        }
      } finally {
        if (openRequestIdRef.current === reqId) {
          setSessionLoading(false);
        }
      }
    }
  }, [refreshGitStatus, setActiveSessionSync, setSelectedWorkspaceSync, syncPendingFromSnapshot]);

  // Initial auth check
  useEffect(() => {
    void api
      .checkAuth()
      .then((res) => {
        setAuthenticated(res.authenticated);
        if (res.authenticated) {
          setUsageUpdatedAtMs(Date.now());
        }
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthChecked(true));
  }, []);

  // Bootstrap + WebSocket lifecycle when authenticated
  useEffect(() => {
    if (!authenticated) {
      wsRef.current?.disconnect();
      wsRef.current = null;
      return;
    }

    void refreshBootstrap().catch((err) => {
      showError(err instanceof Error ? err.message : String(err));
    });

    const handleWsMessage = (msg: ServerWsMessage) => {
      switch (msg.type) {
        case 'pong':
          break;
        case 'acp_status':
          if (msg.bootId) {
            wsBootEpochRef.current += 1;
            versionTrackerRef.current.syncBootId(msg.bootId);
          }
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  acpConnected: msg.connected,
                  agyVersion: msg.version || prev.agyVersion,
                  ...(msg.bootId ? { bootId: msg.bootId } : {}),
                }
              : prev
          );
          if (msg.error) showError(msg.error);
          break;
        case 'quota_updated':
          setUsage((curr) => pickNewerUsage(curr, msg.usage));
          setUsageUpdatedAtMs(Date.now());
          break;
        case 'pending_sync': {
          setGlobalPermissions(msg.permissions);
          setGlobalElicitations(msg.elicitations);
          const permBySession = new Map<string, number>();
          for (const p of msg.permissions) {
            permBySession.set(p.sessionId, (permBySession.get(p.sessionId) || 0) + 1);
          }
          const elicitBySession = new Map<string, number>();
          for (const e of msg.elicitations) {
            elicitBySession.set(e.sessionId, (elicitBySession.get(e.sessionId) || 0) + 1);
          }
          setSessions((prev) =>
            prev.map((s) => ({
              ...s,
              pendingPermissionCount: permBySession.get(s.sessionId) || 0,
              pendingElicitationCount: elicitBySession.get(s.sessionId) || 0,
            }))
          );
          setActiveSession((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              pendingPermissions: msg.permissions.filter((p) => p.sessionId === prev.sessionId),
              pendingElicitations: msg.elicitations.filter((e) => e.sessionId === prev.sessionId),
            };
          });
          break;
        }
        case 'session_snapshot':
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              msg.snapshot.sessionId,
              msg.snapshot.stateVersion,
              msg.bootId ?? msg.snapshot.bootId
            )
          ) {
            break;
          }
          if (msg.snapshot.serverNow) {
            updateClockOffset(msg.snapshot.serverNow);
          }
          if (msg.snapshot.sessionId === sideSessionIdRef.current) {
            setSideSession((prev) => {
              const merged = mergeSessionSnapshot(prev, msg.snapshot);
              sideSessionRef.current = merged;
              return merged;
            });
          }
          if (msg.snapshot.sessionId === activeSessionIdRef.current) {
            invalidateOlderMessagesLoad();
            setActiveSession((prev) => {
              const merged = mergeSessionSnapshot(prev, msg.snapshot);
              activeSessionIdRef.current = merged.sessionId;
              activeSessionMetaRef.current = { title: merged.title, cwd: merged.cwd };
              activeSessionConfigRef.current = merged.configOptions || [];
              return merged;
            });
            prevRunningRef.current = msg.snapshot.isRunning;
            // Reconcile stored per-session prefs with authoritative server snapshot (clears any rejected optimistic write)
            const stored = readSessionConfigPrefs(msg.snapshot.sessionId);
            if ((stored.model || stored.thoughtLevel) && msg.snapshot.configOptions.length > 0) {
              const authModel = msg.snapshot.configOptions.find(
                (o) => o.id === 'model' || o.category === 'model'
              )?.currentValue;
              const authThought = msg.snapshot.configOptions.find(
                (o) => o.id === 'thought_level' || o.category === 'thought_level'
              )?.currentValue;
              if (
                (stored.model && authModel && stored.model !== authModel) ||
                (stored.thoughtLevel && authThought && stored.thoughtLevel !== authThought)
              ) {
                writeSessionConfigPrefs(msg.snapshot.sessionId, {
                  model: stored.model ? authModel : undefined,
                  thoughtLevel: stored.thoughtLevel ? authThought : undefined,
                });
              }
            }
          }
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.snapshot.sessionId
                ? {
                    ...s,
                    title: msg.snapshot.title || s.title,
                    isRunning: msg.snapshot.isRunning,
                    pendingPermissionCount: msg.snapshot.pendingPermissions.length,
                    pendingElicitationCount: (msg.snapshot.pendingElicitations || []).length,
                  }
                : s
            )
          );
          if (msg.snapshot.sessionId !== sideSessionIdRef.current) syncPendingFromSnapshot(msg.snapshot);
          break;
        case 'session_delta': {
          const isCurrent = msg.sessionId === activeSessionIdRef.current;
          const isSide = msg.sessionId === sideSessionIdRef.current;
          const deltaStateVersion =
            msg.patch.kind === 'running_state' && typeof msg.patch.stateVersion === 'number'
              ? msg.patch.stateVersion
              : undefined;
          if (!versionTrackerRef.current.shouldApplyDelta(msg.sessionId, deltaStateVersion, msg.bootId)) {
            break;
          }
          if (isSide) {
            setSideSession((prev) => {
              if (!prev || prev.sessionId !== msg.sessionId) return prev;
              const next = applyDeltaToSnapshot(prev, msg.patch);
              sideSessionRef.current = next;
              return next;
            });
          }
          if (isCurrent) {
            if (msg.patch.kind === 'metadata_update' && msg.patch.title) {
              activeSessionMetaRef.current = { ...activeSessionMetaRef.current, title: msg.patch.title };
            }
            const turnJustFinished =
              msg.patch.kind === 'running_state' && prevRunningRef.current && !msg.patch.isRunning;
            if (msg.patch.kind === 'running_state') {
              prevRunningRef.current = msg.patch.isRunning;
              if (msg.patch.serverNow) {
                updateClockOffset(msg.patch.serverNow);
              }
            }
            setActiveSession((prev) => {
              if (!prev || prev.sessionId !== msg.sessionId) return prev;
              return applyDeltaToSnapshot(prev, msg.patch);
            });
            if (turnJustFinished) {
              const turnError =
                msg.patch.kind === 'running_state' && msg.patch.lastError ? msg.patch.lastError : null;
              if (soundEnabledRef.current) playNotificationChime(turnError ? 'permission' : 'done');
              if (document.hidden) {
                showBrowserNotification(
                  turnError ? 'AGY 执行出错' : 'AGY 任务完成',
                  turnError || activeSessionMetaRef.current.title || '会话已执行完成'
                );
              }
              if (activeSessionMetaRef.current.cwd) {
                void refreshGitStatus(activeSessionMetaRef.current.cwd);
              }
            }
          }
          if (msg.patch.kind === 'metadata_update' && msg.patch.title) {
            const newTitle = msg.patch.title;
            setSessions((prev) =>
              prev.map((s) => (s.sessionId === msg.sessionId ? { ...s, title: newTitle } : s))
            );
          }
          if (msg.patch.kind === 'running_state') {
            const running = msg.patch.isRunning;
            setSessions((prev) =>
              prev.map((s) => (s.sessionId === msg.sessionId ? { ...s, isRunning: running } : s))
            );
          }
          break;
        }
        case 'permission_requested':
          if (msg.sideChat) {
            setSideSession((prev) => {
              if (prev?.sessionId !== msg.permission.sessionId) return prev;
              if (prev.pendingPermissions.some((p) => p.requestId === msg.permission.requestId)) return prev;
              return { ...prev, pendingPermissions: [...prev.pendingPermissions, msg.permission] };
            });
            break;
          }
          setGlobalPermissions((prev) => {
            if (prev.some((p) => p.requestId === msg.permission.requestId)) return prev;
            return [...prev, msg.permission];
          });
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.permission.sessionId
                ? { ...s, pendingPermissionCount: (s.pendingPermissionCount || 0) + 1 }
                : s
            )
          );
          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.permission.sessionId) return prev;
            if (prev.pendingPermissions.some((p) => p.requestId === msg.permission.requestId)) return prev;
            return { ...prev, pendingPermissions: [...prev.pendingPermissions, msg.permission] };
          });
          if (soundEnabledRef.current) playNotificationChime('permission');
          showBrowserNotification(
            'AGY 需要权限审批',
            msg.permission.toolCall.title || '请确认是否允许执行该操作'
          );
          break;
        case 'permission_resolved':
          setSideSession((prev) => prev?.sessionId === msg.sessionId
            ? { ...prev, pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== msg.requestId) }
            : prev);
          setGlobalPermissions((prev) => prev.filter((p) => p.requestId !== msg.requestId));
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.sessionId
                ? { ...s, pendingPermissionCount: Math.max(0, (s.pendingPermissionCount || 1) - 1) }
                : s
            )
          );
          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.sessionId) return prev;
            return {
              ...prev,
              pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== msg.requestId),
            };
          });
          break;
        case 'elicitation_requested':
          if (msg.sideChat) {
            setSideSession((prev) => {
              if (prev?.sessionId !== msg.elicitation.sessionId) return prev;
              if (prev.pendingElicitations.some((e) => e.requestId === msg.elicitation.requestId)) return prev;
              return { ...prev, pendingElicitations: [...prev.pendingElicitations, msg.elicitation] };
            });
            break;
          }
          setGlobalElicitations((prev) => {
            if (prev.some((e) => e.requestId === msg.elicitation.requestId)) return prev;
            return [...prev, msg.elicitation];
          });
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.elicitation.sessionId
                ? { ...s, pendingElicitationCount: (s.pendingElicitationCount || 0) + 1 }
                : s
            )
          );
          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.elicitation.sessionId) return prev;
            if ((prev.pendingElicitations || []).some((e) => e.requestId === msg.elicitation.requestId)) {
              return prev;
            }
            return {
              ...prev,
              pendingElicitations: [...(prev.pendingElicitations || []), msg.elicitation],
            };
          });
          if (soundEnabledRef.current) playNotificationChime('permission');
          showBrowserNotification(
            'AGY 需要你回答问题',
            msg.elicitation.message || '请在控制台选择或填写回答'
          );
          break;
        case 'elicitation_resolved':
          setSideSession((prev) => prev?.sessionId === msg.sessionId
            ? { ...prev, pendingElicitations: prev.pendingElicitations.filter((e) => e.requestId !== msg.requestId) }
            : prev);
          setGlobalElicitations((prev) => prev.filter((e) => e.requestId !== msg.requestId));
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.sessionId
                ? { ...s, pendingElicitationCount: Math.max(0, (s.pendingElicitationCount || 1) - 1) }
                : s
            )
          );
          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.sessionId) return prev;
            return {
              ...prev,
              pendingElicitations: (prev.pendingElicitations || []).filter(
                (e) => e.requestId !== msg.requestId
              ),
            };
          });
          break;
        case 'error':
          showError(msg.message);
          break;
      }
    };

    const client = new ReconnectingWsClient(
      handleWsMessage,
      (connected) => {
        setWsConnected(connected);
        if (connected && sideSessionIdRef.current) {
          client.send({
            type: 'subscribe',
            sessionId: sideSessionIdRef.current,
            messageLimit: getAdaptiveMessageLimit(),
          });
        }
        if (connected && activeSessionIdRef.current) {
          // Auto-resubscribe on mobile wake/reconnect to recover buffered stream, pending approvals, & session prefs
          client.send({
            type: 'subscribe',
            sessionId: activeSessionIdRef.current,
            messageLimit: getAdaptiveMessageLimit(),
            preferredConfig: readSessionConfigPrefs(activeSessionIdRef.current),
          });
        }
      },
      () => {
        // After repeated WS handshake failures, check whether session cookie expired/revoked
        void api
          .checkAuth()
          .then((res) => {
            if (!res.authenticated) {
              setAuthenticated(false);
            }
          })
          .catch(() => {});
      }
    );
    wsRef.current = client;
    client.connect();

    // Also re-sync snapshot & cached quota immediately when mobile/desktop tab returns to foreground
    const onVisibility = () => {
      if (document.hidden) return;
      client.probeOrReconnect();
      client.send({ type: 'sync_quota' });
      if (activeSessionIdRef.current) {
        client.send({
          type: 'subscribe',
          sessionId: activeSessionIdRef.current,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig: readSessionConfigPrefs(activeSessionIdRef.current),
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      client.disconnect();
      wsRef.current = null;
    };
  }, [
    authenticated,
    invalidateOlderMessagesLoad,
    refreshBootstrap,
    refreshGitStatus,
    refreshSessions,
    setActiveSessionSync,
    showError,
    syncPendingFromSnapshot,
    updateClockOffset,
  ]);

  // Reload sessions + git status whenever workspace or filter changes
  useEffect(() => {
    selectedWorkspaceRef.current = selectedWorkspace;
    showAllWorkspacesRef.current = showAllWorkspacesSessions;
    if (!authenticated) return;
    if (!selectedWorkspace) {
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
      setSessionsLoading(false);
      setGitStatus(null);
      return;
    }
    try {
      localStorage.setItem('agy_webui_workspace', selectedWorkspace);
    } catch {
      // ignore
    }
    void refreshSessions(selectedWorkspace, showAllWorkspacesSessions);
    void refreshGitStatus(selectedWorkspace);
  }, [authenticated, selectedWorkspace, showAllWorkspacesSessions, refreshSessions, refreshGitStatus]);

  const login = useCallback(async (token: string) => {
    await api.login(token);
    setToastError(null);
    setAuthenticated(true);
    setUsageUpdatedAtMs(Date.now());
  }, []);

  const logout = useCallback(
    async (
      scope: 'current' | 'all' = 'current',
      signal?: AbortSignal
    ): Promise<{ ok: boolean; aborted?: boolean; error?: string }> => {
      let postLogoutWarning: string | null = null;
      try {
        await api.logout(scope, 10_000, signal);
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return { ok: false, aborted: true };
        }
        if (err instanceof ApiError && err.status === 401) {
          // Server already treats this session as invalid; proceed to clear local state cleanly
        } else if (err instanceof ApiError && err.status === 500 && err.persisted === false) {
          // Server revoked in-process signing key, closed WS, and cleared cookie; surface epoch persistence warning on LoginScreen
          postLogoutWarning = err.message;
        } else {
          const msg =
            err instanceof Error && err.message
              ? err.message
              : '退出请求失败，未能确认服务端已撤销登录凭证（请检查网络后重试）';
          return { ok: false, error: msg };
        }
      }
      openRequestIdRef.current += 1;
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
      setSessionsLoading(false);
      invalidateOlderMessagesLoad();
      setAuthenticated(false);
      setActiveSessionSync(null);
      setStatus(null);
      setUsage(null);
      setUsageUpdatedAtMs(Date.now());
      writeStoredUsage(null);
      setDraftConfigOptions([]);
      setDraftModes(null);
      statusDefaultsRef.current = { configOptions: [], modes: null };
      draftOverridesRef.current = {};
      setSessions([]);
      setGlobalPermissions([]);
      setGlobalElicitations([]);
      setGitStatus(null);
      setInfoModalTab(null);
      prevRunningRef.current = false;
      versionTrackerRef.current.reset();
      pendingPromptAttemptRef.current = null;
      writeSessionIdToHash(null);
      if (postLogoutWarning) {
        showError(postLogoutWarning);
      }
      return { ok: true };
    },
    [invalidateOlderMessagesLoad, setActiveSessionSync, showError]
  );

  /**
   * Enters a local draft session without calling ACP `session/new` yet,
   * preventing empty/zombie sessions from piling up until the first message is actually sent.
   */
  const startDraftSession = useCallback(() => {
    openRequestIdRef.current += 1;
    invalidateOlderMessagesLoad();
    pendingPromptAttemptRef.current = null;
    const prevId = activeSessionIdRef.current;
    if (prevId) {
      wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
    }
    setActiveSessionSync(null);
    prevRunningRef.current = false;
    draftOverridesRef.current = {};
    // Reset draft selectors to settings.json defaults so previous session overrides never bleed into new sessions
    if (statusDefaultsRef.current.configOptions.length > 0) {
      setDraftConfigOptions(statusDefaultsRef.current.configOptions);
    }
    if (statusDefaultsRef.current.modes) {
      setDraftModes(statusDefaultsRef.current.modes);
    }
    writeSessionIdToHash(null);
  }, [invalidateOlderMessagesLoad, setActiveSessionSync]);

  const openSession = useCallback(
    async (sessionId: string, cwd?: string, forceReload = false) => {
      if (!forceReload && activeSessionIdRef.current === sessionId) {
        openRequestIdRef.current += 1;
        setSessionLoading(false);
        if (window.location.hash !== `#s=${sessionId}`) {
          writeSessionIdToHash(sessionId);
        }
        return;
      }
      const reqId = ++openRequestIdRef.current;
      invalidateOlderMessagesLoad();
      setSessionLoading(true);
      try {
        let snap = await api.loadSession(
          sessionId,
          cwd,
          forceReload,
          readSessionConfigPrefs(sessionId),
          getAdaptiveMessageLimit()
        );
        if (openRequestIdRef.current !== reqId) return;
        if (!versionTrackerRef.current.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId)) {
          // Validate snapshot BEFORE unsubscribing the current visible session or clearing pending state (R12-04).
          // Retry once on the active server generation; if still stale, keep the current session intact.
          const retrySnap = await api.loadSession(
            sessionId,
            cwd,
            forceReload,
            readSessionConfigPrefs(sessionId),
            getAdaptiveMessageLimit()
          );
          if (openRequestIdRef.current !== reqId) return;
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              retrySnap.sessionId,
              retrySnap.stateVersion,
              retrySnap.bootId
            )
          ) {
            showError('会话快照已过期，切换未完成，请稍后重试');
            return;
          }
          snap = retrySnap;
        }
        const prevId = activeSessionIdRef.current;
        if (prevId && prevId !== snap.sessionId) {
          wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
          pendingPromptAttemptRef.current = null;
        }
        setActiveSessionSync(snap);
        syncPendingFromSnapshot(snap);
        prevRunningRef.current = snap.isRunning;
        writeSessionIdToHash(snap.sessionId);
        const workspaceChanged = Boolean(snap.cwd && snap.cwd !== selectedWorkspaceRef.current);
        if (workspaceChanged) {
          setSelectedWorkspaceSync(snap.cwd);
        }
        wsRef.current?.send({
          type: 'subscribe',
          sessionId: snap.sessionId,
          skipSnapshot: true,
          messageLimit: getAdaptiveMessageLimit(),
        });
        if (!workspaceChanged) {
          void refreshGitStatus(snap.cwd);
        }
      } catch (err) {
        if (openRequestIdRef.current === reqId) {
          showError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (openRequestIdRef.current === reqId) {
          setSessionLoading(false);
        }
      }
    },
    [
      invalidateOlderMessagesLoad,
      refreshGitStatus,
      setActiveSessionSync,
      setSelectedWorkspaceSync,
      showError,
      syncPendingFromSnapshot,
    ]
  );

  /**
   * Explicitly reloads the currently open session from disk (recycling idle ACP if needed)
   * to pull new turns written by an external local `agy` CLI terminal.
   */
  const syncActiveSession = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    await openSession(sid, activeSessionMetaRef.current.cwd || undefined, true);
  }, [openSession]);

  const loadOlderMessages = useCallback(async (): Promise<boolean> => {
    if (loadingOlderRef.current) return false;
    const current = activeSession;
    if (!current || !current.hasMoreMessages || current.messages.length === 0) return false;

    const reqId = ++olderMessagesReqIdRef.current;
    const targetSessionId = current.sessionId;
    const oldestId = current.messages[0].id;
    const baseBootId = current.bootId;
    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const page = await api.getOlderMessages(targetSessionId, oldestId, 10, current.cwd);
      if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
        return false;
      }
      const bootChanged = Boolean(page.bootId && baseBootId && page.bootId !== baseBootId);
      if (page.cursorExpired || bootChanged) {
        // Server restarted or reloaded session with fresh message IDs: refresh snapshot to restore a valid cursor
        const fresh = await api.loadSession(
          targetSessionId,
          current.cwd,
          false,
          readSessionConfigPrefs(targetSessionId),
          getAdaptiveMessageLimit()
        );
        if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
          return false;
        }
        if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
          return false;
        }
        setActiveSessionSync(fresh);
        syncPendingFromSnapshot(fresh);
        prevRunningRef.current = fresh.isRunning;
        return true;
      }
      setActiveSession((prev) => {
        if (olderMessagesReqIdRef.current !== reqId) return prev;
        if (!prev || prev.sessionId !== targetSessionId) return prev;
        if (prev.messages[0]?.id !== oldestId) return prev;
        if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
        const existingIds = new Set(prev.messages.map((m) => m.id));
        const uniqueOlder = page.messages.filter((m) => !existingIds.has(m.id));
        const nextMessages = [...uniqueOlder, ...prev.messages];
        return {
          ...prev,
          messages: nextMessages,
          totalMessages: Math.max(page.totalMessages, nextMessages.length),
          hasMoreMessages: page.hasMoreMessages && uniqueOlder.length > 0,
        };
      });
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      } else if (olderMessagesReqIdRef.current === reqId && activeSessionIdRef.current === targetSessionId) {
        showError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (olderMessagesReqIdRef.current === reqId) {
        loadingOlderRef.current = false;
        setLoadingOlderMessages(false);
      }
    }
  }, [activeSession, setActiveSessionSync, showError, syncPendingFromSnapshot]);

  const compactSession = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) {
      showError('请先打开要压缩的会话');
      return;
    }
    if (compacting) return;
    setCompacting(true);
    try {
      await api.compactSession(sid);
      wsRef.current?.probeOrReconnect();
    } catch (err) {
      showError(err instanceof Error ? err.message : '压缩上下文失败');
    } finally {
      setCompacting(false);
    }
  }, [compacting, showError]);

  const forkSession = useCallback(async (sessionId?: string) => {
    const sid = sessionId ?? activeSessionIdRef.current;
    if (!sid) {
      showError('请先打开要派生的会话');
      return;
    }
    const requestId = openRequestIdRef.current;
    try {
      const fork = await api.forkSession(sid);
      void refreshSessions(selectedWorkspaceRef.current, showAllWorkspacesRef.current);
      if (requestId === openRequestIdRef.current) await openSession(fork.sessionId, fork.cwd);
    } catch (err) {
      if (sessionId) throw err;
      showError(err instanceof Error ? err.message : '创建分支失败');
    }
  }, [openSession, refreshSessions, showError]);

  const reloadSidebarSession = useCallback(async ({ sessionId, cwd }: SessionSummary) => {
    const requestId = openRequestIdRef.current;
    const snap = await api.loadSession(sessionId, cwd, true, readSessionConfigPrefs(sessionId), getAdaptiveMessageLimit());
    if (snap.isRunning || snap.isCompacting || snap.pendingPermissions.length || snap.pendingElicitations.length) {
      throw new Error('会话仍在运行或等待确认，请结束后再重新加载');
    }
    if (requestId === openRequestIdRef.current && activeSessionIdRef.current === sessionId &&
      versionTrackerRef.current.shouldApplySnapshot(sessionId, snap.stateVersion, snap.bootId)) {
      setActiveSessionSync(snap);
      syncPendingFromSnapshot(snap);
      prevRunningRef.current = snap.isRunning;
    }
    void refreshSessions(selectedWorkspaceRef.current, showAllWorkspacesRef.current);
  }, [refreshSessions, setActiveSessionSync, syncPendingFromSnapshot]);

  const renameSession = useCallback(async (sessionId: string, name: string) => {
    const { title } = await api.renameSession(sessionId, name);
    setSessions((previous) => previous.map((session) => session.sessionId === sessionId ? { ...session, title } : session));
    setActiveSession((current) => current?.sessionId === sessionId ? { ...current, title } : current);
    void refreshSessions(selectedWorkspaceRef.current, showAllWorkspacesRef.current);
  }, [refreshSessions]);

  const deleteSession = useCallback(async (sessionId: string) => {
    await api.deleteSession(sessionId);
    setSessions((previous) => previous.filter((session) => session.sessionId !== sessionId));
    if (activeSessionIdRef.current === sessionId) startDraftSession();
    await refreshSessions(selectedWorkspaceRef.current, showAllWorkspacesRef.current);
  }, [refreshSessions, startDraftSession]);

  const sendPrompt = useCallback(
    async (text: string, files: File[] = [], clientMessageId?: string): Promise<boolean> => {
      const trimmed = text.trim();
      const command = trimmed.match(/^\/(compact|fork)(?:\s|$)/i)?.[1]?.toLowerCase();
      if (command) {
        if (files.length > 0) {
          showError(`/${command} 不接收附件`);
          return false;
        }
        if (command === 'compact') void compactSession();
        else await forkSession();
        return true;
      }
      if (trimmed.startsWith('/') && files.length === 0) {
        const firstToken = trimmed.split(/\s+/)[0].slice(1).toLowerCase();
        const modalMap: Record<string, InfoModalTab> = {
          usage: 'usage',
          quota: 'usage',
          credits: 'usage',
          config: 'config',
          settings: 'config',
          permissions: 'permissions',
          skills: 'skills',
          agents: 'agents',
          plugin: 'plugin',
          hooks: 'hooks',
          changelog: 'changelog',
          update: 'updates',
          updates: 'updates',
          help: 'help',
        };
        if (firstToken in modalMap) {
          setInfoModalTab(modalMap[firstToken]);
          return true;
        }
      }

      // Snapshot target session & draft context BEFORE async uploads so switching sessions mid-upload never misdelivers
      const initialSessionId = activeSessionIdRef.current;
      const initialCwd = activeSessionMetaRef.current.cwd || selectedWorkspace || undefined;
      const initialWorkspace = selectedWorkspace;
      const initialOpenReqId = openRequestIdRef.current;
      const initialDraftWorkspaceEpoch = draftWorkspaceEpochRef.current;
      const initialDraftModel = draftConfigOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const initialDraftThought = draftConfigOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const initialDraftMode = draftModes?.currentModeId;
      const initialDraftOverrides = { ...draftOverridesRef.current };

      // Reuse already-created session & uploaded attachmentIds ONLY when retrying the exact same
      // clientMessageId on the matching target session (or draft) so switching sessions never misdelivers (R14-02).
      const cachedAttempt =
        clientMessageId &&
        pendingPromptAttemptRef.current?.clientMessageId === clientMessageId &&
        (!initialSessionId || pendingPromptAttemptRef.current.sessionId === initialSessionId)
          ? pendingPromptAttemptRef.current
          : null;

      let attachmentIds: string[] = cachedAttempt ? cachedAttempt.attachmentIds : [];
      if (!cachedAttempt && files.length > 0) {
        try {
          const uploaded = await Promise.all(files.map((f) => api.uploadAttachment(f)));
          attachmentIds = uploaded.map((u) => u.attachmentId);
          if (clientMessageId) {
            pendingPromptAttemptRef.current = {
              clientMessageId,
              sessionId: initialSessionId || '',
              cwd: initialCwd || initialWorkspace,
              attachmentIds,
            };
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录后重发（内容已保留）');
          } else {
            showError(err instanceof Error ? err.message : '附件上传失败');
          }
          return false;
        }
      }

      let sid = cachedAttempt?.sessionId || initialSessionId;
      let targetCwd = cachedAttempt ? cachedAttempt.cwd : initialCwd;
      if (!sid) {
        if (!initialWorkspace) {
          showError('请先选择一个工作空间');
          return false;
        }
        try {
          const snap = await api.createSession(
            initialWorkspace,
            {
              model: initialDraftModel,
              thoughtLevel: initialDraftThought,
              mode: initialDraftMode,
            },
            clientMessageId
          );
          if (initialDraftOverrides.model || initialDraftOverrides.thoughtLevel) {
            writeSessionConfigPrefs(snap.sessionId, initialDraftOverrides);
          }
          draftOverridesRef.current = {};
          if (statusDefaultsRef.current.configOptions.length > 0) {
            setDraftConfigOptions(statusDefaultsRef.current.configOptions);
          }
          if (statusDefaultsRef.current.modes) {
            setDraftModes(statusDefaultsRef.current.modes);
          }
          sid = snap.sessionId;
          targetCwd = snap.cwd || initialWorkspace;
          const canApplyCreatedSnapshot = versionTrackerRef.current.shouldApplySnapshot(
            snap.sessionId,
            snap.stateVersion,
            snap.bootId
          );
          // Only take over active view if the user stayed on the SAME workspace's draft screen (R13-03)
          const stayedInOriginalDraft =
            canApplyCreatedSnapshot &&
            openRequestIdRef.current === initialOpenReqId &&
            draftWorkspaceEpochRef.current === initialDraftWorkspaceEpoch &&
            !activeSessionIdRef.current &&
            (!selectedWorkspaceRef.current || selectedWorkspaceRef.current === initialWorkspace);
          if (stayedInOriginalDraft) {
            setActiveSessionSync(snap);
            writeSessionIdToHash(snap.sessionId);
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: sid,
              skipSnapshot: true,
              messageLimit: getAdaptiveMessageLimit(),
            });
          }
          if (showAllWorkspacesRef.current) {
            void refreshSessions(selectedWorkspaceRef.current, true);
          } else {
            void refreshSessions(initialWorkspace, false);
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录后重发（内容已保留）');
          } else {
            if (
              err instanceof ApiError &&
              err.status >= 400 &&
              err.status < 500 &&
              pendingPromptAttemptRef.current?.clientMessageId === clientMessageId
            ) {
              pendingPromptAttemptRef.current = null;
            }
            showError(err instanceof Error ? err.message : String(err));
          }
          return false;
        }
      }

      if (clientMessageId) {
        pendingPromptAttemptRef.current = {
          clientMessageId,
          sessionId: sid,
          cwd: targetCwd,
          attachmentIds,
        };
      }

      const preferredConfig = readSessionConfigPrefs(sid);
      let ack: { ok: true; message: ChatMessage; reloaded?: boolean; stateVersion?: number; bootId?: string };
      try {
        ack = await api.sendPrompt(sid, {
          text,
          attachmentIds,
          cwd: targetCwd,
          preferredConfig:
            preferredConfig.model || preferredConfig.thoughtLevel ? preferredConfig : undefined,
          clientMessageId,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          showError('登录会话已过期，请重新登录后重发（内容已保留）');
        } else if (err instanceof ApiError) {
          // Clear cached upload IDs on deterministic 4xx (e.g., expired attachment) so retry re-uploads cleanly
          if (err.status >= 400 && err.status < 500 && pendingPromptAttemptRef.current?.clientMessageId === clientMessageId) {
            pendingPromptAttemptRef.current = null;
          }
          showError(err.message);
        } else {
          const msg = err instanceof Error ? err.message : '';
          showError(
            msg.includes('发送超时')
              ? msg
              : '网络连接异常，消息未送达（内容已保留，请检查网络后重试）'
          );
        }
        return false;
      }

      if (pendingPromptAttemptRef.current?.clientMessageId === clientMessageId) {
        pendingPromptAttemptRef.current = null;
      }

      const acceptedMessage = ack.message;
      const ackVer = typeof ack.stateVersion === 'number' ? ack.stateVersion : -1;
      const activeBootId = versionTrackerRef.current.getBootId();
      const ackBootMismatch = Boolean(ack.bootId && activeBootId && ack.bootId !== activeBootId);
      // Validate strictly against the active bootId generation (never let a stale ACK switch bootId, R11-05)
      const shouldApplyRunningFromAck = versionTrackerRef.current.shouldApplyPromptAck(
        sid,
        ack.stateVersion,
        ack.bootId
      );

      // Immediately reflect server-accepted message (deduped by message.id against WS message_append);
      // skip mutating React state when ACK comes from a mismatched boot generation and trigger live re-sync.
      if (ackBootMismatch) {
        void refreshStatus();
      } else if (activeSessionIdRef.current === sid) {
        if (shouldApplyRunningFromAck) {
          prevRunningRef.current = true;
        }
        setActiveSession((prev) => {
          if (!prev || prev.sessionId !== sid) return prev;
          const withMsg = applyDeltaToSnapshot(prev, {
            kind: 'message_append',
            message: acceptedMessage,
          });
          if (!shouldApplyRunningFromAck) return withMsg;
          return applyDeltaToSnapshot(withMsg, {
            kind: 'running_state',
            isRunning: true,
            lastError: null,
            stateVersion: ackVer >= 0 ? ackVer : undefined,
            turnStartedAt: withMsg.turnStartedAt || acceptedMessage.timestamp || new Date().toISOString(),
          });
        });
        // Guarantee WS subscription exists (critical when server auto-loaded an evicted/restarted session)
        wsRef.current?.send({
          type: 'subscribe',
          sessionId: sid,
          skipSnapshot: !ack.reloaded,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig:
            preferredConfig.model || preferredConfig.thoughtLevel ? preferredConfig : undefined,
        });
      }
      if (!ackBootMismatch && shouldApplyRunningFromAck) {
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sid ? { ...s, isRunning: true } : s))
        );
      }
      // Probe or immediately reconnect WS so streaming deltas arrive promptly
      wsRef.current?.probeOrReconnect();

      // Pin the session's active model & thought_level on first sent prompt so future settings.json
      // default changes don't retroactively overwrite a session you already conversed in.
      const existingSaved = readSessionConfigPrefs(sid);
      if (
        activeSessionIdRef.current === sid &&
        (!existingSaved.model || !existingSaved.thoughtLevel) &&
        activeSessionConfigRef.current.length > 0
      ) {
        const m = activeSessionConfigRef.current.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
        const t = activeSessionConfigRef.current.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level'
        )?.currentValue;
        if (m || t) {
          writeSessionConfigPrefs(sid, {
            model: existingSaved.model || m,
            thoughtLevel: existingSaved.thoughtLevel || t,
          });
        }
      }
      return true;
    },
    [
      selectedWorkspace,
      draftConfigOptions,
      draftModes,
      compactSession,
      forkSession,
      refreshSessions,
      refreshStatus,
      setActiveSessionSync,
      showError,
    ]
  );

  const cancelTurn = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    void api
      .cancelTurn(sid)
      .then(() => {
        wsRef.current?.probeOrReconnect();
      })
      .catch((err) => {
        // Graceful fallback to WS if running backend predates HTTP control routes (e.g. rebuild before server restart)
        if (err instanceof ApiError && err.status === 404) {
          if (wsRef.current?.send({ type: 'cancel', sessionId: sid })) {
            wsRef.current?.probeOrReconnect();
            return;
          }
        }
        wsRef.current?.probeOrReconnect();
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          showError('登录会话已过期，请重新登录');
        } else {
          showError(err instanceof Error ? err.message : '中断请求发送失败，请重试');
        }
      });
  }, [showError]);

  const setConfigOption = useCallback(
    (configId: string, value: string) => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_config', sessionId: sid, configId, value });
        if (!sent) {
          showError('WebSocket 尚未连接，配置未生效，请稍后重试');
          return;
        }
        if (configId === 'model') {
          writeSessionConfigPrefs(sid, { model: value });
        } else if (configId === 'thought_level') {
          writeSessionConfigPrefs(sid, { thoughtLevel: value });
        }
        setActiveSession((prev) =>
          prev
            ? {
                ...prev,
                configOptions: prev.configOptions.map((opt) =>
                  opt.id === configId ? { ...opt, currentValue: value } : opt
                ),
              }
            : prev
        );
        return;
      }

      // Draft screen (new session not created yet): store temporary override without touching any existing session
      if (configId === 'model') {
        draftOverridesRef.current = { ...draftOverridesRef.current, model: value };
      } else if (configId === 'thought_level') {
        draftOverridesRef.current = { ...draftOverridesRef.current, thoughtLevel: value };
      }
      setDraftConfigOptions((prev) =>
        prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt))
      );
    },
    [showError]
  );

  const setMode = useCallback(
    (modeId: string) => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_mode', sessionId: sid, modeId });
        if (!sent) {
          showError('WebSocket 尚未连接，执行模式未生效，请稍后重试');
          return;
        }
        setActiveSession((prev) =>
          prev && prev.modes ? { ...prev, modes: { ...prev.modes, currentModeId: modeId } } : prev
        );
        return;
      }
      setDraftModes((prev) => (prev ? { ...prev, currentModeId: modeId } : prev));
    },
    [showError]
  );

  const toggleTurbo = useCallback(async () => {
    const nextEnabled = status?.toolPermission !== 'always-proceed';
    try {
      const updated = await api.updateConfig({
        toolPermission: nextEnabled ? 'always-proceed' : 'request-review',
        ...(nextEnabled ? { approvalMode: 'auto' } : {}),
      });
      setStatus((prev) =>
        prev ? { ...prev, toolPermission: updated.effective.toolPermission } : prev
      );
      void refreshStatus();
    } catch (err) {
      showError(err instanceof Error ? err.message : '切换 Turbo 模式失败');
    }
  }, [status?.toolPermission, refreshStatus, showError]);

  const respondPermission = useCallback(
    (sessionId: string, requestId: string, outcome: 'selected' | 'cancelled', optionId?: string) => {
      const clearLocalPermission = () => {
        setGlobalPermissions((prev) => prev.filter((p) => p.requestId !== requestId));
        setActiveSession((prev) =>
          prev && prev.sessionId === sessionId
            ? { ...prev, pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== requestId) }
            : prev
        );
        setSideSession((prev) =>
          prev && prev.sessionId === sessionId
            ? { ...prev, pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== requestId) }
            : prev
        );
      };
      void api
        .respondPermission(sessionId, requestId, outcome, optionId)
        .then(() => {
          clearLocalPermission();
          wsRef.current?.probeOrReconnect();
        })
        .catch((err) => {
          // Graceful fallback to WS if running backend predates HTTP permission routes
          if (err instanceof ApiError && err.status === 404) {
            if (wsRef.current?.send({ type: 'permission_response', sessionId, requestId, outcome, optionId })) {
              clearLocalPermission();
              wsRef.current?.probeOrReconnect();
              return;
            }
          }
          wsRef.current?.probeOrReconnect();
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录');
          } else {
            showError(err instanceof Error ? err.message : '权限响应发送失败，请重试');
          }
        });
    },
    [showError]
  );

  const respondElicitation = useCallback(
    (
      sessionId: string,
      requestId: string,
      action: 'accept' | 'decline' | 'cancel',
      content?: Record<string, unknown>
    ) => {
      const clearLocalElicitation = () => {
        setGlobalElicitations((prev) => prev.filter((e) => e.requestId !== requestId));
        setActiveSession((prev) =>
          prev && prev.sessionId === sessionId
            ? {
                ...prev,
                pendingElicitations: (prev.pendingElicitations || []).filter((e) => e.requestId !== requestId),
              }
            : prev
        );
      };
      void api
        .respondElicitation(sessionId, requestId, action, content)
        .then(() => {
          clearLocalElicitation();
          wsRef.current?.probeOrReconnect();
        })
        .catch((err) => {
          // Graceful fallback to WS if running backend predates HTTP elicitation routes
          if (err instanceof ApiError && err.status === 404) {
            if (wsRef.current?.send({ type: 'elicitation_response', sessionId, requestId, action, content })) {
              clearLocalElicitation();
              wsRef.current?.probeOrReconnect();
              return;
            }
          }
          wsRef.current?.probeOrReconnect();
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录');
          } else {
            showError(err instanceof Error ? err.message : '回答提交失败，请重试');
          }
        });
    },
    [showError]
  );

  const ensureSideSession = useCallback(async (): Promise<SessionSnapshot | null> => {
    const parentId = activeSessionIdRef.current;
    if (!parentId) {
      showError('请先打开主会话再使用 /btw');
      return null;
    }
    if (sideSessionRef.current) return sideSessionRef.current;
    if (pendingSideChatRef.current) return pendingSideChatRef.current;
    const requestId = ++sideChatRequestIdRef.current;
    setSideSessionLoading(true);
    const request = api.createSideChat(parentId, sideDraftPrefsRef.current).then((snap) => {
      if (requestId !== sideChatRequestIdRef.current) return null;
      sideSessionIdRef.current = snap.sessionId;
      sideSessionRef.current = snap;
      setSideSession(snap);
      wsRef.current?.send({
        type: 'subscribe', sessionId: snap.sessionId, skipSnapshot: true, messageLimit: getAdaptiveMessageLimit(),
      });
      return snap;
    }).catch((err) => {
      if (requestId === sideChatRequestIdRef.current) {
        showError(err instanceof Error ? err.message : '启动侧聊失败');
      }
      return null;
    }).finally(() => {
      if (requestId !== sideChatRequestIdRef.current) return;
      pendingSideChatRef.current = null;
      setSideSessionLoading(false);
    });
    pendingSideChatRef.current = request;
    return request;
  }, [showError]);

  const sendSidePrompt = useCallback(
    async (text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const snap = await ensureSideSession();
      if (!snap) return false;
      const clientMessageId = `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        const ack = await api.sendPrompt(snap.sessionId, {
          text: trimmed,
          cwd: snap.cwd,
          clientMessageId,
        });
        const running = versionTrackerRef.current.shouldApplyPromptAck(snap.sessionId, ack.stateVersion, ack.bootId);
        setSideSession((prev) => {
          if (!prev || prev.sessionId !== snap.sessionId) return prev;
          const next = {
            ...applyDeltaToSnapshot(prev, { kind: 'message_append', message: ack.message }),
            isRunning: running || prev.isRunning,
          };
          sideSessionRef.current = next;
          return next;
        });
        return true;
      } catch (err) {
        showError(err instanceof Error ? err.message : '侧聊发送失败');
        return false;
      }
    },
    [ensureSideSession, showError]
  );

  const cancelSideTurn = useCallback(() => {
    const sid = sideSessionIdRef.current;
    if (!sid) return;
    void api.cancelTurn(sid).catch(() => {
      wsRef.current?.send({ type: 'cancel', sessionId: sid });
    });
  }, []);

  const setSideConfigOption = useCallback(
    (configId: string, value: string) => {
      if (configId === 'model') {
        sideDraftPrefsRef.current = { ...sideDraftPrefsRef.current, model: value };
      } else if (configId === 'thought_level') {
        sideDraftPrefsRef.current = { ...sideDraftPrefsRef.current, thoughtLevel: value };
      }
      const sid = sideSessionIdRef.current;
      if (!sid) return;
      wsRef.current?.send({ type: 'set_config', sessionId: sid, configId, value });
      setSideSession((prev) => {
        if (!prev) return prev;
        const next = {
          ...prev,
          configOptions: prev.configOptions.map((opt) =>
            opt.id === configId ? { ...opt, currentValue: value } : opt
          ),
        };
        sideSessionRef.current = next;
        return next;
      });
    },
    []
  );

  const addWorkspace = useCallback(
    async (targetPath: string) => {
      const res = await api.addWorkspace(targetPath);
      setStatus((prev) => (prev ? { ...prev, workspaces: res.workspaces } : prev));
      setSelectedWorkspaceSync(res.workspace.path);
      return res.workspace;
    },
    [setSelectedWorkspaceSync]
  );

  const removeWorkspace = useCallback(
    async (targetPath: string) => {
      const res = await api.removeWorkspace(targetPath);
      setStatus((prev) => (prev ? { ...prev, workspaces: res.workspaces } : prev));
      if (selectedWorkspaceRef.current === targetPath) {
        const next = res.workspaces.find((w) => w.exists)?.path || res.workspaces[0]?.path || '';
        setSelectedWorkspaceSync(next);
      }
      return res.workspaces;
    },
    [setSelectedWorkspaceSync]
  );

  return {
    authChecked,
    authenticated,
    login,
    logout,
    status,
    refreshStatus,
    usage,
    usageUpdatedAtMs,
    usageLoading,
    refreshUsage,
    selectedWorkspace,
    setSelectedWorkspace: setSelectedWorkspaceSync,
    addWorkspace,
    removeWorkspace,
    showAllWorkspacesSessions,
    setShowAllWorkspacesSessions: setShowAllWorkspacesSessionsSync,
    sessions,
    sessionsLoading,
    refreshSessions,
    activeSession,
    sideSession,
    sideSessionLoading,
    sendSidePrompt,
    cancelSideTurn,
    resetSideChat,
    setSideConfigOption,
    sessionLoading,
    loadingOlderMessages,
    loadOlderMessages,
    compacting: compacting || Boolean(activeSession?.isCompacting),
    compactSession,
    forkSession,
    clockOffsetMs,
    draftConfigOptions,
    draftModes,
    draftCommands: WEBUI_BRIDGED_COMMANDS,
    startDraftSession,
    openSession,
    syncActiveSession,
    reloadSidebarSession,
    renameSession,
    deleteSession,
    sendPrompt,
    cancelTurn,
    setConfigOption,
    setMode,
    toggleTurbo,
    globalPermissions,
    respondPermission,
    globalElicitations,
    respondElicitation,
    gitStatus,
    refreshGitStatus,
    wsConnected,
    toastError,
    showError,
    dismissError: () => setToastError(null),
    infoModalTab,
    setInfoModalTab,
    soundEnabled,
    setSoundEnabled,
  };
}
