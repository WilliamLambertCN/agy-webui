import crypto from 'node:crypto';
import path from 'node:path';
import type { WebSocket } from 'ws';
import {
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type AcpSlashCommand,
  type ChatBlock,
  type ChatMessage,
  type ContextUsage,
  type ImageAttachment,
  type PendingElicitation,
  type PendingPermission,
  type PermissionOption,
  type PlanEntry,
  type ServerWsMessage,
  type SessionDeltaPatch,
  type SessionSnapshot,
  type SessionSummary,
  type ToolCallItem,
} from '../shared/protocol.js';
import type { AcpClient, AcpServerRequestEvent } from './acp-client.js';
import { extractSettingsModelPrefs } from './cli-bridge.js';
import { normalizeWorkspacePath, readAgySettingsFile, toNativePath } from './config.js';
import {
  evaluateCliPermission,
  extractCliPermissionRules,
  mapApprovalModeToAcpModeId,
} from './permission-policy.js';
import type { WorkspaceService } from './workspace-service.js';

export { WEBUI_BRIDGED_COMMANDS };

const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;

function clampString(val: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (val.length <= limit) return val;
  return `${val.slice(0, limit)}\n... [truncated ${val.length - limit} chars]`;
}

export function clampToolOutput(raw: unknown, depth = 0): unknown {
  if (typeof raw === 'string') {
    return clampString(raw);
  }
  if (depth >= 4 || raw === null || typeof raw !== 'object') {
    return raw;
  }
  if (Array.isArray(raw)) {
    const clampedArr = raw.map((item) => clampToolOutput(item, depth + 1));
    if (depth === 0) {
      try {
        const serialized = JSON.stringify(clampedArr);
        if (serialized.length > MAX_TOOL_OUTPUT_CHARS * 2) {
          return clampString(serialized);
        }
      } catch {
        // ignore serialization error
      }
    }
    return clampedArr;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = clampToolOutput(v, depth + 1);
  }
  if (depth === 0) {
    try {
      const serialized = JSON.stringify(out);
      if (serialized.length > MAX_TOOL_OUTPUT_CHARS * 2) {
        return clampString(serialized);
      }
    } catch {
      // ignore serialization error
    }
  }
  return out;
}

function clampToolContent(raw: unknown): ToolCallItem['content'] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as NonNullable<ToolCallItem['content']>).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    if (typeof copy.text === 'string') {
      copy.text = clampString(copy.text);
    }
    if (typeof copy.oldText === 'string') {
      copy.oldText = clampString(copy.oldText);
    }
    if (typeof copy.newText === 'string') {
      copy.newText = clampString(copy.newText);
    }
    if (copy.content && typeof copy.content.text === 'string') {
      copy.content = {
        ...copy.content,
        text: clampString(copy.content.text),
      };
    }
    return copy;
  });
}

interface PendingPermissionEntry {
  permission: PendingPermission;
  respond: (result: unknown) => void;
}

interface PendingElicitationEntry {
  elicitation: PendingElicitation;
  respond: (result: unknown) => void;
}

export interface ManagedSessionState {
  sessionId: string;
  cwd: string;
  title: string;
  isRunning: boolean;
  activePromptCount: number;
  isReplaying: boolean;
  silentRehydrate: boolean;
  pendingLocalPromptTexts: string[];
  lastActiveAt: number;
  usage: ContextUsage | null;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  acpCommands: AcpSlashCommand[];
  messages: ChatMessage[];
  pendingPermissions: Map<string, PendingPermissionEntry>;
  pendingElicitations: Map<string, PendingElicitationEntry>;
  subscribers: Set<WebSocket>;
  lastError: string | null;
}

export interface SessionManagerOptions {
  initialMetaWaitMs?: number;
  maxIdleSessions?: number;
  agySettingsPath?: string;
  applyCliPermissions?: boolean;
  onTurnFinished?: (sessionId: string) => void;
}

export interface PreferredSessionConfig {
  model?: string;
  thoughtLevel?: string;
}

export function mergeSlashCommands(acpCommands: AcpSlashCommand[]): AcpSlashCommand[] {
  const seen = new Set<string>();
  const out: AcpSlashCommand[] = [];
  for (const cmd of acpCommands) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  for (const cmd of WEBUI_BRIDGED_COMMANDS) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  return out;
}

/**
 * Pure reducer applying a single ACP `session/update` payload onto a session state.
 * Returns any delta patches to broadcast to live subscribers.
 */
