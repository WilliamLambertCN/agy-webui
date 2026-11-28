import { useCallback, useEffect, useRef, useState } from 'react';
import {
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type ChatBlock,
  type GitStatusSummary,
  type ImageAttachment,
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
  | 'help'
  | null;

function applyDeltaToSnapshot(prev: SessionSnapshot, patch: SessionDeltaPatch): SessionSnapshot {
  switch (patch.kind) {
    case 'message_append':
      return {
        ...prev,
        messages: [...prev.messages, patch.message],
      };

    case 'block_text_delta': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex((b) => b.id === patch.blockId);
        if (idx >= 0) {
          const existing = m.blocks[idx];
          if (existing.kind === 'text' || existing.kind === 'thought') {
            const nextBlocks = [...m.blocks];
            nextBlocks[idx] = { ...existing, text: existing.text + patch.delta };
            return { ...m, blocks: nextBlocks };
          }
        }
        const nextBlock: ChatBlock = {
          id: patch.blockId,
          kind: patch.blockKind,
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

    case 'running_state':
      return {
        ...prev,
        isRunning: patch.isRunning,
        lastError: patch.lastError !== undefined ? patch.lastError : prev.lastError,
      };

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

export function useAgyWebUI() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(() => readStoredUsage());
  const [usageLoading, setUsageLoading] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('');
  const [showAllWorkspacesSessions, setShowAllWorkspacesSessions] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [activeSession, setActiveSession] = useState<SessionSnapshot | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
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
  const activeSessionMetaRef = useRef<{ title: string; cwd: string }>({ title: '', cwd: '' });
  const activeSessionConfigRef = useRef<AcpConfigOption[]>([]);
  const openRequestIdRef = useRef(0);
  const soundEnabledRef = useRef(soundEnabled);
  const prevRunningRef = useRef(false);
  const statusDefaultsRef = useRef<{ configOptions: AcpConfigOption[]; modes: AcpModesState | null }>({
    configOptions: [],
    modes: null,
  });
  const draftOverridesRef = useRef<StoredConfigPrefs>({});

  const setActiveSessionSync = useCallback((snap: SessionSnapshot | null) => {
    activeSessionIdRef.current = snap?.sessionId || null;
    activeSessionMetaRef.current = snap ? { title: snap.title, cwd: snap.cwd } : { title: '', cwd: '' };
    activeSessionConfigRef.current = snap?.configOptions || [];
    setActiveSession(snap);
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

  const refreshGitStatus = useCallback(async (cwd: string) => {
    if (!cwd) {
      setGitStatus(null);
      return;
    }
    try {
      const gs = await api.getGitStatus(cwd);
      setGitStatus(gs);
    } catch {
      setGitStatus(null);
    }
  }, []);

  const refreshSessions = useCallback(
    async (workspace?: string, all = showAllWorkspacesSessions) => {
      setSessionsLoading(true);
      try {
        const res = await api.listSessions(all ? undefined : workspace);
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
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
      } finally {
        setSessionsLoading(false);
      }
    },
    [showAllWorkspacesSessions]
  );

  const refreshUsage = useCallback(async (force = false) => {
    setUsageLoading(true);
    try {
      const u = await api.getUsage(force);
      setUsage(u);
    } catch {
      // keep previous cached value
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const refreshBootstrap = useCallback(async () => {
    const st = await api.getStatus();
    setStatus(st);
    statusDefaultsRef.current = {
      configOptions: st.defaultConfigOptions || [],
      modes: st.defaultModes || null,
    };
    if (st.cachedUsage) {
      setUsage((curr) => pickNewerUsage(curr, st.cachedUsage || null));
    }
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
    setSelectedWorkspace((curr) => (curr && st.workspaces.some((w) => w.path === curr) ? curr : defaultWs));

    // Restore active session across browser refresh if hash #s=<id> is present (lightweight load, no ACP recycle)
    const hashSid = readSessionIdFromHash();
    if (hashSid && !activeSessionIdRef.current) {
      const reqId = ++openRequestIdRef.current;
      setSessionLoading(true);
      try {
        const snap = await api.loadSession(hashSid, undefined, false, readSessionConfigPrefs(hashSid));
        if (openRequestIdRef.current !== reqId) return;
        setActiveSessionSync(snap);
        prevRunningRef.current = snap.isRunning;
        const workspaceChanged = Boolean(snap.cwd && snap.cwd !== defaultWs);
        if (snap.cwd) setSelectedWorkspace(snap.cwd);
        wsRef.current?.send({ type: 'subscribe', sessionId: snap.sessionId, skipSnapshot: true });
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
  }, [refreshGitStatus, setActiveSessionSync]);

  // Initial auth check
  useEffect(() => {
    void api
      .checkAuth()
      .then((res) => {
        setAuthenticated(res.authenticated);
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
          setStatus((prev) =>
            prev ? { ...prev, acpConnected: msg.connected, agyVersion: msg.version || prev.agyVersion } : prev
          );
          if (msg.error) showError(msg.error);
          break;
        case 'quota_updated':
          setUsage(msg.usage);
          break;
        case 'session_snapshot':
          if (msg.snapshot.sessionId === activeSessionIdRef.current) {
            setActiveSessionSync(msg.snapshot);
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
          setGlobalPermissions((prev) => {
            const others = prev.filter((p) => p.sessionId !== msg.snapshot.sessionId);
            return [...others, ...msg.snapshot.pendingPermissions];
          });
          setGlobalElicitations((prev) => {
            const others = prev.filter((e) => e.sessionId !== msg.snapshot.sessionId);
            return [...others, ...(msg.snapshot.pendingElicitations || [])];
          });
          break;
        case 'session_delta': {
          const isCurrent = msg.sessionId === activeSessionIdRef.current;
          if (isCurrent) {
            if (msg.patch.kind === 'metadata_update' && msg.patch.title) {
              activeSessionMetaRef.current = { ...activeSessionMetaRef.current, title: msg.patch.title };
            }
            const turnJustFinished =
              msg.patch.kind === 'running_state' && prevRunningRef.current && !msg.patch.isRunning;
            if (msg.patch.kind === 'running_state') {
              prevRunningRef.current = msg.patch.isRunning;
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
        if (connected && activeSessionIdRef.current) {
          // Auto-resubscribe on mobile wake/reconnect to recover buffered stream, pending approvals, & session prefs
          client.send({
            type: 'subscribe',
            sessionId: activeSessionIdRef.current,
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

    // Also re-sync snapshot immediately when mobile tab returns to foreground
    const onVisibility = () => {
      if (!document.hidden && activeSessionIdRef.current) {
        client.send({
          type: 'subscribe',
          sessionId: activeSessionIdRef.current,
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
  }, [authenticated, refreshBootstrap, refreshGitStatus, setActiveSessionSync, showError]);

  // Reload sessions + git status whenever workspace or filter changes
  useEffect(() => {
    if (!authenticated || !selectedWorkspace) return;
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
    setAuthenticated(true);
  }, []);

  const logout = useCallback(async () => {
    openRequestIdRef.current += 1;
    try {
      await api.logout();
    } catch {
      // ignore network error on logout
    }
    setAuthenticated(false);
    setActiveSessionSync(null);
    setStatus(null);
    setUsage(null);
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
    writeSessionIdToHash(null);
  }, [setActiveSessionSync]);

  /**
   * Enters a local draft session without calling ACP `session/new` yet,
   * preventing empty/zombie sessions from piling up until the first message is actually sent.
   */
  const startDraftSession = useCallback(() => {
    openRequestIdRef.current += 1;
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
  }, [setActiveSessionSync]);

  const openSession = useCallback(
    async (sessionId: string, cwd?: string, forceReload = false) => {
      const reqId = ++openRequestIdRef.current;
      setSessionLoading(true);
      try {
        const prevId = activeSessionIdRef.current;
        if (prevId && prevId !== sessionId) {
          wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
        }
        const snap = await api.loadSession(sessionId, cwd, forceReload, readSessionConfigPrefs(sessionId));
        if (openRequestIdRef.current !== reqId) return;
        setActiveSessionSync(snap);
        prevRunningRef.current = snap.isRunning;
        writeSessionIdToHash(snap.sessionId);
        const workspaceChanged = Boolean(snap.cwd && snap.cwd !== selectedWorkspace);
        if (workspaceChanged) {
          setSelectedWorkspace(snap.cwd);
        }
        wsRef.current?.send({ type: 'subscribe', sessionId: snap.sessionId, skipSnapshot: true });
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
    [selectedWorkspace, refreshGitStatus, setActiveSessionSync, showError]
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

  const sendPrompt = useCallback(
    async (text: string, images: ImageAttachment[] = []): Promise<boolean> => {
      const trimmed = text.trim();
      // Intercept WebUI bridged slash commands directly
      if (trimmed.startsWith('/') && images.length === 0) {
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
          help: 'help',
        };
        if (firstToken in modalMap) {
          setInfoModalTab(modalMap[firstToken]);
          return true;
        }
      }

      let sid = activeSessionIdRef.current;
      if (!sid) {
        if (!selectedWorkspace) {
          showError('请先选择一个工作空间');
          return false;
        }
        const modelOpt = draftConfigOptions.find((o) => o.id === 'model' || o.category === 'model');
        const thoughtOpt = draftConfigOptions.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level'
        );
        try {
          const snap = await api.createSession(selectedWorkspace, {
            model: modelOpt?.currentValue,
            thoughtLevel: thoughtOpt?.currentValue,
            mode: draftModes?.currentModeId,
          });
          if (draftOverridesRef.current.model || draftOverridesRef.current.thoughtLevel) {
            writeSessionConfigPrefs(snap.sessionId, draftOverridesRef.current);
          }
          draftOverridesRef.current = {};
          if (statusDefaultsRef.current.configOptions.length > 0) {
            setDraftConfigOptions(statusDefaultsRef.current.configOptions);
          }
          if (statusDefaultsRef.current.modes) {
            setDraftModes(statusDefaultsRef.current.modes);
          }
          setActiveSessionSync(snap);
          writeSessionIdToHash(snap.sessionId);
          sid = snap.sessionId;
          wsRef.current?.send({ type: 'subscribe', sessionId: sid, skipSnapshot: true });
          void refreshSessions(selectedWorkspace, showAllWorkspacesSessions);
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
          return false;
        }
      }

      const sent = wsRef.current?.send({ type: 'prompt', sessionId: sid, text, images });
      if (!sent) {
        showError('WebSocket 尚未连接，正在重连，请稍后再试');
        return false;
      }
      // Pin the session's active model & thought_level on first sent prompt so future settings.json
      // default changes don't retroactively overwrite a session you already conversed in.
      const existingSaved = readSessionConfigPrefs(sid);
      if ((!existingSaved.model || !existingSaved.thoughtLevel) && activeSessionConfigRef.current.length > 0) {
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
      showAllWorkspacesSessions,
      refreshSessions,
      setActiveSessionSync,
      showError,
    ]
  );

  const cancelTurn = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    wsRef.current?.send({ type: 'cancel', sessionId: sid });
  }, []);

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

  const respondPermission = useCallback(
    (sessionId: string, requestId: string, outcome: 'selected' | 'cancelled', optionId?: string) => {
      wsRef.current?.send({
        type: 'permission_response',
        sessionId,
        requestId,
        outcome,
        optionId,
      });
    },
    []
  );

  const respondElicitation = useCallback(
    (
      sessionId: string,
      requestId: string,
      action: 'accept' | 'decline' | 'cancel',
      content?: Record<string, unknown>
    ) => {
      wsRef.current?.send({
        type: 'elicitation_response',
        sessionId,
        requestId,
        action,
        content,
      });
    },
    []
  );

  return {
    authChecked,
    authenticated,
    login,
    logout,
    status,
    usage,
    usageLoading,
    refreshUsage,
    selectedWorkspace,
    setSelectedWorkspace,
    showAllWorkspacesSessions,
    setShowAllWorkspacesSessions,
    sessions,
    sessionsLoading,
    refreshSessions,
    activeSession,
    sessionLoading,
    draftConfigOptions,
    draftModes,
    draftCommands: WEBUI_BRIDGED_COMMANDS,
    startDraftSession,
    openSession,
    syncActiveSession,
    sendPrompt,
    cancelTurn,
    setConfigOption,
    setMode,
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