export function applyAcpSessionUpdate(
  state: ManagedSessionState,
  update: Record<string, unknown>
): SessionDeltaPatch[] {
  const patches: SessionDeltaPatch[] = [];
  const updateType = String(update.sessionUpdate || '');

  const ensureMessage = (role: 'user' | 'assistant'): ChatMessage => {
    const last = state.messages[state.messages.length - 1];
    if (last && last.role === role) return last;
    const msg: ChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      role,
      timestamp: new Date().toISOString(),
      blocks: [],
    };
    state.messages.push(msg);
    patches.push({ kind: 'message_append', message: cloneMessage(msg) });
    return msg;
  };

  const appendTextBlock = (role: 'user' | 'assistant', blockKind: 'text' | 'thought', text: string) => {
    if (!text) return;
    const msg = ensureMessage(role);
    const lastBlock = msg.blocks[msg.blocks.length - 1];
    if (lastBlock && lastBlock.kind === blockKind) {
      lastBlock.text += text;
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId: lastBlock.id,
        blockKind,
        delta: text,
      });
    } else {
      const blockId = `blk_${crypto.randomBytes(5).toString('hex')}`;
      const block: ChatBlock = { id: blockId, kind: blockKind, text };
      msg.blocks.push(block);
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId,
        blockKind,
        delta: text,
      });
    }
  };

  if (updateType === 'user_message_chunk') {
    const content = update.content as { type?: string; text?: string; data?: string; mimeType?: string } | undefined;
    if (content?.type === 'text' && typeof content.text === 'string') {
      // Avoid duplicating prompts we already appended locally during a live prompt turn (supports steering queue)
      if (!state.isReplaying && state.pendingLocalPromptTexts.length > 0) {
        const incomingTrimmed = content.text.trim();
        const matchIdx = state.pendingLocalPromptTexts.findIndex((t) => t === incomingTrimmed);
        if (matchIdx !== -1) {
          state.pendingLocalPromptTexts.splice(matchIdx, 1);
          return patches;
        }
      }
      appendTextBlock('user', 'text', content.text);
    } else if (content?.type === 'image' && typeof content.data === 'string' && !state.isReplaying) {
      // Live images were already appended locally
      return patches;
    } else if (content?.type === 'image' && typeof content.data === 'string') {
      const msg = ensureMessage('user');
      msg.blocks.push({
        id: `blk_${crypto.randomBytes(5).toString('hex')}`,
        kind: 'image',
        mimeType: content.mimeType || 'image/png',
        data: content.data,
      });
    }
    return patches;
  }

  if (updateType === 'agent_thought_chunk') {
    const content = update.content as { type?: string; text?: string } | undefined;
    if (typeof content?.text === 'string') {
      appendTextBlock('assistant', 'thought', content.text);
    }
    return patches;
  }

  if (updateType === 'agent_message_chunk') {
    const content = update.content as { type?: string; text?: string } | undefined;
    if (typeof content?.text === 'string') {
      appendTextBlock('assistant', 'text', content.text);
    }
    return patches;
  }

  if (updateType === 'tool_call' || updateType === 'tool_call_update') {
    const toolCallId = String(update.toolCallId || `tool_${crypto.randomBytes(4).toString('hex')}`);

    // Search backwards across all assistant messages so tool_call_update after a mid-turn user steering message
    // updates the original tool block in place instead of spawning a duplicate stub block.
    let targetMsg: ChatMessage | undefined;
    let existingBlock: Extract<ChatBlock, { kind: 'tool' }> | undefined;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const candidate = state.messages[i];
      if (candidate.role !== 'assistant') continue;
      const found = candidate.blocks.find(
        (b): b is Extract<ChatBlock, { kind: 'tool' }> => b.kind === 'tool' && b.tool.toolCallId === toolCallId
      );
      if (found) {
        targetMsg = candidate;
        existingBlock = found;
        break;
      }
    }

    const incoming: Partial<ToolCallItem> = {
      toolCallId,
      name: typeof update.name === 'string' ? update.name : undefined,
      title: typeof update.title === 'string' ? update.title : undefined,
      kind: typeof update.kind === 'string' ? update.kind : undefined,
      status: typeof update.status === 'string' ? update.status : undefined,
      rawInput: update.rawInput !== undefined ? update.rawInput : update.args,
      rawOutput: clampToolOutput(update.rawOutput),
      content: clampToolContent(update.content),
      locations: Array.isArray(update.locations) ? (update.locations as ToolCallItem['locations']) : undefined,
    };

    if (existingBlock && targetMsg) {
      const prev = existingBlock.tool;
      const merged: ToolCallItem = {
        toolCallId,
        name: incoming.name || prev.name,
        title: incoming.title || prev.title,
        kind: incoming.kind || prev.kind,
        status: incoming.status || prev.status,
        rawInput: incoming.rawInput !== undefined ? incoming.rawInput : prev.rawInput,
        rawOutput: incoming.rawOutput !== undefined ? incoming.rawOutput : prev.rawOutput,
        content: incoming.content !== undefined ? incoming.content : prev.content,
        locations: incoming.locations !== undefined ? incoming.locations : prev.locations,
      };
      existingBlock.tool = merged;
      patches.push({ kind: 'tool_upsert', messageId: targetMsg.id, tool: merged });
    } else {
      const msg = ensureMessage('assistant');
      const tool: ToolCallItem = {
        toolCallId,
        name: incoming.name || incoming.kind || 'tool',
        title: incoming.title || incoming.name || 'Tool call',
        kind: incoming.kind,
        status: incoming.status || 'in_progress',
        rawInput: incoming.rawInput,
        rawOutput: incoming.rawOutput,
        content: incoming.content,
        locations: incoming.locations,
      };
      msg.blocks.push({ id: `blk_${toolCallId}`, kind: 'tool', tool });
      patches.push({ kind: 'tool_upsert', messageId: msg.id, tool });
    }
    return patches;
  }

  if (updateType === 'plan') {
    const entries = Array.isArray(update.entries)
      ? (update.entries as Array<{ content?: string; status?: string; priority?: string }>).map(
          (e): PlanEntry => ({
            content: String(e.content || ''),
            status: String(e.status || 'pending'),
            priority: e.priority ? String(e.priority) : undefined,
          })
        )
      : [];
    const msg = ensureMessage('assistant');
    const existing = msg.blocks.find((b): b is Extract<ChatBlock, { kind: 'plan' }> => b.kind === 'plan');
    if (existing) {
      existing.entries = entries;
    } else {
      msg.blocks.push({ id: `blk_plan_${crypto.randomBytes(4).toString('hex')}`, kind: 'plan', entries });
    }
    patches.push({ kind: 'plan_update', messageId: msg.id, entries });
    return patches;
  }

  if (updateType === 'usage_update') {
    const used = Number(update.used) || 0;
    const size = Number(update.size) || 0;
    const percentage = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
    state.usage = { used, size, percentage };
    patches.push({ kind: 'usage_update', usage: state.usage });
    return patches;
  }

  if (updateType === 'available_commands_update') {
    const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
    state.acpCommands = rawCmds
      .filter((c): c is { name: string; description?: string } => Boolean(c && typeof (c as { name?: unknown }).name === 'string'))
      .map((c) => ({
        name: c.name,
        description: String(c.description || ''),
        source: 'acp' as const,
      }));
    patches.push({ kind: 'metadata_update', availableCommands: mergeSlashCommands(state.acpCommands) });
    return patches;
  }

  if (updateType === 'session_info_update') {
    if (typeof update.title === 'string' && update.title.trim()) {
      state.title = update.title.trim();
      patches.push({ kind: 'metadata_update', title: state.title });
    }
    return patches;
  }

  if (updateType === 'current_mode_update') {
    if (typeof update.currentModeId === 'string') {
      state.modes = state.modes
        ? { ...state.modes, currentModeId: update.currentModeId }
        : { currentModeId: update.currentModeId, availableModes: [] };
      patches.push({ kind: 'metadata_update', modes: state.modes });
    }
    return patches;
  }

  if (updateType === 'config_option_update') {
    if (Array.isArray(update.configOptions)) {
      state.configOptions = normalizeConfigOptions(update.configOptions);
      patches.push({ kind: 'metadata_update', configOptions: state.configOptions });
    }
    return patches;
  }

  return patches;
}

export class SessionManager {
  private readonly acp: AcpClient;
  private readonly workspaces: WorkspaceService;
  private readonly initialMetaWaitMs: number;
  private readonly maxIdleSessions: number;
  private readonly agySettingsPath?: string;
  private readonly applyCliPermissions: boolean;
  private readonly onTurnFinished?: (sessionId: string) => void;
  private readonly sessions = new Map<string, ManagedSessionState>();
  private readonly loadedInCurrentAcp = new Set<string>();
  private readonly loadingPromises = new Map<string, Promise<SessionSnapshot>>();
  private readonly rehydratePromises = new Map<string, Promise<void>>();
  private readonly alignPromises = new Map<string, Promise<void>>();
  private readonly knownTitles = new Map<string, string>();
  private readonly sessionPreferredConfig = new Map<string, PreferredSessionConfig>();
  private lastKnownConfigOptions: AcpConfigOption[] | null = null;
  private lastKnownModes: AcpModesState | null = null;
  private inFlightRawList: Promise<Array<{ sessionId?: string; cwd?: string; title?: string; updatedAt?: string }>> | null = null;
  private readonly allSockets = new Set<WebSocket>();

  constructor(acp: AcpClient, workspaces: WorkspaceService, options: SessionManagerOptions = {}) {
    this.acp = acp;
    this.workspaces = workspaces;
    this.initialMetaWaitMs = options.initialMetaWaitMs ?? 600;
    this.maxIdleSessions = options.maxIdleSessions ?? 15;
    this.agySettingsPath = options.agySettingsPath;
    this.applyCliPermissions = options.applyCliPermissions ?? Boolean(options.agySettingsPath);
    this.onTurnFinished = options.onTurnFinished;

    this.acp.on('notification', (evt: { method: string; params: Record<string, unknown> }) => {
      if (evt.method === 'session/update') {
        this.handleSessionUpdate(evt.params);
      }
    });

    this.acp.on('serverRequest', (evt: AcpServerRequestEvent) => {
      this.handleServerRequest(evt);
    });

    this.acp.on('status', (status: { connected: boolean; version: string; error?: string }) => {
      this.broadcastGlobal({
        type: 'acp_status',
        connected: status.connected,
        version: status.version,
        error: status.error,
      });
      if (!status.connected) {
        this.loadedInCurrentAcp.clear();
        for (const s of this.sessions.values()) {
          if (s.isRunning) {
            s.isRunning = false;
            s.activePromptCount = 0;
            s.lastError = status.error || 'ACP process disconnected';
            this.broadcastSession(s, {
              type: 'session_delta',
              sessionId: s.sessionId,
              patch: { kind: 'running_state', isRunning: false, lastError: s.lastError },
            });
          }
          for (const [reqId] of s.pendingPermissions) {
            s.pendingPermissions.delete(reqId);
            this.broadcastGlobal({ type: 'permission_resolved', sessionId: s.sessionId, requestId: reqId });
          }
          for (const [reqId] of s.pendingElicitations) {
            s.pendingElicitations.delete(reqId);
            this.broadcastGlobal({ type: 'elicitation_resolved', sessionId: s.sessionId, requestId: reqId });
          }
        }
      }
    });
  }

  registerSocket(ws: WebSocket): void {
    this.allSockets.add(ws);
    ws.on('close', () => {
      this.allSockets.delete(ws);
      for (const s of this.sessions.values()) {
        s.subscribers.delete(ws);
      }
    });
  }

  async listSessions(workspaceFilter?: string, includeUntrusted = false): Promise<SessionSummary[]> {
    const trustedList = this.workspaces.listTrusted();
    const trustedMap = new Map(trustedList.map((w) => [w.normalizedPath, w]));
    const filterNorm = workspaceFilter ? normalizeWorkspacePath(workspaceFilter) : null;

    if (!this.inFlightRawList) {
      this.inFlightRawList = this.acp
        .request<{
          sessions?: Array<{ sessionId?: string; cwd?: string; title?: string; updatedAt?: string }>;
        }>('session/list', {})
        .then((r) => r?.sessions || [])
        .finally(() => {
          this.inFlightRawList = null;
        });
    }
    const rawSessions = await this.inFlightRawList;

    const results: SessionSummary[] = [];
    for (const item of rawSessions) {
      const sessionId = item.sessionId;
      if (!sessionId) continue;
      const rawCwd = item.cwd || '';
      const nativeCwd = rawCwd ? toNativePath(rawCwd) : '';
      const normCwd = nativeCwd ? normalizeWorkspacePath(nativeCwd) : '';
      const ws = normCwd ? trustedMap.get(normCwd) : undefined;
      const isTrustedWorkspace = Boolean(ws);

      if (!includeUntrusted && !isTrustedWorkspace) continue;
      if (filterNorm && normCwd !== filterNorm) continue;

      const active = this.sessions.get(sessionId);
      const acpTitle = typeof item.title === 'string' ? item.title.trim() : '';
      if (acpTitle) {
        this.knownTitles.set(sessionId, acpTitle);
        if (active && active.title !== acpTitle) {
          active.title = acpTitle;
          this.broadcastSession(active, {
            type: 'session_delta',
            sessionId,
            patch: { kind: 'metadata_update', title: acpTitle },
          });
        }
      }
      const resolvedTitle = acpTitle || active?.title || 'Untitled session';
      results.push({
        sessionId,
        cwd: ws?.path || nativeCwd,
        normalizedCwd: normCwd,
        workspaceName: ws?.name || (nativeCwd ? path.basename(nativeCwd) : 'Unknown'),
        title: resolvedTitle,
        updatedAt: item.updatedAt || '',
        isTrustedWorkspace,
        isRunning: active?.isRunning || false,
        pendingPermissionCount: active?.pendingPermissions.size || 0,
        pendingElicitationCount: active?.pendingElicitations.size || 0,
      });
    }

    return results;
  }

  /**
   * Returns the learned ACP option catalog with default selections aligned to CLI `settings.json`
   * (never polluted by another individual session's overrides), used to initialize new draft sessions.
   */
  getLearnedDefaults(): {
    configOptions: AcpConfigOption[] | null;
    modes: AcpModesState | null;
  } {
    const settings = this.agySettingsPath ? readAgySettingsFile(this.agySettingsPath) : {};

    let configOptions: AcpConfigOption[] | null = null;
    if (this.lastKnownConfigOptions && this.lastKnownConfigOptions.length > 0) {
      const modelOpt = this.lastKnownConfigOptions.find((o) => o.id === 'model' || o.category === 'model');
      const settingsPrefs = extractSettingsModelPrefs(settings, modelOpt?.options);
      configOptions = this.lastKnownConfigOptions.map((opt) => {
        if ((opt.id === 'model' || opt.category === 'model') && settingsPrefs.model) {
          if (opt.options.some((c) => c.value === settingsPrefs.model)) {
            return { ...opt, currentValue: settingsPrefs.model };
          }
        }
        if ((opt.id === 'thought_level' || opt.category === 'thought_level') && settingsPrefs.thoughtLevel) {
          if (opt.options.some((c) => c.value === settingsPrefs.thoughtLevel)) {
            return { ...opt, currentValue: settingsPrefs.thoughtLevel };
          }
        }
        return { ...opt };
      });
    }

    let modes: AcpModesState | null = null;
    if (this.lastKnownModes) {
      const targetMode = mapApprovalModeToAcpModeId(settings.approvalMode) || 'default';
      const hasTarget = this.lastKnownModes.availableModes.some((m) => m.id === targetMode);
      modes = {
        ...this.lastKnownModes,
        currentModeId: hasTarget ? targetMode : this.lastKnownModes.currentModeId,
      };
    }

    return { configOptions, modes };
  }

  private recordSessionPref(sessionId: string, patch: PreferredSessionConfig): void {
    const existing = this.sessionPreferredConfig.get(sessionId) || {};
    const merged: PreferredSessionConfig = {
      model: patch.model !== undefined ? patch.model : existing.model,
      thoughtLevel: patch.thoughtLevel !== undefined ? patch.thoughtLevel : existing.thoughtLevel,
    };
    if (!merged.model && !merged.thoughtLevel) return;
    // Refresh insertion order for bounded LRU eviction
    this.sessionPreferredConfig.delete(sessionId);
    this.sessionPreferredConfig.set(sessionId, merged);
    if (this.sessionPreferredConfig.size > 500) {
      const oldestKey = this.sessionPreferredConfig.keys().next().value;
      if (oldestKey) this.sessionPreferredConfig.delete(oldestKey);
    }
  }

  async createSession(
    rawCwd: string,
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string }
  ): Promise<SessionSnapshot> {
    const ws = this.workspaces.assertTrusted(rawCwd);
    const resp = await this.acp.request<{
      sessionId: string;
      modes?: AcpModesState;
      configOptions?: unknown[];
    }>('session/new', {
      cwd: ws.path,
      mcpServers: [],
    });

    const sessionId = resp.sessionId;
    const existing = this.sessions.get(sessionId);
    const state = existing || this.createEmptyState(sessionId, ws.path);
    state.cwd = ws.path;
    state.modes = resp.modes || state.modes;
    state.configOptions = normalizeConfigOptions(resp.configOptions);
    if (state.configOptions.length > 0 && !this.lastKnownConfigOptions) {
      this.lastKnownConfigOptions = state.configOptions.map((o) => ({ ...o, options: [...o.options] }));
    }
    if (state.modes && !this.lastKnownModes) {
      this.lastKnownModes = { ...state.modes, availableModes: [...state.modes.availableModes] };
    }
    this.loadedInCurrentAcp.add(sessionId);
    state.lastActiveAt = Date.now();
    this.sessions.set(sessionId, state);
    this.evictIdleSessionsIfNeeded(sessionId);

    await this.waitForInitialMeta(state, this.initialMetaWaitMs);

    // Apply user-selected draft preferences (or settings.json defaults) for this new session only
    await this.applyPreferredConfigOptions(
      state,
      { model: initialPrefs?.model, thoughtLevel: initialPrefs?.thoughtLevel },
      true
    );
    if (initialPrefs?.model || initialPrefs?.thoughtLevel) {
      const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
      const t = state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
      this.recordSessionPref(sessionId, {
        model: initialPrefs?.model && m?.currentValue === initialPrefs.model ? m.currentValue : undefined,
        thoughtLevel:
          initialPrefs?.thoughtLevel && t?.currentValue === initialPrefs.thoughtLevel ? t.currentValue : undefined,
      });
    }
    if (initialPrefs?.mode) {
      if (state.modes && state.modes.currentModeId !== initialPrefs.mode) {
        await this.setMode(sessionId, initialPrefs.mode).catch(() => {});
      }
    } else {
      await this.syncSessionModeFromSettings(state);
    }

    return this.buildSnapshot(state);
  }

  private hasAnyActiveWork(excludeSessionId?: string): boolean {
    if (this.rehydratePromises.size > 0) return true;
    for (const id of this.loadingPromises.keys()) {
      if (id !== excludeSessionId) return true;
    }
    for (const s of this.sessions.values()) {
      if (
        s.isRunning ||
        s.pendingPermissions.size > 0 ||
        s.pendingElicitations.size > 0 ||
        (s.sessionId !== excludeSessionId && (s.isReplaying || s.silentRehydrate))
      ) {
        return true;
      }
    }
    return false;
  }

  async loadOrGetSession(
    sessionId: string,
    rawCwd?: string,
    forceReload = false,
    preferredConfig?: PreferredSessionConfig
  ): Promise<SessionSnapshot> {
    // Check single-flight in-flight load FIRST so concurrent callers share the exact same reload/load lifecycle
    const inFlight = this.loadingPromises.get(sessionId);
    if (inFlight) return inFlight;

    const existing = this.sessions.get(sessionId);
    if (existing && !existing.isReplaying) {
      const canReload =
        forceReload &&
        !existing.isRunning &&
        existing.pendingPermissions.size === 0 &&
        existing.pendingElicitations.size === 0;
      if (!canReload) {
        existing.lastActiveAt = Date.now();
        if (!existing.isRunning && existing.configOptions.length > 0) {
          await this.alignCachedSessionConfigSerialized(existing, preferredConfig);
        }
        return this.buildSnapshot(existing);
      }
    }

    const task = this.performLoadOrReload(sessionId, rawCwd, forceReload, preferredConfig).finally(() => {
      if (this.loadingPromises.get(sessionId) === task) {
        this.loadingPromises.delete(sessionId);
      }
    });
    this.loadingPromises.set(sessionId, task);
    return task;
  }

  private async alignCachedSessionConfigSerialized(
    state: ManagedSessionState,
    preferredConfig?: PreferredSessionConfig
  ): Promise<void> {
    const existingTask = this.alignPromises.get(state.sessionId);
    if (existingTask) return existingTask;

    const beforeSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');
    const task = (async () => {
      if (this.loadedInCurrentAcp.has(state.sessionId)) {
        await this.applyPreferredConfigOptions(state, preferredConfig, false);
      } else {
        this.alignConfigOptionsInMemory(state, preferredConfig);
      }
      const afterSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');
      if (afterSig !== beforeSig) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch: { kind: 'metadata_update', configOptions: state.configOptions },
        });
      }
    })().finally(() => {
      if (this.alignPromises.get(state.sessionId) === task) {
        this.alignPromises.delete(state.sessionId);
      }
    });

    this.alignPromises.set(state.sessionId, task);
    return task;
  }

  private async performLoadOrReload(
    sessionId: string,
    rawCwd?: string,
    forceReload = false,
    preferredConfig?: PreferredSessionConfig
  ): Promise<SessionSnapshot> {
    const previousState = this.sessions.get(sessionId);
    let preservedSubscribers: Set<WebSocket> | undefined;
    let preservedPrefs: PreferredSessionConfig | undefined;
    let preservedModeId: string | undefined;
    if (previousState) {
      preservedSubscribers = new Set(previousState.subscribers);
      const prevModel = previousState.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const prevThought = previousState.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      if (prevModel || prevThought) {
        preservedPrefs = { model: prevModel, thoughtLevel: prevThought };
      }
      preservedModeId = previousState.modes?.currentModeId;
    }

    try {
      if (previousState) {
        this.sessions.delete(sessionId);
      }

      // Explicit manual sync (`forceReload=true`): if this session was cached inside the long-lived
      // `agy acp` process and all other sessions are idle, recycle `agy acp` to pick up external CLI turns
      // without losing other idle sessions' WebSocket subscribers (they auto-rehydrate on next action).
      if (forceReload && this.loadedInCurrentAcp.has(sessionId) && !this.hasAnyActiveWork(sessionId)) {
        this.loadedInCurrentAcp.clear();
        await this.acp.recycle();
      } else if (previousState && preservedSubscribers) {
        try {
          await this.acp.request('session/close', { sessionId }, 5_000);
        } catch {
          // Best-effort close before re-loading
        }
      }

      const mergedPreferred: PreferredSessionConfig | undefined =
        preservedPrefs || preferredConfig
          ? {
              model: preservedPrefs?.model || preferredConfig?.model,
              thoughtLevel: preservedPrefs?.thoughtLevel || preferredConfig?.thoughtLevel,
            }
          : undefined;
      return await this.loadSessionFromAcp(
        sessionId,
        rawCwd,
        preservedSubscribers,
        mergedPreferred,
        Boolean(preservedPrefs),
        preservedModeId
      );
    } catch (err) {
      // Unconditionally restore previous healthy in-memory state & subscribers on reload/recycle failure;
      // if ACP was recycled (`loadedInCurrentAcp` cleared), next action will transparently rehydrate it.
      if (previousState && !this.sessions.has(sessionId)) {
        this.sessions.set(sessionId, previousState);
      }
      throw err;
    }
  }

  private async ensureSessionLoadedInAcp(state: ManagedSessionState): Promise<void> {
    if (this.loadedInCurrentAcp.has(state.sessionId)) return;
    const existingRehydrate = this.rehydratePromises.get(state.sessionId);
    if (existingRehydrate) return existingRehydrate;

    const task = (async () => {
      const ws = this.workspaces.assertTrusted(state.cwd);
      const prevModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const prevThought = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const prevModeId = state.modes?.currentModeId;
      state.silentRehydrate = true;
      try {
        const resp = await this.acp.request<{
          sessionId?: string;
          modes?: AcpModesState;
          configOptions?: unknown[];
        }>(
          'session/load',
          {
            sessionId: state.sessionId,
            cwd: ws.path,
            mcpServers: [],
          },
          60_000
        );
        if (resp?.modes) state.modes = resp.modes;
        if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
          state.configOptions = normalizeConfigOptions(resp.configOptions);
        }
        this.loadedInCurrentAcp.add(state.sessionId);

        // Re-apply the session's previous model / thought_level / mode after ACP process rehydrate
        if (prevModel || prevThought) {
          await this.applyPreferredConfigOptions(
            state,
            { model: prevModel, thoughtLevel: prevThought },
            true
          );
        }
        if (
          prevModeId &&
          state.modes &&
          state.modes.currentModeId !== prevModeId &&
          state.modes.availableModes.some((m) => m.id === prevModeId)
        ) {
          try {
            await this.acp.request('session/set_mode', { sessionId: state.sessionId, modeId: prevModeId });
            state.modes = { ...state.modes, currentModeId: prevModeId };
          } catch {
            // Best-effort mode restore
          }
        }
      } finally {
        state.silentRehydrate = false;
      }
    })().finally(() => {
      if (this.rehydratePromises.get(state.sessionId) === task) {
        this.rehydratePromises.delete(state.sessionId);
      }
    });

    this.rehydratePromises.set(state.sessionId, task);
    return task;
  }

  private async loadSessionFromAcp(
    sessionId: string,
    rawCwd?: string,
    preservedSubscribers?: Set<WebSocket>,
    preferredConfig?: PreferredSessionConfig,
    callerTakesPrecedence = false,
    preservedModeId?: string
  ): Promise<SessionSnapshot> {
    let resolvedCwd = rawCwd;
    let knownTitle = this.knownTitles.get(sessionId) || '';
    if (!resolvedCwd || !knownTitle) {
      const all = await this.listSessions(undefined, true);
      const found = all.find((s) => s.sessionId === sessionId);
      if (!found && !resolvedCwd) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (!resolvedCwd && found) resolvedCwd = found.cwd;
      if (found?.title && found.title !== 'Untitled session') {
        knownTitle = found.title;
      }
    }

    const ws = this.workspaces.assertTrusted(resolvedCwd || '');
    const state = this.createEmptyState(sessionId, ws.path);
    state.title = knownTitle;
    if (preservedSubscribers) {
      for (const sub of preservedSubscribers) {
        if (sub.readyState === sub.OPEN) state.subscribers.add(sub);
      }
    }
    state.isReplaying = true;
    state.lastActiveAt = Date.now();
    this.sessions.set(sessionId, state);

    try {
      const resp = await this.acp.request<{
        sessionId?: string;
        modes?: AcpModesState;
        configOptions?: unknown[];
      }>(
        'session/load',
        {
          sessionId,
          cwd: ws.path,
          mcpServers: [],
        },
        60_000
      );

      state.modes = resp?.modes || state.modes;
      if (Array.isArray(resp?.configOptions)) {
        state.configOptions = normalizeConfigOptions(resp.configOptions);
      }
      if (state.configOptions.length > 0 && !this.lastKnownConfigOptions) {
        this.lastKnownConfigOptions = state.configOptions.map((o) => ({ ...o, options: [...o.options] }));
      }
      if (state.modes && !this.lastKnownModes) {
        this.lastKnownModes = { ...state.modes, availableModes: [...state.modes.availableModes] };
      }
      this.loadedInCurrentAcp.add(sessionId);
      state.isReplaying = false;
      state.lastActiveAt = Date.now();
      await this.waitForInitialMeta(state, this.initialMetaWaitMs);
      await this.applyPreferredConfigOptions(state, preferredConfig, callerTakesPrecedence);
      if (
        preservedModeId &&
        state.modes &&
        state.modes.currentModeId !== preservedModeId &&
        state.modes.availableModes.some((m) => m.id === preservedModeId)
      ) {
        await this.setMode(sessionId, preservedModeId).catch(() => {});
      } else {
        await this.syncSessionModeFromSettings(state);
      }
      this.evictIdleSessionsIfNeeded(sessionId);
      const snapshot = this.buildSnapshot(state);
      this.broadcastSession(state, { type: 'session_snapshot', snapshot });
      return snapshot;
    } catch (err) {
      this.sessions.delete(sessionId);
      throw err;
    }
  }

  private evictIdleSessionsIfNeeded(keepSessionId?: string): void {
    if (this.sessions.size <= this.maxIdleSessions) return;
    const candidates = Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.sessionId !== keepSessionId &&
          !s.isRunning &&
          !s.isReplaying &&
          s.pendingPermissions.size === 0 &&
          s.pendingElicitations.size === 0 &&
          s.subscribers.size === 0
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    for (const st of candidates) {
      if (this.sessions.size <= this.maxIdleSessions) break;
      this.sessions.delete(st.sessionId);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    for (const [reqId, entry] of state.pendingPermissions.entries()) {
      state.pendingPermissions.delete(reqId);
      try {
        entry.respond({ outcome: { outcome: 'cancelled' } });
      } finally {
        this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId: reqId });
      }
    }
    for (const [reqId, entry] of state.pendingElicitations.entries()) {
      state.pendingElicitations.delete(reqId);
      try {
        entry.respond({ action: 'cancel' });
      } finally {
        this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId: reqId });
      }
    }
    this.sessions.delete(sessionId);
    this.loadedInCurrentAcp.delete(sessionId);
    try {
      await this.acp.request('session/close', { sessionId }, 10_000);
    } catch {
      // Best-effort close
    }
  }

  async subscribe(
    ws: WebSocket,
    sessionId: string,
    skipSnapshot = false,
    preferredConfig?: PreferredSessionConfig
  ): Promise<void> {
    if (ws.readyState !== ws.OPEN) return;
    const state = this.sessions.get(sessionId);
    if (state) {
      state.subscribers.add(ws);
      state.lastActiveAt = Date.now();
      if (!skipSnapshot) {
        this.sendWs(ws, { type: 'session_snapshot', snapshot: this.buildSnapshot(state) });
      }
      return;
    }
    const snapshot = await this.loadOrGetSession(sessionId, undefined, false, preferredConfig);
    if (ws.readyState !== ws.OPEN) return;
    const loaded = this.sessions.get(sessionId);
    if (loaded) {
      loaded.subscribers.add(ws);
      loaded.lastActiveAt = Date.now();
    }
    if (!skipSnapshot) {
      this.sendWs(ws, { type: 'session_snapshot', snapshot });
    }
  }

  getCachedSnapshot(sessionId: string): SessionSnapshot | null {
    const state = this.sessions.get(sessionId);
    return state ? this.buildSnapshot(state) : null;
  }

  unsubscribe(ws: WebSocket, sessionId: string): void {
    this.sessions.get(sessionId)?.subscribers.delete(ws);
  }

  async sendPrompt(sessionId: string, text: string, images: ImageAttachment[] = []): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not loaded: ${sessionId}`);
    }

    const trimmed = text.trim();
    if (!trimmed && images.length === 0) {
      throw new Error('Prompt cannot be empty');
    }

    // Auto-rehydrate session in ACP if the child process restarted or recycled
    await this.ensureSessionLoadedInAcp(state);

    // Once an unconfigured session actually sends a prompt, lock in its active model & thought_level
    // so future changes to global settings.json won't silently alter this session's configuration.
    if (!this.sessionPreferredConfig.has(sessionId) && state.configOptions.length > 0) {
      const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const t = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      if (m || t) {
        this.recordSessionPref(sessionId, { model: m, thoughtLevel: t });
      }
    }

    // Build ACP prompt content blocks
    const promptBlocks: Array<Record<string, unknown>> = [];
    if (trimmed) {
      promptBlocks.push({ type: 'text', text: trimmed });
    }
    for (const img of images) {
      if (!img.data || !img.mimeType) continue;
      promptBlocks.push({
        type: 'image',
        data: img.data,
        mimeType: img.mimeType,
      });
    }

    // Optimistically record user message immediately for responsive mobile UX
    const userMsg: ChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      role: 'user',
      timestamp: new Date().toISOString(),
      blocks: [
        ...(trimmed
          ? [{ id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'text' as const, text: trimmed }]
          : []),
        ...images.map((img) => ({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'image' as const,
          mimeType: img.mimeType,
          data: img.data,
          name: img.name,
        })),
      ],
    };
    state.messages.push(userMsg);
    if (trimmed) {
      state.pendingLocalPromptTexts.push(trimmed);
    }
    state.lastActiveAt = Date.now();
    state.lastError = null;
    state.activePromptCount += 1;
    state.isRunning = true;

    this.broadcastSession(state, {
      type: 'session_delta',
      sessionId,
      patch: { kind: 'message_append', message: cloneMessage(userMsg) },
    });
    this.broadcastSession(state, {
      type: 'session_delta',
      sessionId,
      patch: { kind: 'running_state', isRunning: true, lastError: null },
    });

    try {
      // No timeout: long-running agent tasks can run for tens of minutes
      await this.acp.request('session/prompt', { sessionId, prompt: promptBlocks }, 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.lastError = msg;
      this.broadcastSession(state, { type: 'error', sessionId, message: msg });
    } finally {
      state.activePromptCount = Math.max(0, state.activePromptCount - 1);
      state.isRunning = state.activePromptCount > 0;
      state.lastActiveAt = Date.now();
      if (!state.isRunning) {
        state.pendingLocalPromptTexts.length = 0;
      }
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: { kind: 'running_state', isRunning: state.isRunning, lastError: state.lastError },
      });
      if (!state.isRunning && !state.lastError) {
        this.onTurnFinished?.(sessionId);
      }
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    for (const [reqId, entry] of state.pendingPermissions.entries()) {
      state.pendingPermissions.delete(reqId);
      try {
        entry.respond({ outcome: { outcome: 'cancelled' } });
      } finally {
        this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId: reqId });
      }
    }
    for (const [reqId, entry] of state.pendingElicitations.entries()) {
      state.pendingElicitations.delete(reqId);
      try {
        entry.respond({ action: 'cancel' });
      } finally {
        this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId: reqId });
      }
    }
    await this.acp.notify('session/cancel', { sessionId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    await this.ensureSessionLoadedInAcp(state);
    const prevThought =
      this.sessionPreferredConfig.get(sessionId)?.thoughtLevel ||
      state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level')?.currentValue;

    await this.applySingleConfigOptionOnAcp(state, configId, value);
    const updatedOpt = state.configOptions.find((o) => o.id === configId);
    const resolvedVal = updatedOpt?.currentValue || value;
    const isModelChange = updatedOpt?.category === 'model' || configId === 'model';
    if (isModelChange) {
      this.recordSessionPref(sessionId, { model: resolvedVal });
      // If switching models reset thought_level on ACP, replay THIS session's thought_level when supported
      const thoughtOpt = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      );
      if (
        prevThought &&
        thoughtOpt &&
        thoughtOpt.currentValue !== prevThought &&
        thoughtOpt.options.some((c) => c.value === prevThought)
      ) {
        await this.applySingleConfigOptionOnAcp(state, thoughtOpt.id, prevThought).catch(() => {});
      }
    } else if (updatedOpt?.category === 'thought_level' || configId === 'thought_level') {
      this.recordSessionPref(sessionId, { thoughtLevel: resolvedVal });
    }
    state.lastActiveAt = Date.now();
    this.broadcastSession(state, {
      type: 'session_delta',
      sessionId,
      patch: { kind: 'metadata_update', configOptions: state.configOptions },
    });
  }

  private async applySingleConfigOptionOnAcp(
    state: ManagedSessionState,
    configId: string,
    value: string
  ): Promise<void> {
    const resp = (await this.acp.request<{ configOptions?: unknown[] }>('session/set_config_option', {
      sessionId: state.sessionId,
      configId,
      value,
    })) || {};
    if (Array.isArray(resp.configOptions)) {
      state.configOptions = normalizeConfigOptions(resp.configOptions);
    } else {
      state.configOptions = state.configOptions.map((opt) =>
        opt.id === configId ? { ...opt, currentValue: value } : opt
      );
    }
  }

  /**
   * Aligns `model` (first) and `thought_level` (second) on a loaded/created session strictly using
   * THIS session's saved preferences (falling back to CLI `settings.json` defaults for unconfigured sessions)
   * so sessions remain completely independent and ACP's hardcoded defaults do not overwrite them.
   */
  private async applyPreferredConfigOptions(
    state: ManagedSessionState,
    preferred?: PreferredSessionConfig,
    callerTakesPrecedence = false
  ): Promise<void> {
    if (state.configOptions.length === 0) return;

    const initialModelOpt = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const settingsPrefs = this.agySettingsPath
      ? extractSettingsModelPrefs(readAgySettingsFile(this.agySettingsPath), initialModelOpt?.options)
      : {};

    const sessionPref = this.sessionPreferredConfig.get(state.sessionId);
    const desiredModel = callerTakesPrecedence
      ? preferred?.model || sessionPref?.model || settingsPrefs.model
      : sessionPref?.model || preferred?.model || settingsPrefs.model;
    const desiredThought = callerTakesPrecedence
      ? preferred?.thoughtLevel || sessionPref?.thoughtLevel || settingsPrefs.thoughtLevel
      : sessionPref?.thoughtLevel || preferred?.thoughtLevel || settingsPrefs.thoughtLevel;

    // 1. Apply model first because switching models may change available thought_level options
    if (
      initialModelOpt &&
      desiredModel &&
      initialModelOpt.currentValue !== desiredModel &&
      initialModelOpt.options.some((c) => c.value === desiredModel)
    ) {
      await this.applySingleConfigOptionOnAcp(state, initialModelOpt.id, desiredModel).catch(() => {});
    }

    // 2. Re-read thought_level options after any model switch and apply only if supported
    const thoughtOpt = state.configOptions.find(
      (o) => o.id === 'thought_level' || o.category === 'thought_level'
    );
    if (
      thoughtOpt &&
      desiredThought &&
      thoughtOpt.currentValue !== desiredThought &&
      thoughtOpt.options.some((c) => c.value === desiredThought)
    ) {
      await this.applySingleConfigOptionOnAcp(state, thoughtOpt.id, desiredThought).catch(() => {});
    }

    // If caller supplied explicit per-session preferences (e.g. browser localStorage after server restart),
    // cache them under THIS sessionId so subsequent switches/reloads on this server retain them.
    if (!callerTakesPrecedence && (preferred?.model || preferred?.thoughtLevel)) {
      const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
      const t = state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
      this.recordSessionPref(state.sessionId, {
        model: !sessionPref?.model && preferred?.model && m?.currentValue === preferred.model ? m.currentValue : undefined,
        thoughtLevel:
          !sessionPref?.thoughtLevel && preferred?.thoughtLevel && t?.currentValue === preferred.thoughtLevel
            ? t.currentValue
            : undefined,
      });
    }
  }

  /**
   * Aligns cached `state.configOptions` in memory when a session is not currently attached to
   * the active ACP process (e.g. after an ACP recycle); `ensureSessionLoadedInAcp` will push
   * these values to ACP before the next prompt runs.
   */
  private alignConfigOptionsInMemory(
    state: ManagedSessionState,
    preferred?: PreferredSessionConfig
  ): void {
    const modelOpt = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const settingsPrefs = this.agySettingsPath
      ? extractSettingsModelPrefs(readAgySettingsFile(this.agySettingsPath), modelOpt?.options)
      : {};
    const sessionPref = this.sessionPreferredConfig.get(state.sessionId);
    const desiredModel = sessionPref?.model || preferred?.model || settingsPrefs.model;
    const desiredThought = sessionPref?.thoughtLevel || preferred?.thoughtLevel || settingsPrefs.thoughtLevel;

    const modelWillChange = Boolean(
      modelOpt &&
        desiredModel &&
        modelOpt.currentValue !== desiredModel &&
        modelOpt.options.some((c) => c.value === desiredModel)
    );

    state.configOptions = state.configOptions.map((opt) => {
      if ((opt.id === 'model' || opt.category === 'model') && modelWillChange && desiredModel) {
        return { ...opt, currentValue: desiredModel };
      }
      // Only rewrite thought_level in memory when the model itself didn't change, because a different
      // model may expose a different set of supported thought_level choices once attached to ACP.
      if ((opt.id === 'thought_level' || opt.category === 'thought_level') && !modelWillChange && desiredThought) {
        if (opt.options.some((c) => c.value === desiredThought)) {
          return { ...opt, currentValue: desiredThought };
        }
      }
      return opt;
    });
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    await this.ensureSessionLoadedInAcp(state);
    await this.acp.request('session/set_mode', { sessionId, modeId });
    state.lastActiveAt = Date.now();
    if (state.modes) {
      state.modes = { ...state.modes, currentModeId: modeId };
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: { kind: 'metadata_update', modes: state.modes },
      });
    }
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    const entry = state.pendingPermissions.get(requestId);
    if (!entry) return false;

    state.pendingPermissions.delete(requestId);
    try {
      if (outcome === 'selected' && optionId) {
        entry.respond({
          outcome: {
            outcome: 'selected',
            optionId,
          },
        });
      } else {
        entry.respond({
          outcome: {
            outcome: 'cancelled',
          },
        });
      }
    } finally {
      this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId });
    }
    return true;
  }

  respondElicitation(
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    const entry = state.pendingElicitations.get(requestId);
    if (!entry) return false;

    state.pendingElicitations.delete(requestId);
    try {
      if (action === 'accept') {
        entry.respond({ action: 'accept', content: content || {} });
      } else {
        entry.respond({ action });
      }
    } finally {
      this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId });
    }
    return true;
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = String(params.sessionId || '');
    const update = params.update;
    if (!sessionId || !update || typeof update !== 'object') return;

    const state = this.sessions.get(sessionId);
    if (!state) return;

    const updateObj = update as Record<string, unknown>;
    if (state.silentRehydrate) {
      // Ignore replayed transcript blocks while silently re-attaching an already-loaded session to a new ACP process
      const t = String(updateObj.sessionUpdate || '');
      if (
        t === 'user_message_chunk' ||
        t === 'agent_thought_chunk' ||
        t === 'agent_message_chunk' ||
        t === 'tool_call' ||
        t === 'tool_call_update' ||
        t === 'plan'
      ) {
        return;
      }
    }

    const patches = applyAcpSessionUpdate(state, updateObj);
    if (state.isReplaying || state.silentRehydrate) return;

    for (const patch of patches) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch,
      });
    }
  }

  private handleServerRequest(evt: AcpServerRequestEvent): void {
    if (evt.method === 'elicitation/create') {
      const sessionId = String(evt.params.sessionId || '');
      const state = this.sessions.get(sessionId);
      if (!state) {
        evt.respond({ action: 'cancel' });
        return;
      }

      const requestId = `elicit_${String(evt.id)}_${crypto.randomBytes(3).toString('hex')}`;
      const rawSchema =
        evt.params.requestedSchema && typeof evt.params.requestedSchema === 'object'
          ? (evt.params.requestedSchema as PendingElicitation['requestedSchema'])
          : undefined;
      const elicitation: PendingElicitation = {
        requestId,
        sessionId,
        toolCallId: typeof evt.params.toolCallId === 'string' ? evt.params.toolCallId : undefined,
        mode: typeof evt.params.mode === 'string' ? evt.params.mode : 'form',
        message: typeof evt.params.message === 'string' ? evt.params.message : 'Agent 需要你做出选择',
        url: typeof evt.params.url === 'string' ? evt.params.url : undefined,
        requestedSchema: rawSchema,
        createdAt: new Date().toISOString(),
      };

      state.pendingElicitations.set(requestId, { elicitation, respond: evt.respond });
      this.broadcastGlobal({ type: 'elicitation_requested', elicitation });
      return;
    }

    if (evt.method !== 'session/request_permission') {
      evt.reject(-32601, `Unsupported client method: ${evt.method}`);
      return;
    }

    const sessionId = String(evt.params.sessionId || '');
    const state = this.sessions.get(sessionId);
    if (!state) {
      evt.respond({ outcome: { outcome: 'cancelled' } });
      return;
    }

    const rawToolCall = (evt.params.toolCall && typeof evt.params.toolCall === 'object'
      ? evt.params.toolCall
      : {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(evt.params.options) ? evt.params.options : [];
    const options: PermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        optionId: String(o.optionId || ''),
        name: String(o.name || o.optionId || 'Option'),
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }));

    const toolCallId = typeof rawToolCall.toolCallId === 'string' ? rawToolCall.toolCallId : undefined;
    const knownTool = toolCallId ? this.findToolCallInState(state, toolCallId) : undefined;
    const resolvedTitle =
      typeof rawToolCall.title === 'string' ? rawToolCall.title : knownTool?.title;
    const resolvedKind =
      typeof rawToolCall.kind === 'string' ? rawToolCall.kind : knownTool?.kind;
    const resolvedName =
      typeof rawToolCall.name === 'string' ? rawToolCall.name : knownTool?.name;
    const resolvedRawInput =
      rawToolCall.rawInput !== undefined ? rawToolCall.rawInput : knownTool?.rawInput;
    const resolvedLocations = Array.isArray(rawToolCall.locations)
      ? (rawToolCall.locations as Array<{ path: string; line?: number }>)
      : knownTool?.locations;

    // Evaluate Antigravity CLI settings.json permissions (deny > ask > allow, fail-closed to manual popup)
    if (this.applyCliPermissions && this.agySettingsPath) {
      const settings = readAgySettingsFile(this.agySettingsPath);
      const rules = extractCliPermissionRules(settings);
      const decision = evaluateCliPermission(
        {
          sessionCwd: state.cwd,
          toolName: resolvedName,
          kind: resolvedKind,
          title: resolvedTitle,
          rawInput: resolvedRawInput,
          locations: resolvedLocations,
        },
        rules
      );

      if (decision.action === 'deny') {
        const rejectOpt =
          options.find((o) => o.kind === 'reject_once' || o.optionId === 'reject_once') ||
          options.find((o) => (o.kind || '').includes('reject'));
        console.log(
          `[permission] auto-denied (${decision.matchedRule}) tool=${resolvedName || resolvedKind || 'unknown'} session=${sessionId}`
        );
        if (rejectOpt) {
          evt.respond({ outcome: { outcome: 'selected', optionId: rejectOpt.optionId } });
        } else {
          evt.respond({ outcome: { outcome: 'cancelled' } });
        }
        return;
      }

      if (decision.action === 'allow') {
        const allowOnce = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once');
        if (allowOnce) {
          console.log(
            `[permission] auto-allowed allow_once (${decision.matchedRule}) tool=${resolvedName || resolvedKind || 'unknown'} session=${sessionId}`
          );
          evt.respond({ outcome: { outcome: 'selected', optionId: allowOnce.optionId } });
          return;
        }
      }
    }

    const requestId = `perm_${String(evt.id)}_${crypto.randomBytes(3).toString('hex')}`;
    const permission: PendingPermission = {
      requestId,
      sessionId,
      createdAt: new Date().toISOString(),
      toolCall: {
        toolCallId,
        title: resolvedTitle,
        kind: resolvedKind,
        rawInput: resolvedRawInput,
        locations: resolvedLocations,
      },
      options,
    };

    state.pendingPermissions.set(requestId, { permission, respond: evt.respond });
    // Broadcast globally so even a device currently viewing another tab gets alerted
    this.broadcastGlobal({ type: 'permission_requested', permission });
  }

  private findToolCallInState(state: ManagedSessionState, toolCallId: string): ToolCallItem | undefined {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const msg = state.messages[i];
      if (msg.role !== 'assistant') continue;
      for (let j = msg.blocks.length - 1; j >= 0; j--) {
        const blk = msg.blocks[j];
        if (blk.kind === 'tool' && blk.tool.toolCallId === toolCallId) {
          return blk.tool;
        }
      }
    }
    return undefined;
  }

  private async syncSessionModeFromSettings(state: ManagedSessionState): Promise<void> {
    if (!this.applyCliPermissions || !this.agySettingsPath || !state.modes) return;
    const settings = readAgySettingsFile(this.agySettingsPath);
    const targetMode = mapApprovalModeToAcpModeId(settings.approvalMode);
    if (!targetMode || state.modes.currentModeId === targetMode) return;
    const isAvailable = state.modes.availableModes.some((m) => m.id === targetMode);
    if (!isAvailable) return;
    await this.setMode(state.sessionId, targetMode).catch(() => {});
  }

  private async waitForInitialMeta(state: ManagedSessionState, maxWaitMs: number): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (state.acpCommands.length > 0 && state.usage !== null) return;
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  private createEmptyState(sessionId: string, cwd: string): ManagedSessionState {
    return {
      sessionId,
      cwd,
      title: '',
      isRunning: false,
      activePromptCount: 0,
      isReplaying: false,
      silentRehydrate: false,
      pendingLocalPromptTexts: [],
      lastActiveAt: Date.now(),
      usage: null,
      configOptions: [],
      modes: null,
      acpCommands: [],
      messages: [],
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      subscribers: new Set(),
      lastError: null,
    };
  }

  private buildSnapshot(state: ManagedSessionState): SessionSnapshot {
    return {
      sessionId: state.sessionId,
      cwd: state.cwd,
      title: state.title,
      isRunning: state.isRunning,
      usage: state.usage,
      configOptions: state.configOptions,
      modes: state.modes,
      availableCommands: mergeSlashCommands(state.acpCommands),
      messages: state.messages.map(cloneMessage),
      pendingPermissions: Array.from(state.pendingPermissions.values()).map((e) => e.permission),
      pendingElicitations: Array.from(state.pendingElicitations.values()).map((e) => e.elicitation),
      lastError: state.lastError,
    };
  }

  private broadcastSession(state: ManagedSessionState, payload: ServerWsMessage): void {
    const serialized = JSON.stringify(payload);
    for (const ws of state.subscribers) {
      if (ws.readyState === ws.OPEN) {
        ws.send(serialized);
      }
    }
  }

  broadcastGlobal(payload: ServerWsMessage): void {
    const serialized = JSON.stringify(payload);
    for (const ws of this.allSockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private sendWs(ws: WebSocket, payload: ServerWsMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
    .map((o) => ({
      id: String(o.id || ''),
      name: String(o.name || o.id || ''),
      category: typeof o.category === 'string' ? o.category : undefined,
      type: String(o.type || 'select'),
      currentValue: String(o.currentValue || ''),
      options: Array.isArray(o.options)
        ? o.options
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c) => ({
              value: String(c.value || ''),
              name: String(c.name || c.value || ''),
              description: typeof c.description === 'string' ? c.description : undefined,
            }))
        : [],
    }));
}

function cloneMessage(msg: ChatMessage): ChatMessage {
  return {
    ...msg,
    blocks: msg.blocks.map((b) => ({ ...b })),
  };
}
