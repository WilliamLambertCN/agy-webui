import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { WebSocket } from 'ws';
import type {
  AcpConfigOption,
  AcpModesState,
  AcpSlashCommand,
  ChatBlock,
  ChatMessage,
  CompactSessionResponse,
  ContextUsage,
  ImageAttachment,
  PendingElicitation,
  PendingPermission,
  PermissionOption,
  PlanEntry,
  ServerWsMessage,
  SessionDeltaPatch,
  SessionMessagesPage,
  SessionSnapshot,
  SessionSummary,
  ToolCallItem,
  TurnFinishStatus,
  TurnRequestMetrics,
} from '../shared/protocol.js';
import { WEBUI_BRIDGED_COMMANDS } from '../shared/protocol.js';
import type { AcpClient, AcpServerRequestEvent } from './acp-client.js';
import {
  AttachmentError,
  INLINE_TEXT_MAX_BYTES,
  type AttachmentStore,
  type StoredAttachment,
} from './attachment-store.js';
import { extractSettingsModelPrefs } from './cli-bridge.js';
import {
  applyContextLimitToUsage,
  normalizeWorkspacePath,
  readAgySettingsFile,
  readWebuiSettingsFile,
  resolveEffectiveContextLimit,
  toNativePath,
} from './config.js';
import {
  evaluateCliPermission,
  extractCliPermissionRules,
  mapApprovalModeToAcpModeId,
} from './permission-policy.js';
import {
  hashPromptText,
  TurnMetricsStore,
  type StoredSteeringPromptMetric,
  type StoredTextBlockMetric,
  type StoredThoughtBlockMetric,
  type StoredToolMetric,
  type StoredTurnMetric,
} from './turn-metrics-store.js';
import { WorkspaceError, type WorkspaceService } from './workspace-service.js';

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

export interface ActiveTurnTiming {
  startedAtMs: number;
  startedAtIso: string;
  userMessageIds: string[];
  userTurnIndices: number[];
  userTextHashes: string[];
  userSentAts: string[];
  assistantMessageIds: string[];
  waitMsAccumulated: number;
  waitingSinceMs: number | null;
  wasCancelled: boolean;
  hadError: boolean;
  lastStopReason: string | null;
  reasoningStartedAtMs: number;
  runningToolIds: Set<string>;
  autoCompactPending?: boolean;
  autoCompactTriggered?: boolean;
  firstTokenAtMs: number | null;
  waitAtFirstTokenMs: number;
  toolBusySinceMs: number | null;
  toolBusyMsAccumulated: number;
  lastUsage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
  } | null;
  lastOpenTextBlock: {
    messageId: string;
    blockId: string;
    lastChunkAtMs: number;
    lastChunkWaitMs: number;
    provisionalFinalized: boolean;
  } | null;
  lastOpenThoughtBlock: { messageId: string; blockId: string } | null;
}

export interface ManagedSessionState {
  sessionId: string;
  cwd: string;
  title: string;
  isRunning: boolean;
  turnStartedAt?: string | null;
  activeTurn?: ActiveTurnTiming | null;
  stateVersion: number;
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
  textIdleFinalizeMs?: number;
  maxIdleSessions?: number;
  agySettingsPath?: string;
  webuiSettingsPath?: string;
  applyCliPermissions?: boolean;
  attachments?: AttachmentStore;
  turnMetrics?: TurnMetricsStore;
  brainRoots?: string[];
  bootId?: string;
  onTurnFinished?: (sessionId: string) => void;
  isSocketAuthorized?: (ws: WebSocket) => boolean;
}

export const DEFAULT_SESSION_PAGE_LIMIT = 10;
export type AdaptiveViewportProfile = 'mobile' | 'desktop';
export type SessionMessageLimit = number | 'auto' | 'auto-desktop' | undefined;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADAPTIVE_PROFILES: Record<
  AdaptiveViewportProfile,
  {
    minCount: number;
    maxCount: number;
    targetScreens: number;
    charsPerLine: number;
    lineUnit: number;
    cardUnit: number;
    baseUnit: number;
  }
> = {
  mobile: {
    minCount: 2,
    maxCount: 10,
    targetScreens: 1.5,
    charsPerLine: 36,
    lineUnit: 0.04,
    cardUnit: 0.075,
    baseUnit: 0.1,
  },
  desktop: {
    minCount: 4,
    maxCount: 16,
    targetScreens: 1.8,
    charsPerLine: 84,
    lineUnit: 0.028,
    cardUnit: 0.052,
    baseUnit: 0.07,
  },
};

/**
 * Estimates how many viewport screens a single message occupies when rendered
 * with tool/thought/attachment cards collapsed by default.
 */
export function estimateMessageVisualUnits(
  msg: ChatMessage,
  profile: AdaptiveViewportProfile = 'mobile'
): number {
  const p = ADAPTIVE_PROFILES[profile];
  let units = p.baseUnit;
  for (const block of msg.blocks) {
    if (block.kind === 'text') {
      const lines = block.text
        .split(/\r?\n/)
        .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / p.charsPerLine)), 0);
      units += Math.min(3, lines * p.lineUnit);
    } else if (block.kind === 'thought') {
      units += p.cardUnit * 1.05;
    } else if (block.kind === 'tool') {
      units += p.cardUnit;
    } else if (block.kind === 'image' || block.kind === 'file') {
      units += p.cardUnit * 1.3;
    } else if (block.kind === 'plan') {
      units += p.cardUnit * 1.3 + block.entries.length * p.lineUnit;
    }
  }
  return units;
}

/**
 * Selects the minimal trailing message window that comfortably fills at least one screen:
 * - Uses tighter mobile geometry for `mobile` (`2–10` msgs) and wider/taller geometry for `desktop` (`4–16` msgs)
 * - Expands backward for short messages until reaching `targetScreens` or `maxCount`
 * - Avoids starting on an orphaned assistant message by including its immediate preceding user prompt when under cap
 */
export function selectAdaptiveTailMessages(
  messages: ChatMessage[],
  profile: AdaptiveViewportProfile = 'mobile'
): ChatMessage[] {
  const p = ADAPTIVE_PROFILES[profile];
  if (messages.length <= p.minCount) return messages;
  let start = messages.length;
  let units = 0;

  while (start > 0 && messages.length - start < p.maxCount) {
    const count = messages.length - start;
    if (count >= p.minCount && units >= p.targetScreens) {
      break;
    }
    start -= 1;
    units += estimateMessageVisualUnits(messages[start], profile);
  }

  // Keep Q&A pairs intact when the oldest included message is an assistant reply and room allows
  if (
    start > 0 &&
    messages[start].role === 'assistant' &&
    messages[start - 1].role === 'user' &&
    messages.length - start < p.maxCount
  ) {
    start -= 1;
  }

  return messages.slice(start);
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

function isTerminalToolStatus(status: string | undefined): boolean {
  const s = (status || '').toLowerCase();
  return s === 'completed' || s === 'done' || s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled';
}

function syncWaitTimer(state: ManagedSessionState, nowMs = Date.now()): void {
  const turn = state.activeTurn;
  if (!turn) return;
  const totalPending = state.pendingPermissions.size + state.pendingElicitations.size;
  if (totalPending > 0 && turn.waitingSinceMs === null) {
    turn.waitingSinceMs = nowMs;
  } else if (totalPending === 0 && turn.waitingSinceMs !== null) {
    turn.waitMsAccumulated += Math.max(0, nowMs - turn.waitingSinceMs);
    turn.waitingSinceMs = null;
    if (turn.runningToolIds.size === 0 && !turn.lastOpenThoughtBlock) {
      turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, nowMs);
    }
  }
}

function getCurrentWaitMs(turn: ActiveTurnTiming, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - turn.startedAtMs);
  const activeWait = turn.waitingSinceMs !== null ? Math.max(0, nowMs - turn.waitingSinceMs) : 0;
  return Math.min(elapsed, turn.waitMsAccumulated + activeWait);
}

function syncToolBusyTimer(state: ManagedSessionState, nowMs = Date.now()): void {
  const turn = state.activeTurn;
  if (!turn) return;
  if (turn.runningToolIds.size > 0 && turn.toolBusySinceMs === null) {
    turn.toolBusySinceMs = nowMs;
  } else if (turn.runningToolIds.size === 0 && turn.toolBusySinceMs !== null) {
    turn.toolBusyMsAccumulated += Math.max(0, nowMs - turn.toolBusySinceMs);
    turn.toolBusySinceMs = null;
  }
}

function getCurrentToolBusyMs(turn: ActiveTurnTiming, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - turn.startedAtMs);
  const activeTool = turn.toolBusySinceMs !== null ? Math.max(0, nowMs - turn.toolBusySinceMs) : 0;
  return Math.min(elapsed, turn.toolBusyMsAccumulated + activeTool);
}

function normalizeAcpPromptUsage(raw: unknown): ActiveTurnTiming['lastUsage'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (val: unknown): number | undefined =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
  const inputTokens = num(r.inputTokens ?? r.input_tokens);
  const outputTokens = num(r.outputTokens ?? r.output_tokens);
  const cachedReadTokens = num(r.cachedReadTokens ?? r.cacheReadTokens ?? r.cache_read_tokens);
  const cachedWriteTokens = num(r.cachedWriteTokens ?? r.cacheCreationTokens ?? r.cache_creation_tokens);
  const thoughtTokens = num(r.thoughtTokens ?? r.thinkingTokens ?? r.thinking_tokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined
  ) {
    return null;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
  };
}

function buildTurnRequestMetrics(
  turn: ActiveTurnTiming,
  endMs: number,
  durationMs: number,
  waitMs: number,
  model?: string
): TurnRequestMetrics | undefined {
  const toolBusyMs = getCurrentToolBusyMs(turn, endMs);
  const llmDurationMs = Math.max(0, durationMs - waitMs - toolBusyMs);
  const ttftMs =
    turn.firstTokenAtMs !== null
      ? Math.max(0, turn.firstTokenAtMs - turn.startedAtMs - turn.waitAtFirstTokenMs)
      : undefined;
  const usage = turn.lastUsage;
  if (ttftMs === undefined && !usage) return undefined;

  const out: TurnRequestMetrics = {};
  if (ttftMs !== undefined) out.ttftMs = ttftMs;
  if (llmDurationMs > 0 || ttftMs !== undefined) out.llmDurationMs = llmDurationMs;

  if (usage) {
    if (usage.outputTokens !== undefined) out.outputTokens = usage.outputTokens;
    if (usage.thoughtTokens !== undefined) out.thoughtTokens = usage.thoughtTokens;
    if (usage.inputTokens !== undefined) out.inputTokens = usage.inputTokens;
    if (usage.cachedReadTokens !== undefined) out.cacheReadTokens = usage.cachedReadTokens;
    if (usage.cachedWriteTokens !== undefined) out.cacheWriteTokens = usage.cachedWriteTokens;
    if (llmDurationMs >= 50 && usage.outputTokens !== undefined && usage.outputTokens > 0) {
      out.tps = Math.round(((usage.outputTokens * 1000) / llmDurationMs) * 10) / 10;
    }
    const totalInput =
      (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
    if (totalInput > 0 && usage.cachedReadTokens !== undefined) {
      out.cacheHitRate = usage.cachedReadTokens / totalInput;
    }
  }
  if (model) out.model = model;
  return Object.keys(out).length > 0 ? out : undefined;
}

function finalizeOpenThoughtBlock(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  nowMs = Date.now()
): void {
  const turn = state.activeTurn;
  if (!turn || !turn.lastOpenThoughtBlock) return;
  const { messageId, blockId } = turn.lastOpenThoughtBlock;
  turn.lastOpenThoughtBlock = null;
  const msg = state.messages.find((m) => m.id === messageId);
  if (!msg) return;
  const blk = msg.blocks.find(
    (b): b is Extract<ChatBlock, { kind: 'thought' }> => b.kind === 'thought' && b.id === blockId
  );
  if (!blk || blk.completedAt) return;
  const completedAt = new Date(nowMs).toISOString();
  const startMs = blk.startedAt ? Date.parse(blk.startedAt) : NaN;
  const durationMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0;
  blk.completedAt = completedAt;
  blk.durationMs = durationMs;
  turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, nowMs);
  patches.push({
    kind: 'message_meta_update',
    messageId: msg.id,
    blockMeta: {
      blockId: blk.id,
      ...(blk.startedAt ? { startedAt: blk.startedAt } : {}),
      completedAt,
      durationMs,
    },
  });
}

function finalizeOpenTextBlock(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  keepOpenForResume = false
): void {
  const turn = state.activeTurn;
  if (!turn || !turn.lastOpenTextBlock) return;
  const open = turn.lastOpenTextBlock;
  if (open.provisionalFinalized) {
    if (!keepOpenForResume) {
      turn.lastOpenTextBlock = null;
    }
    return;
  }
  const { messageId, blockId, lastChunkAtMs, lastChunkWaitMs } = open;
  if (keepOpenForResume) {
    open.provisionalFinalized = true;
  } else {
    turn.lastOpenTextBlock = null;
  }
  const msg = state.messages.find((m) => m.id === messageId);
  if (!msg) return;
  const blk = msg.blocks.find((b): b is Extract<ChatBlock, { kind: 'text' }> => b.kind === 'text' && b.id === blockId);
  if (!blk) return;
  const timestamp = new Date(lastChunkAtMs).toISOString();
  const elapsedMs = Math.max(0, lastChunkAtMs - turn.startedAtMs);
  const waitMs = Math.min(elapsedMs, lastChunkWaitMs);
  blk.timestamp = timestamp;
  blk.elapsedMs = elapsedMs;
  blk.waitMs = waitMs;
  blk.isTurnFinal = false;
  blk.timingSource = 'live';
  if (turn.runningToolIds.size === 0) {
    turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, lastChunkAtMs);
  }
  patches.push({
    kind: 'message_meta_update',
    messageId: msg.id,
    blockMeta: {
      blockId: blk.id,
      timestamp,
      elapsedMs,
      waitMs,
      isTurnFinal: false,
      timingSource: 'live',
    },
  });
}

/**
 * Pure reducer applying a single ACP `session/update` payload onto a session state.
 * Returns any delta patches to broadcast to live subscribers.
 */
export function applyAcpSessionUpdate(
  state: ManagedSessionState,
  update: Record<string, unknown>,
  attachments?: AttachmentStore
): SessionDeltaPatch[] {
  const patches: SessionDeltaPatch[] = [];
  const updateType = String(update.sessionUpdate || '');

  const ensureMessage = (role: 'user' | 'assistant'): ChatMessage => {
    const last = state.messages[state.messages.length - 1];
    if (last && last.role === role) {
      if (role === 'assistant' && !state.isReplaying && state.activeTurn) {
        if (!state.activeTurn.assistantMessageIds.includes(last.id)) {
          state.activeTurn.assistantMessageIds.push(last.id);
        }
      }
      return last;
    }
    const msg: ChatMessage = {
      id: state.isReplaying
        ? `msg_r_${state.sessionId.slice(0, 8)}_${state.messages.length}`
        : `msg_${crypto.randomBytes(6).toString('hex')}`,
      role,
      ...(state.isReplaying ? {} : { timestamp: new Date().toISOString(), timingSource: 'live' as const }),
      blocks: [],
    };
    state.messages.push(msg);
    if (role === 'assistant' && !state.isReplaying && state.activeTurn) {
      state.activeTurn.assistantMessageIds.push(msg.id);
    }
    patches.push({ kind: 'message_append', message: cloneMessage(msg) });
    return msg;
  };

  const appendTextBlock = (role: 'user' | 'assistant', blockKind: 'text' | 'thought', text: string) => {
    if (!text) return;
    const nowMs = Date.now();
    if (!state.isReplaying && role === 'assistant' && state.activeTurn && state.activeTurn.firstTokenAtMs === null) {
      state.activeTurn.firstTokenAtMs = nowMs;
      state.activeTurn.waitAtFirstTokenMs = getCurrentWaitMs(state.activeTurn, nowMs);
    }
    if (!state.isReplaying) {
      if (role === 'user' || blockKind === 'thought') {
        finalizeOpenTextBlock(state, patches);
      }
      if (role === 'user' || blockKind === 'text') {
        finalizeOpenThoughtBlock(state, patches, nowMs);
      }
    }
    const msg = ensureMessage(role);
    const lastBlock = msg.blocks[msg.blocks.length - 1];
    // Never append new thought chunks onto an already-finalized thought block (e.g. after an in-place `plan` update, R24-01)
    const canAppendToLast =
      Boolean(lastBlock) &&
      lastBlock.kind === blockKind &&
      !(lastBlock.kind === 'thought' && Boolean(lastBlock.completedAt));
    if (canAppendToLast && lastBlock) {
      lastBlock.text += text;
      if (!state.isReplaying && role === 'assistant' && state.activeTurn) {
        if (lastBlock.kind === 'text') {
          if (lastBlock.timestamp !== undefined || lastBlock.elapsedMs !== undefined) {
            delete lastBlock.timestamp;
            delete lastBlock.elapsedMs;
            delete lastBlock.waitMs;
            delete lastBlock.isTurnFinal;
            delete lastBlock.timingSource;
          }
          state.activeTurn.lastOpenTextBlock = {
            messageId: msg.id,
            blockId: lastBlock.id,
            lastChunkAtMs: nowMs,
            lastChunkWaitMs: getCurrentWaitMs(state.activeTurn, nowMs),
            provisionalFinalized: false,
          };
        } else if (lastBlock.kind === 'thought') {
          state.activeTurn.lastOpenThoughtBlock = { messageId: msg.id, blockId: lastBlock.id };
        }
      }
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId: lastBlock.id,
        blockKind,
        delta: text,
      });
    } else {
      const blockId = `blk_${crypto.randomBytes(5).toString('hex')}`;
      let thoughtStartedAt: string | undefined;
      if (!state.isReplaying && role === 'assistant' && blockKind === 'thought') {
        const startMs =
          state.activeTurn && state.activeTurn.runningToolIds.size === 0
            ? Math.max(state.activeTurn.startedAtMs, Math.min(nowMs, state.activeTurn.reasoningStartedAtMs))
            : nowMs;
        thoughtStartedAt = new Date(startMs).toISOString();
      }
      const block: ChatBlock =
        blockKind === 'thought'
          ? { id: blockId, kind: 'thought', text, ...(thoughtStartedAt ? { startedAt: thoughtStartedAt } : {}) }
          : { id: blockId, kind: 'text', text };
      msg.blocks.push(block);
      if (!state.isReplaying && role === 'assistant' && state.activeTurn) {
        if (blockKind === 'text') {
          state.activeTurn.lastOpenTextBlock = {
            messageId: msg.id,
            blockId,
            lastChunkAtMs: nowMs,
            lastChunkWaitMs: getCurrentWaitMs(state.activeTurn, nowMs),
            provisionalFinalized: false,
          };
        } else if (blockKind === 'thought') {
          state.activeTurn.lastOpenThoughtBlock = { messageId: msg.id, blockId };
        }
      }
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId,
        blockKind,
        delta: text,
        ...(thoughtStartedAt ? { startedAt: thoughtStartedAt } : {}),
      });
    }
  };

  if (updateType === 'user_message_chunk') {
    const content = update.content as
      | {
          type?: string;
          text?: string;
          data?: string;
          mimeType?: string;
          resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
        }
      | undefined;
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
      const mimeType = content.mimeType || 'image/png';
      const stored = attachments?.saveBase64Sync(content.data, undefined, mimeType);
      if (stored) {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'image',
          mimeType: stored.mimeType,
          attachmentId: stored.attachmentId,
          name: stored.name,
          size: stored.size,
        });
      } else {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'image',
          mimeType,
          data: content.data,
        });
      }
    } else if (content?.type === 'resource' && content.resource && typeof content.resource === 'object') {
      if (!state.isReplaying) return patches;
      const resObj = content.resource;
      const uriName =
        typeof resObj.uri === 'string'
          ? decodeURIComponentSafe(resObj.uri.replace(/\\/g, '/').split('/').pop() || 'attachment.txt')
          : 'attachment.txt';
      const resMime = typeof resObj.mimeType === 'string' ? resObj.mimeType : 'text/plain';
      const stored =
        typeof resObj.text === 'string'
          ? attachments?.saveTextSync(resObj.text, uriName, resMime)
          : typeof resObj.blob === 'string'
            ? attachments?.saveBase64Sync(resObj.blob, uriName, resMime)
            : null;
      const msg = ensureMessage('user');
      if (stored) {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          attachmentId: stored.attachmentId,
          name: stored.name,
          mimeType: stored.mimeType,
          size: stored.size,
          isText: stored.isText,
        });
      } else {
        const fallbackSize = typeof resObj.text === 'string' ? Buffer.byteLength(resObj.text, 'utf8') : 0;
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          name: uriName,
          mimeType: resMime,
          size: fallbackSize,
          isText: typeof resObj.text === 'string',
        });
      }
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
      const nextStatus = incoming.status || prev.status;
      let completedAt = prev.completedAt;
      let durationMs = prev.durationMs;
      if (!state.isReplaying && !completedAt && isTerminalToolStatus(nextStatus)) {
        const endMs = Date.now();
        completedAt = new Date(endMs).toISOString();
        if (prev.startedAt) {
          const startMs = Date.parse(prev.startedAt);
          if (Number.isFinite(startMs)) {
            durationMs = Math.max(0, endMs - startMs);
          }
        }
      }
      if (!state.isReplaying && state.activeTurn) {
        if (isTerminalToolStatus(nextStatus)) {
          state.activeTurn.runningToolIds.delete(toolCallId);
          if (state.activeTurn.runningToolIds.size === 0) {
            state.activeTurn.reasoningStartedAtMs = Date.now();
          }
        } else {
          state.activeTurn.runningToolIds.add(toolCallId);
        }
        syncToolBusyTimer(state, Date.now());
      }
      const merged: ToolCallItem = {
        toolCallId,
        name: incoming.name || prev.name,
        title: incoming.title || prev.title,
        kind: incoming.kind || prev.kind,
        status: nextStatus,
        ...(prev.startedAt ? { startedAt: prev.startedAt } : {}),
        ...(completedAt ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        rawInput: incoming.rawInput !== undefined ? incoming.rawInput : prev.rawInput,
        rawOutput: incoming.rawOutput !== undefined ? incoming.rawOutput : prev.rawOutput,
        content: incoming.content !== undefined ? incoming.content : prev.content,
        locations: incoming.locations !== undefined ? incoming.locations : prev.locations,
      };
      existingBlock.tool = merged;
      patches.push({ kind: 'tool_upsert', messageId: targetMsg.id, tool: merged });
    } else {
      if (!state.isReplaying) {
        finalizeOpenTextBlock(state, patches);
        finalizeOpenThoughtBlock(state, patches);
      }
      const msg = ensureMessage('assistant');
      const initialStatus = incoming.status || 'in_progress';
      const nowMs = Date.now();
      const nowIso = !state.isReplaying ? new Date(nowMs).toISOString() : undefined;
      const alreadyDone = Boolean(nowIso && isTerminalToolStatus(initialStatus));
      if (!state.isReplaying && state.activeTurn) {
        if (!alreadyDone) {
          state.activeTurn.runningToolIds.add(toolCallId);
        } else if (state.activeTurn.runningToolIds.size === 0) {
          state.activeTurn.reasoningStartedAtMs = nowMs;
        }
        syncToolBusyTimer(state, nowMs);
      }
      const tool: ToolCallItem = {
        toolCallId,
        name: incoming.name || incoming.kind || 'tool',
        title: incoming.title || incoming.name || 'Tool call',
        kind: incoming.kind,
        status: initialStatus,
        ...(nowIso ? { startedAt: nowIso } : {}),
        ...(alreadyDone && nowIso ? { completedAt: nowIso, durationMs: 0 } : {}),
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
    if (!state.isReplaying) {
      finalizeOpenTextBlock(state, patches);
      finalizeOpenThoughtBlock(state, patches);
    }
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
  private readonly textIdleFinalizeMs: number;
  private readonly maxIdleSessions: number;
  private readonly agySettingsPath?: string;
  private readonly webuiSettingsPath?: string;
  private readonly applyCliPermissions: boolean;
  private readonly attachments?: AttachmentStore;
  private readonly turnMetrics?: TurnMetricsStore;
  private readonly brainRoots: string[];
  private readonly bootId?: string;
  private readonly onTurnFinished?: (sessionId: string) => void;
  private readonly isSocketAuthorized?: (ws: WebSocket) => boolean;
  private readonly sessions = new Map<string, ManagedSessionState>();
  private readonly loadedInCurrentAcp = new Set<string>();
  private readonly loadingPromises = new Map<string, Promise<ManagedSessionState>>();
  private readonly rehydratePromises = new Map<string, Promise<void>>();
  private readonly closingPromises = new Map<string, Promise<void>>();
  private readonly alignPromises = new Map<string, Promise<void>>();
  private readonly textFinalizeTimers = new Map<string, { timer: NodeJS.Timeout; key: string }>();
  private activeCreateSessionCount = 0;
  private readonly knownTitles = new Map<string, string>();
  private readonly knownSessionCwds = new Map<string, string>();
  private readonly lastSessionStateVersion = new Map<string, number>();
  private readonly sessionPreferredConfig = new Map<string, PreferredSessionConfig>();
  private readonly rawUsageMap = new Map<string, ContextUsage>();
  private readonly sideChatSessionIds = new Set<string>();
  private readonly compactedSessionIds = new Set<string>();
  private readonly handoffSeedSessionIds = new Set<string>();
  private readonly compactPromises = new Map<string, Promise<CompactSessionResponse>>();
  private readonly promptIdempotency = new Map<
    string,
    | {
        status: 'pending';
        promise: Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }>;
      }
    | {
        status: 'running';
        message: ChatMessage;
        reloaded: boolean;
        stateVersion: number;
        completion: Promise<void>;
        acceptedAt: number;
      }
    | {
        status: 'completed';
        message: ChatMessage;
        reloaded: boolean;
        stateVersion: number;
        completion: Promise<void>;
        acceptedAt: number;
        completedAt: number;
      }
  >();
  private readonly createSessionIdempotency = new Map<
    string,
    | {
        status: 'pending';
        promise: Promise<SessionSnapshot>;
      }
    | {
        status: 'created';
        sessionId: string;
        cwd: string;
        snapshot: SessionSnapshot;
        createdAt: number;
      }
  >();
  private lastKnownConfigOptions: AcpConfigOption[] | null = null;
  private lastKnownModes: AcpModesState | null = null;
  private inFlightRawList: Promise<Array<{ sessionId?: string; cwd?: string; title?: string; updatedAt?: string }>> | null = null;
  private readonly allSockets = new Set<WebSocket>();
  private readonly subscriberLimits = new WeakMap<WebSocket, SessionMessageLimit>();
  private readonly socketDesiredSubs = new WeakMap<WebSocket, Set<string>>();
  private readonly socketSubSeq = new WeakMap<WebSocket, Map<string, number>>();

  constructor(acp: AcpClient, workspaces: WorkspaceService, options: SessionManagerOptions = {}) {
    this.acp = acp;
    this.workspaces = workspaces;
    this.initialMetaWaitMs = options.initialMetaWaitMs ?? 600;
    this.textIdleFinalizeMs = Math.max(0, options.textIdleFinalizeMs ?? 1500);
    this.maxIdleSessions = options.maxIdleSessions ?? 15;
    this.agySettingsPath = options.agySettingsPath;
    this.webuiSettingsPath = options.webuiSettingsPath;
    this.applyCliPermissions = options.applyCliPermissions ?? Boolean(options.agySettingsPath);
    this.attachments = options.attachments;
    this.turnMetrics = options.turnMetrics;
    this.brainRoots = options.brainRoots ?? [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    this.bootId = options.bootId;
    this.onTurnFinished = options.onTurnFinished;
    this.isSocketAuthorized = options.isSocketAuthorized;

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
          for (const [reqId] of s.pendingPermissions) {
            s.pendingPermissions.delete(reqId);
            this.broadcastGlobal({ type: 'permission_resolved', sessionId: s.sessionId, requestId: reqId });
          }
          for (const [reqId] of s.pendingElicitations) {
            s.pendingElicitations.delete(reqId);
            this.broadcastGlobal({ type: 'elicitation_resolved', sessionId: s.sessionId, requestId: reqId });
          }
          syncWaitTimer(s);
          if (s.isRunning) {
            s.lastError = status.error || 'ACP process disconnected';
            this.finalizeActiveTurn(s, 'failed');
            s.isRunning = false;
            s.turnStartedAt = null;
            s.activePromptCount = 0;
            s.stateVersion += 1;
            this.recordSessionStateVersion(s.sessionId, s.stateVersion);
            this.broadcastSession(s, {
              type: 'session_delta',
              sessionId: s.sessionId,
              patch: {
                kind: 'running_state',
                isRunning: false,
                lastError: s.lastError,
                stateVersion: s.stateVersion,
                turnStartedAt: null,
                serverNow: new Date().toISOString(),
              },
            });
          }
        }
      }
    });
  }

  registerSocket(ws: WebSocket): void {
    this.allSockets.add(ws);
    ws.on('close', () => {
      this.allSockets.delete(ws);
      this.socketDesiredSubs.delete(ws);
      this.socketSubSeq.delete(ws);
      for (const s of this.sessions.values()) {
        s.subscribers.delete(ws);
      }
    });
  }

  private bumpSocketSubSeq(ws: WebSocket, sessionId: string): number {
    let seqMap = this.socketSubSeq.get(ws);
    if (!seqMap) {
      seqMap = new Map<string, number>();
      this.socketSubSeq.set(ws, seqMap);
    }
    const next = (seqMap.get(sessionId) ?? 0) + 1;
    seqMap.set(sessionId, next);
    return next;
  }

  private isSocketSubDesired(ws: WebSocket, sessionId: string, expectedSeq?: number): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    const desired = this.socketDesiredSubs.get(ws);
    if (!desired || !desired.has(sessionId)) return false;
    if (expectedSeq !== undefined) {
      const currentSeq = this.socketSubSeq.get(ws)?.get(sessionId);
      if (currentSeq !== expectedSeq) return false;
    }
    return true;
  }

  private detachRevokedSessionSubscribers(state: ManagedSessionState): void {
    if (state.subscribers.size === 0) return;
    for (const ws of state.subscribers) {
      this.socketDesiredSubs.get(ws)?.delete(state.sessionId);
      this.bumpSocketSubSeq(ws, state.sessionId);
      this.sendWs(ws, {
        type: 'error',
        sessionId: state.sessionId,
        message: `Workspace is no longer in trustedWorkspaces allowlist: ${toNativePath(state.cwd)}`,
      });
    }
    state.subscribers.clear();
  }

  private cancelSessionPendingInteractions(state: ManagedSessionState): void {
    for (const [reqId, entry] of state.pendingPermissions.entries()) {
      state.pendingPermissions.delete(reqId);
      try {
        entry.respond({ outcome: { outcome: 'cancelled' } });
      } finally {
        this.broadcastGlobal({ type: 'permission_resolved', sessionId: state.sessionId, requestId: reqId });
      }
    }
    for (const [reqId, entry] of state.pendingElicitations.entries()) {
      state.pendingElicitations.delete(reqId);
      try {
        entry.respond({ action: 'cancel' });
      } finally {
        this.broadcastGlobal({ type: 'elicitation_resolved', sessionId: state.sessionId, requestId: reqId });
      }
    }
    syncWaitTimer(state);
  }

  private clearTextIdleTimer(sessionId: string): void {
    const existing = this.textFinalizeTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing.timer);
      this.textFinalizeTimers.delete(sessionId);
    }
  }

  private scheduleTextIdleFinalize(state: ManagedSessionState): void {
    if (this.textIdleFinalizeMs <= 0) {
      this.clearTextIdleTimer(state.sessionId);
      return;
    }
    const open = state.activeTurn?.lastOpenTextBlock;
    if (!open || open.provisionalFinalized) {
      this.clearTextIdleTimer(state.sessionId);
      return;
    }
    const targetMsgId = open.messageId;
    const targetBlockId = open.blockId;
    const targetLastChunkAtMs = open.lastChunkAtMs;
    const timerKey = `${targetMsgId}:${targetBlockId}:${targetLastChunkAtMs}`;
    // Preserve existing deadline when non-text session updates (e.g. usage_update, parallel tool_call_update) arrive (R24-02)
    if (this.textFinalizeTimers.get(state.sessionId)?.key === timerKey) {
      return;
    }
    this.clearTextIdleTimer(state.sessionId);
    const delayMs = Math.max(0, targetLastChunkAtMs + this.textIdleFinalizeMs - Date.now());
    const timer = setTimeout(() => {
      if (this.textFinalizeTimers.get(state.sessionId)?.timer === timer) {
        this.textFinalizeTimers.delete(state.sessionId);
      }
      if (this.sessions.get(state.sessionId) !== state || !state.isRunning) return;
      const currentOpen = state.activeTurn?.lastOpenTextBlock;
      if (
        !currentOpen ||
        currentOpen.provisionalFinalized ||
        currentOpen.messageId !== targetMsgId ||
        currentOpen.blockId !== targetBlockId ||
        currentOpen.lastChunkAtMs !== targetLastChunkAtMs
      ) {
        return;
      }
      if (!this.isCwdCurrentlyTrusted(state.cwd)) {
        this.revokeUntrustedSession(state);
        return;
      }
      const patches: SessionDeltaPatch[] = [];
      finalizeOpenTextBlock(state, patches, true);
      for (const patch of patches) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch,
        });
      }
    }, delayMs);
    timer.unref?.();
    this.textFinalizeTimers.set(state.sessionId, { timer, key: timerKey });
  }

  private revokeUntrustedSession(state: ManagedSessionState): void {
    this.clearTextIdleTimer(state.sessionId);
    this.detachRevokedSessionSubscribers(state);
    this.cancelSessionPendingInteractions(state);
    this.attachments?.revokeBySession(state.sessionId);
  }

  private assertSessionTrusted(state: ManagedSessionState) {
    try {
      return this.workspaces.assertTrusted(state.cwd);
    } catch (err) {
      this.revokeUntrustedSession(state);
      throw err;
    }
  }

  private isCwdCurrentlyTrusted(cwd: string): boolean {
    try {
      this.workspaces.assertTrusted(cwd);
      return true;
    } catch {
      return false;
    }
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
      if (this.sideChatSessionIds.has(sessionId)) continue;
      const rawCwd = item.cwd || '';
      const nativeCwd = rawCwd ? toNativePath(rawCwd) : '';
      const normCwd = nativeCwd ? normalizeWorkspacePath(nativeCwd) : '';
      if (nativeCwd) {
        this.knownSessionCwds.set(sessionId, nativeCwd);
      }
      const ws = normCwd ? trustedMap.get(normCwd) : undefined;
      const allowAny =
        typeof this.workspaces.allowsAnyWorkspace === 'function' && this.workspaces.allowsAnyWorkspace();
      const isTrustedWorkspace = Boolean(ws) || (allowAny && Boolean(nativeCwd));

      const active = this.sessions.get(sessionId);
      if (active && !isTrustedWorkspace) {
        this.revokeUntrustedSession(active);
      }

      if (!includeUntrusted && !isTrustedWorkspace) continue;
      if (filterNorm && normCwd !== filterNorm) continue;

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

  private recordSessionStateVersion(sessionId: string, version: number): void {
    const prev = this.lastSessionStateVersion.get(sessionId) ?? -1;
    const next = Math.max(prev, version);
    this.lastSessionStateVersion.delete(sessionId);
    this.lastSessionStateVersion.set(sessionId, next);
    if (this.lastSessionStateVersion.size > 500) {
      const oldest = this.lastSessionStateVersion.keys().next().value;
      if (oldest !== undefined) this.lastSessionStateVersion.delete(oldest);
    }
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

  private pruneCreateSessionIdempotency(nowMs: number): void {
    const ttlMs = 15 * 60 * 1000;
    for (const [key, entry] of this.createSessionIdempotency.entries()) {
      if (entry.status === 'created' && nowMs - entry.createdAt > ttlMs) {
        this.createSessionIdempotency.delete(key);
      }
    }
    if (this.createSessionIdempotency.size > 200) {
      for (const [key, entry] of this.createSessionIdempotency.entries()) {
        if (this.createSessionIdempotency.size <= 150) break;
        if (entry.status === 'created') {
          this.createSessionIdempotency.delete(key);
        }
      }
    }
  }

  async createSession(
    rawCwd: string,
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string },
    clientRequestId?: string
  ): Promise<SessionSnapshot> {
    const ws = this.workspaces.assertTrusted(rawCwd);
    const cleanReqId = clientRequestId?.trim() || undefined;
    if (cleanReqId) {
      this.pruneCreateSessionIdempotency(Date.now());
      const idemKey = `${ws.normalizedPath}:${cleanReqId}`;
      const existing = this.createSessionIdempotency.get(idemKey);
      if (existing) {
        if (existing.status === 'pending') {
          return existing.promise;
        }
        const liveState = this.sessions.get(existing.sessionId);
        if (liveState && !liveState.isReplaying && !this.loadingPromises.has(existing.sessionId)) {
          this.assertSessionTrusted(liveState);
          return this.buildSnapshot(liveState);
        }
        return { ...existing.snapshot, messages: existing.snapshot.messages.map((m) => cloneMessage(m, true)) };
      }

      const task = this.executeCreateSession(ws.path, initialPrefs).then(
        (snapshot) => {
          this.createSessionIdempotency.set(idemKey, {
            status: 'created',
            sessionId: snapshot.sessionId,
            cwd: snapshot.cwd,
            snapshot,
            createdAt: Date.now(),
          });
          return snapshot;
        },
        (err) => {
          if (this.createSessionIdempotency.get(idemKey)?.status === 'pending') {
            this.createSessionIdempotency.delete(idemKey);
          }
          throw err;
        }
      );
      this.createSessionIdempotency.set(idemKey, { status: 'pending', promise: task });
      return task;
    }

    return this.executeCreateSession(ws.path, initialPrefs);
  }

  async forkOrCreateSideSession(opts: {
    parentSessionId?: string;
    cwd: string;
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string };
  }): Promise<{ snapshot: SessionSnapshot; forked: boolean }> {
    const ws = this.workspaces.assertTrusted(opts.cwd);
    const parentId = opts.parentSessionId?.trim();

    if (parentId) {
      this.activeCreateSessionCount += 1;
      try {
        if (!this.loadedInCurrentAcp.has(parentId)) {
          await this.loadOrGetSession(parentId, ws.path).catch(() => {});
        }
        const resp = await this.acp.request<{
          sessionId?: string;
          modes?: AcpModesState;
          configOptions?: unknown[];
        }>('session/fork', {
          sessionId: parentId,
          cwd: ws.path,
        });
        if (resp?.sessionId) {
          const sideId = resp.sessionId;
          this.sideChatSessionIds.add(sideId);
          const state = this.createEmptyState(sideId, ws.path, 0);
          state.cwd = ws.path;
          state.title = '侧聊 /btw';
          this.knownSessionCwds.set(sideId, ws.path);
          this.recordSessionStateVersion(sideId, state.stateVersion);
          state.modes = resp.modes || state.modes;
          state.configOptions = normalizeConfigOptions(resp.configOptions);
          this.loadedInCurrentAcp.add(sideId);
          state.lastActiveAt = Date.now();
          this.sessions.set(sideId, state);
          this.evictIdleSessionsIfNeeded(sideId);

          await this.waitForInitialMeta(state, Math.min(this.initialMetaWaitMs, 400));
          await this.applyPreferredConfigOptions(
            state,
            { model: opts.initialPrefs?.model, thoughtLevel: opts.initialPrefs?.thoughtLevel },
            true
          );
          if (opts.initialPrefs?.mode && state.modes && state.modes.currentModeId !== opts.initialPrefs.mode) {
            await this.applyModeOnAcp(state, opts.initialPrefs.mode, false).catch(() => {});
          }
          return { snapshot: this.buildSnapshot(state), forked: true };
        }
      } catch {
        // Fallback cleanly to fresh isolated session below
      } finally {
        this.activeCreateSessionCount = Math.max(0, this.activeCreateSessionCount - 1);
      }
    }

    const snapshot = await this.executeCreateSession(ws.path, opts.initialPrefs);
    this.sideChatSessionIds.add(snapshot.sessionId);
    const st = this.sessions.get(snapshot.sessionId);
    if (st) st.title = '侧聊 /btw';
    return { snapshot: { ...snapshot, title: '侧聊 /btw' }, forked: false };
  }

  private async executeCreateSession(
    wsPath: string,
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string }
  ): Promise<SessionSnapshot> {
    this.activeCreateSessionCount += 1;
    try {
      const resp = await this.acp.request<{
        sessionId: string;
        modes?: AcpModesState;
        configOptions?: unknown[];
      }>('session/new', {
        cwd: wsPath,
        mcpServers: [],
      });

      const sessionId = resp.sessionId;
      const existing = this.sessions.get(sessionId);
      const prevHighest = this.lastSessionStateVersion.get(sessionId);
      const state = existing || this.createEmptyState(sessionId, wsPath, prevHighest !== undefined ? prevHighest + 1 : 0);
      state.cwd = wsPath;
      this.knownSessionCwds.set(sessionId, wsPath);
      this.recordSessionStateVersion(sessionId, state.stateVersion);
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
          await this.applyModeOnAcp(state, initialPrefs.mode, false).catch(() => {});
        }
      } else {
        await this.syncSessionModeFromSettings(state);
      }

      return this.buildSnapshot(state);
    } finally {
      this.activeCreateSessionCount = Math.max(0, this.activeCreateSessionCount - 1);
    }
  }

  hasAnyActiveWork(excludeSessionId?: string): boolean {
    if (this.activeCreateSessionCount > 0 || this.rehydratePromises.size > 0) return true;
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
    preferredConfig?: PreferredSessionConfig,
    messageLimit?: SessionMessageLimit
  ): Promise<SessionSnapshot> {
    // Check single-flight in-flight load FIRST so concurrent callers share the exact same reload/load lifecycle
    const inFlight = this.loadingPromises.get(sessionId);
    if (inFlight) {
      const state = await inFlight;
      this.assertSessionTrusted(state);
      return this.buildSnapshot(state, messageLimit);
    }

    const existing = this.sessions.get(sessionId);
    if (existing && !existing.isReplaying) {
      this.assertSessionTrusted(existing);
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
        return this.buildSnapshot(existing, messageLimit);
      }
    }

    const task = this.performLoadOrReload(sessionId, rawCwd, forceReload, preferredConfig).finally(() => {
      if (this.loadingPromises.get(sessionId) === task) {
        this.loadingPromises.delete(sessionId);
      }
    });
    this.loadingPromises.set(sessionId, task);
    const loadedState = await task;
    this.assertSessionTrusted(loadedState);
    return this.buildSnapshot(loadedState, messageLimit);
  }

  private async waitForInFlightLoad(sessionId: string): Promise<boolean> {
    const inFlight = this.loadingPromises.get(sessionId);
    if (!inFlight) return false;
    await inFlight;
    return true;
  }

  async getMessagesBefore(
    sessionId: string,
    beforeMessageId: string,
    limit = DEFAULT_SESSION_PAGE_LIMIT,
    rawCwd?: string
  ): Promise<SessionMessagesPage> {
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || DEFAULT_SESSION_PAGE_LIMIT)));
    const idx = beforeMessageId ? state.messages.findIndex((m) => m.id === beforeMessageId) : -1;
    const versionMeta = {
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
    if (idx === -1) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: state.messages.length > 0,
        cursorExpired: true,
        ...versionMeta,
      };
    }
    if (idx === 0) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: false,
        ...versionMeta,
      };
    }
    const start = Math.max(0, idx - safeLimit);
    return {
      messages: state.messages.slice(start, idx).map((m) => cloneMessage(m, true)),
      totalMessages: state.messages.length,
      hasMoreMessages: start > 0,
      ...versionMeta,
    };
  }

  async getToolCallDetail(
    sessionId: string,
    toolCallId: string,
    rawCwd?: string
  ): Promise<ToolCallItem | null> {
    if (!toolCallId) return null;
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const found = this.findToolCallInState(state, toolCallId);
    return found ? { ...found } : null;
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
  ): Promise<ManagedSessionState> {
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
        } finally {
          // Always clear registration after attempting close so a failed reload still rehydrates on next op (R01-07)
          this.loadedInCurrentAcp.delete(sessionId);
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
        rawCwd ?? previousState?.cwd,
        preservedSubscribers,
        mergedPreferred,
        Boolean(preservedPrefs),
        preservedModeId,
        previousState ? previousState.stateVersion + 1 : 0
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
    this.assertSessionTrusted(state);
    await this.waitForInFlightLoad(state.sessionId);
    const pendingClose = this.closingPromises.get(state.sessionId);
    if (pendingClose) {
      await pendingClose;
    }
    if (this.loadedInCurrentAcp.has(state.sessionId)) return;
    const existingRehydrate = this.rehydratePromises.get(state.sessionId);
    if (existingRehydrate) return existingRehydrate;

    const task = (async () => {
      const ws = this.assertSessionTrusted(state);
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
    preservedModeId?: string,
    initialStateVersion = 0
  ): Promise<ManagedSessionState> {
    const pendingClose = this.closingPromises.get(sessionId);
    if (pendingClose) {
      await pendingClose;
    }

    let authoritativeCwd = this.knownSessionCwds.get(sessionId);
    let knownTitle = this.knownTitles.get(sessionId) || '';
    if (!authoritativeCwd || !knownTitle) {
      const all = await this.listSessions(undefined, true);
      const found = all.find((s) => s.sessionId === sessionId);
      if (!found && !authoritativeCwd && !rawCwd) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (found?.cwd) {
        authoritativeCwd = found.cwd;
        this.knownSessionCwds.set(sessionId, found.cwd);
      }
      if (found?.title && found.title !== 'Untitled session') {
        knownTitle = found.title;
      }
    }

    if (authoritativeCwd && rawCwd && normalizeWorkspacePath(rawCwd) !== normalizeWorkspacePath(authoritativeCwd)) {
      throw new WorkspaceError(
        `Session workspace mismatch: requested ${toNativePath(rawCwd)} does not match session workspace`,
        403
      );
    }

    const resolvedCwd = authoritativeCwd || rawCwd || '';
    const ws = this.workspaces.assertTrusted(resolvedCwd);
    this.knownSessionCwds.set(sessionId, ws.path);
    const prevHighest = this.lastSessionStateVersion.get(sessionId);
    const monotonicInitVer = Math.max(initialStateVersion, prevHighest !== undefined ? prevHighest + 1 : 0);
    const state = this.createEmptyState(sessionId, ws.path, monotonicInitVer);
    this.recordSessionStateVersion(sessionId, state.stateVersion);
    state.title = knownTitle;
    if (preservedSubscribers) {
      for (const sub of preservedSubscribers) {
        if (sub.readyState === sub.OPEN) {
          const desired = this.socketDesiredSubs.get(sub);
          if (!desired || desired.has(sessionId)) {
            state.subscribers.add(sub);
          }
        }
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
      await Promise.all([
        this.waitForInitialMeta(state, this.initialMetaWaitMs),
        this.hydrateHistoricalUploadedImages(state),
        this.hydrateSessionTiming(state),
      ]);
      await this.applyPreferredConfigOptions(state, preferredConfig, callerTakesPrecedence);
      if (
        preservedModeId &&
        state.modes &&
        state.modes.currentModeId !== preservedModeId &&
        state.modes.availableModes.some((m) => m.id === preservedModeId)
      ) {
        await this.applyModeOnAcp(state, preservedModeId, false).catch(() => {});
      } else {
        await this.syncSessionModeFromSettings(state);
      }
      this.evictIdleSessionsIfNeeded(sessionId);
      if (state.subscribers.size > 0) {
        if (!this.isCwdCurrentlyTrusted(state.cwd)) {
          this.revokeUntrustedSession(state);
        }
      }
      if (state.subscribers.size > 0) {
        const snapshotCache = new Map<string, string>();
        for (const ws of state.subscribers) {
          if (ws.readyState !== ws.OPEN) {
            state.subscribers.delete(ws);
            continue;
          }
          const desired = this.socketDesiredSubs.get(ws);
          if (desired && !desired.has(sessionId)) {
            state.subscribers.delete(ws);
            continue;
          }
          const limit = this.subscriberLimits.get(ws) ?? 'auto';
          const cacheKey = limit === undefined ? 'all' : String(limit);
          let serialized = snapshotCache.get(cacheKey);
          if (!serialized) {
            serialized = JSON.stringify({
              type: 'session_snapshot',
              snapshot: this.buildSnapshot(state, limit),
              ...(this.bootId ? { bootId: this.bootId } : {}),
            } satisfies ServerWsMessage);
            snapshotCache.set(cacheKey, serialized);
          }
          ws.send(serialized);
        }
      }
      return state;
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
          !s.silentRehydrate &&
          !this.loadingPromises.has(s.sessionId) &&
          !this.rehydratePromises.has(s.sessionId) &&
          !this.closingPromises.has(s.sessionId) &&
          s.pendingPermissions.size === 0 &&
          s.pendingElicitations.size === 0 &&
          s.subscribers.size === 0
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    for (const st of candidates) {
      if (this.sessions.size <= this.maxIdleSessions) break;
      this.clearTextIdleTimer(st.sessionId);
      this.recordSessionStateVersion(st.sessionId, st.stateVersion);
      this.sessions.delete(st.sessionId);
      const wasLoadedInAcp = this.loadedInCurrentAcp.delete(st.sessionId);
      if (wasLoadedInAcp) {
        const closeTask = this.acp
          .request('session/close', { sessionId: st.sessionId }, 5_000)
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            if (this.closingPromises.get(st.sessionId) === closeTask) {
              this.closingPromises.delete(st.sessionId);
            }
          });
        this.closingPromises.set(st.sessionId, closeTask);
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    this.clearTextIdleTimer(sessionId);
    const state = this.sessions.get(sessionId);
    if (state) {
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
    }

    const pendingClose = this.closingPromises.get(sessionId);
    if (pendingClose) {
      await pendingClose;
      return;
    }

    const wasLoaded = this.loadedInCurrentAcp.delete(sessionId);
    if (!state && !wasLoaded) return;

    const closeTask = this.acp
      .request('session/close', { sessionId }, 10_000)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.closingPromises.get(sessionId) === closeTask) {
          this.closingPromises.delete(sessionId);
        }
      });
    this.closingPromises.set(sessionId, closeTask);
    await closeTask;
  }

  async subscribe(
    ws: WebSocket,
    sessionId: string,
    skipSnapshot = false,
    preferredConfig?: PreferredSessionConfig,
    messageLimit: SessionMessageLimit = 'auto'
  ): Promise<void> {
    if (ws.readyState !== ws.OPEN) return;
    const effectiveLimit: SessionMessageLimit = messageLimit === 0 ? undefined : messageLimit;
    this.subscriberLimits.set(ws, effectiveLimit);
    let desired = this.socketDesiredSubs.get(ws);
    if (!desired) {
      desired = new Set<string>();
      this.socketDesiredSubs.set(ws, desired);
    }
    desired.add(sessionId);
    const seq = this.bumpSocketSubSeq(ws, sessionId);

    const state = this.sessions.get(sessionId);
    if (state && !state.isReplaying && !this.loadingPromises.has(sessionId)) {
      this.assertSessionTrusted(state);
      if (!this.isSocketSubDesired(ws, sessionId, seq)) return;
      state.subscribers.add(ws);
      state.lastActiveAt = Date.now();
      if (!skipSnapshot) {
        this.sendWs(ws, { type: 'session_snapshot', snapshot: this.buildSnapshot(state, effectiveLimit) });
      }
      return;
    }
    const snapshot = await this.loadOrGetSession(sessionId, undefined, false, preferredConfig, effectiveLimit);
    if (!this.isSocketSubDesired(ws, sessionId, seq)) return;
    const loaded = this.sessions.get(sessionId);
    if (loaded) {
      this.assertSessionTrusted(loaded);
      loaded.subscribers.add(ws);
      loaded.lastActiveAt = Date.now();
    }
    if (!skipSnapshot) {
      this.sendWs(ws, { type: 'session_snapshot', snapshot });
    }
  }

  getCachedSnapshot(sessionId: string, messageLimit: SessionMessageLimit = 'auto'): SessionSnapshot | null {
    const state = this.sessions.get(sessionId);
    if (!state || state.isReplaying || this.loadingPromises.has(sessionId)) return null;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return null;
    }
    const effectiveLimit: SessionMessageLimit = messageLimit === 0 ? undefined : messageLimit;
    return this.buildSnapshot(state, effectiveLimit);
  }

  /**
   * Returns all currently pending permission approvals and elicitation forms across all loaded sessions
   * so freshly refreshed or reconnected clients immediately restore every waiting popup & badge.
   */
  getAllPendingInteractions(): {
    permissions: PendingPermission[];
    elicitations: PendingElicitation[];
  } {
    const permissions: PendingPermission[] = [];
    const elicitations: PendingElicitation[] = [];
    for (const s of this.sessions.values()) {
      if (!this.isCwdCurrentlyTrusted(s.cwd)) {
        this.revokeUntrustedSession(s);
        continue;
      }
      for (const entry of s.pendingPermissions.values()) {
        permissions.push(entry.permission);
      }
      for (const entry of s.pendingElicitations.values()) {
        elicitations.push(entry.elicitation);
      }
    }
    return { permissions, elicitations };
  }

  unsubscribe(ws: WebSocket, sessionId: string): void {
    this.socketDesiredSubs.get(ws)?.delete(sessionId);
    this.bumpSocketSubSeq(ws, sessionId);
    this.sessions.get(sessionId)?.subscribers.delete(ws);
  }

  async sendPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    clientMessageId?: string
  ): Promise<void> {
    const { completion } = await this.acceptAndStartPrompt(
      sessionId,
      text,
      images,
      attachmentIds,
      rawCwd,
      preferredConfig,
      clientMessageId
    );
    await completion;
  }

  private prunePromptIdempotency(nowMs: number): void {
    const ttlMs = 15 * 60 * 1000;
    for (const [key, entry] of this.promptIdempotency.entries()) {
      if (entry.status === 'completed' && nowMs - entry.completedAt > ttlMs) {
        this.promptIdempotency.delete(key);
      }
    }
    if (this.promptIdempotency.size > 500) {
      for (const [key, entry] of this.promptIdempotency.entries()) {
        if (this.promptIdempotency.size <= 400) break;
        if (entry.status === 'completed') {
          this.promptIdempotency.delete(key);
        }
      }
    }
  }

  /**
   * Validates inputs & every attachment upfront, auto-loads the session if evicted/unloaded,
   * deduplicates retries via `clientMessageId`, appends the user message, broadcasts
   * `message_append` + versioned `running_state`, and immediately returns an ACK while the
   * long-running ACP `session/prompt` turn runs asynchronously.
   */
  async acceptAndStartPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    clientMessageId?: string,
    options?: { skipPreCompact?: boolean }
  ): Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }> {
    const cleanIdemId = clientMessageId?.trim() || undefined;
    if (cleanIdemId) {
      this.prunePromptIdempotency(Date.now());
      const idemKey = `${sessionId}:${cleanIdemId}`;
      const existing = this.promptIdempotency.get(idemKey);
      if (existing) {
        const cachedState = this.sessions.get(sessionId);
        if (cachedState) {
          this.assertSessionTrusted(cachedState);
        } else {
          const knownCwd = this.knownSessionCwds.get(sessionId) || rawCwd;
          if (knownCwd) {
            this.workspaces.assertTrusted(knownCwd);
          }
        }
        if (existing.status === 'pending') {
          return existing.promise;
        }
        return {
          message: cloneMessage(existing.message),
          reloaded: existing.reloaded,
          stateVersion: existing.stateVersion,
          completion: existing.completion,
        };
      }

      const task = this.executeAcceptAndStartPrompt(
        sessionId,
        text,
        images,
        attachmentIds,
        rawCwd,
        preferredConfig
      ).then(
        (res) => {
          const runningEntry = {
            status: 'running' as const,
            message: cloneMessage(res.message),
            reloaded: res.reloaded,
            stateVersion: res.stateVersion,
            completion: res.completion,
            acceptedAt: Date.now(),
          };
          this.promptIdempotency.set(idemKey, runningEntry);
          void res.completion
            .catch(() => {})
            .finally(() => {
              const cur = this.promptIdempotency.get(idemKey);
              if (cur === runningEntry) {
                const finishedAt = Date.now();
                this.promptIdempotency.set(idemKey, {
                  status: 'completed',
                  message: cur.message,
                  reloaded: cur.reloaded,
                  stateVersion: cur.stateVersion,
                  completion: cur.completion,
                  acceptedAt: cur.acceptedAt,
                  completedAt: finishedAt,
                });
                this.prunePromptIdempotency(finishedAt);
              }
            });
          return res;
        },
        (err) => {
          if (this.promptIdempotency.get(idemKey)?.status === 'pending') {
            this.promptIdempotency.delete(idemKey);
          }
          throw err;
        }
      );

      this.promptIdempotency.set(idemKey, { status: 'pending', promise: task });
      return task;
    }

    return this.executeAcceptAndStartPrompt(
      sessionId,
      text,
      images,
      attachmentIds,
      rawCwd,
      preferredConfig,
      options
    );
  }

  private async executeAcceptAndStartPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    options?: { skipPreCompact?: boolean }
  ): Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }> {
    const trimmed = text.trim();
    const loadedAttachments: Array<{ meta: StoredAttachment; buf: Buffer }> = [];
    const pinnedAttachmentIds: string[] = [];
    let unpinned = false;
    const unpinAttachments = () => {
      if (unpinned || pinnedAttachmentIds.length === 0 || !this.attachments) return;
      unpinned = true;
      for (const attId of pinnedAttachmentIds) {
        this.attachments.unpin(attId);
      }
    };

    try {
      if (attachmentIds.length > 0) {
        if (!this.attachments) {
          throw new AttachmentError('附件存储不可用，无法发送包含附件的消息', 503);
        }
        const seen = new Set<string>();
        const missingItems: string[] = [];
        for (const id of attachmentIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const found = this.attachments.get(id);
          if (!found) {
            missingItems.push(id);
            continue;
          }
          const needsDiskPin =
            found.kind !== 'image' && !(found.isText && found.size <= INLINE_TEXT_MAX_BYTES);
          if (needsDiskPin && this.attachments.pin(found.attachmentId)) {
            pinnedAttachmentIds.push(found.attachmentId);
          }
          const buf = await this.attachments.readBuffer(found.attachmentId);
          if (!buf) {
            missingItems.push(`${found.name} (${found.attachmentId})`);
            continue;
          }
          loadedAttachments.push({ meta: found, buf });
        }
        if (missingItems.length > 0) {
          throw new AttachmentError(
            `以下附件已失效或无法读取，请重新上传后再发送：${missingItems.join('、')}`,
            400
          );
        }
      }

      if (!trimmed && images.length === 0 && loadedAttachments.length === 0) {
        throw new Error('Prompt cannot be empty');
      }

      // Share the same cold-load barrier with concurrent GET / subscribe so we never issue a duplicate session/load
      const waitedInFlightLoad = await this.waitForInFlightLoad(sessionId);

      // Auto-load session when not yet in memory (e.g. after server restart or idle eviction)
      let reloaded = waitedInFlightLoad;
      let state = this.sessions.get(sessionId);
      if (!state) {
        reloaded = true;
        await this.loadOrGetSession(sessionId, rawCwd, false, preferredConfig);
        state = this.sessions.get(sessionId);
        if (!state) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
      } else {
        this.assertSessionTrusted(state);
      }

      // Auto-rehydrate session in ACP if the child process restarted or recycled (also validates trust)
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

      const inflightCompact = !options?.skipPreCompact ? this.compactPromises.get(sessionId) : undefined;
      const preCompactOver =
        !options?.skipPreCompact &&
        !inflightCompact &&
        !state.isRunning &&
        state.activePromptCount === 0
          ? this.isAutoCompactOverLimit(state)
          : null;
      const shouldRouteViaCompact = Boolean(inflightCompact || preCompactOver);

      // Build ACP prompt content blocks + lightweight lazy-loaded UI blocks using pre-validated buffers
      const promptBlocks: Array<Record<string, unknown>> = [];
      const uiBlocks: ChatBlock[] = [];
      const localTextsToSuppress: string[] = [];

      if (trimmed) {
        promptBlocks.push({ type: 'text', text: trimmed });
        uiBlocks.push({ id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'text', text: trimmed });
        if (!shouldRouteViaCompact) {
          localTextsToSuppress.push(trimmed);
        }
      }

      for (const img of images) {
        if (!img.data || !img.mimeType) continue;
        promptBlocks.push({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType,
        });
        const stored = this.attachments?.saveBase64Sync(img.data, img.name, img.mimeType);
        if (stored) {
          uiBlocks.push({
            id: `blk_${crypto.randomBytes(5).toString('hex')}`,
            kind: 'image',
            mimeType: stored.mimeType,
            attachmentId: stored.attachmentId,
            name: stored.name,
            size: stored.size,
          });
        } else {
          uiBlocks.push({
            id: `blk_${crypto.randomBytes(5).toString('hex')}`,
            kind: 'image',
            mimeType: img.mimeType,
            data: img.data,
            name: img.name,
          });
        }
      }

      for (const { meta: att, buf } of loadedAttachments) {
        if (att.kind === 'image') {
          promptBlocks.push({
            type: 'image',
            data: buf.toString('base64'),
            mimeType: att.mimeType,
          });
          uiBlocks.push({
            id: `blk_${crypto.randomBytes(5).toString('hex')}`,
            kind: 'image',
            mimeType: att.mimeType,
            attachmentId: att.attachmentId,
            name: att.name,
            size: att.size,
          });
        } else {
          if (att.isText && att.size <= INLINE_TEXT_MAX_BYTES) {
            const fileText = buf.toString('utf8');
            const fileUri = `file:///${att.diskPath.replace(/\\/g, '/').replace(/^\/+/, '')}`;
            promptBlocks.push({
              type: 'resource',
              resource: {
                uri: fileUri,
                mimeType: att.mimeType,
                text: fileText,
              },
            });
          } else {
            const refNote = `[用户上传了附件「${att.name}」（${att.mimeType}，${formatAttachmentBytes(att.size)}），已保存至临时路径：${att.diskPath}。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。]`;
            promptBlocks.push({ type: 'text', text: refNote });
            if (!shouldRouteViaCompact) {
              localTextsToSuppress.push(refNote);
            }
          }
          uiBlocks.push({
            id: `blk_${crypto.randomBytes(5).toString('hex')}`,
            kind: 'file',
            attachmentId: att.attachmentId,
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
            isText: att.isText,
          });
        }
      }

      if (promptBlocks.length === 0) {
        throw new Error('Prompt cannot be empty');
      }

      // Record user message immediately so HTTP 202 ACK and WS subscribers share the exact message id
      const promptStartMs = Date.now();
      const promptStartIso = new Date(promptStartMs).toISOString();
      if (state.activeTurn) {
        this.clearTextIdleTimer(sessionId);
        const preSteerPatches: SessionDeltaPatch[] = [];
        finalizeOpenTextBlock(state, preSteerPatches);
        finalizeOpenThoughtBlock(state, preSteerPatches, promptStartMs);
        for (const patch of preSteerPatches) {
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId,
            patch,
          });
        }
      }
      const userTurnIndex = state.messages.filter((m) => m.role === 'user').length;
      const userMsg: ChatMessage = {
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        role: 'user',
        timestamp: promptStartIso,
        timingSource: 'live',
        blocks: uiBlocks,
      };
      const userTextHash = hashPromptText(getUserMessageText(userMsg));
      state.messages.push(userMsg);
      if (!state.activeTurn) {
        state.activeTurn = {
          startedAtMs: promptStartMs,
          startedAtIso: promptStartIso,
          userMessageIds: [userMsg.id],
          userTurnIndices: [userTurnIndex],
          userTextHashes: [userTextHash],
          userSentAts: [promptStartIso],
          assistantMessageIds: [],
          waitMsAccumulated: 0,
          waitingSinceMs: null,
          wasCancelled: false,
          hadError: false,
          lastStopReason: null,
          reasoningStartedAtMs: promptStartMs,
          runningToolIds: new Set(),
          firstTokenAtMs: null,
          waitAtFirstTokenMs: 0,
          toolBusySinceMs: null,
          toolBusyMsAccumulated: 0,
          lastUsage: null,
          lastOpenTextBlock: null,
          lastOpenThoughtBlock: null,
        };
        state.turnStartedAt = promptStartIso;
      } else {
        state.activeTurn.userMessageIds.push(userMsg.id);
        state.activeTurn.userTurnIndices.push(userTurnIndex);
        state.activeTurn.userTextHashes.push(userTextHash);
        state.activeTurn.userSentAts.push(promptStartIso);
        if (state.activeTurn.runningToolIds.size === 0 && !state.activeTurn.lastOpenThoughtBlock) {
          state.activeTurn.reasoningStartedAtMs = promptStartMs;
        }
      }
      for (const localText of localTextsToSuppress) {
        state.pendingLocalPromptTexts.push(localText);
      }
      state.lastActiveAt = promptStartMs;
      state.lastError = null;
      state.activePromptCount += 1;
      state.isRunning = true;
      state.stateVersion += 1;
      this.recordSessionStateVersion(sessionId, state.stateVersion);
      const acceptedStateVersion = state.stateVersion;

      const acceptedMessage = cloneMessage(userMsg);
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: { kind: 'message_append', message: acceptedMessage },
      });
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: {
          kind: 'running_state',
          isRunning: true,
          lastError: null,
          stateVersion: acceptedStateVersion,
          turnStartedAt: state.turnStartedAt ?? promptStartIso,
          serverNow: promptStartIso,
        },
      });

      const completion = (async () => {
        try {
          if (shouldRouteViaCompact) {
            let compactTask = inflightCompact ?? this.compactPromises.get(sessionId);
            if (!compactTask) {
              if (preCompactOver) {
                console.log(
                  `[compact] Pre-prompt auto-compacting session=${sessionId} (used=${preCompactOver.used} >= configuredLimit=${preCompactOver.limitOverride})`
                );
              }
              compactTask = this.executeCompactionCore(state, true).finally(() => {
                if (this.compactPromises.get(sessionId) === compactTask) {
                  this.compactPromises.delete(sessionId);
                }
              });
              this.compactPromises.set(sessionId, compactTask);
            }
            const compacted = await compactTask;
            if (!state.activeTurn?.wasCancelled) {
              const forwarded = await this.executeAcceptAndStartPrompt(
                compacted.snapshot.sessionId,
                text,
                images,
                attachmentIds,
                state.cwd,
                preferredConfig,
                { skipPreCompact: true }
              );
              unpinAttachments();
              void forwarded.completion.catch(() => {});
            }
            return;
          }

          // No timeout: long-running agent tasks can run for tens of minutes
          const promptRes = await this.acp.request<{ stopReason?: unknown; usage?: Record<string, unknown> } | undefined>(
            'session/prompt',
            { sessionId, prompt: promptBlocks },
            0
          );
          if (state.activeTurn) {
            const rawStopReason =
              promptRes && typeof promptRes === 'object' && typeof promptRes.stopReason === 'string'
                ? promptRes.stopReason.trim().toLowerCase()
                : '';
            state.activeTurn.lastStopReason = rawStopReason || null;
            const usage = promptRes && typeof promptRes === 'object' ? normalizeAcpPromptUsage(promptRes.usage) : null;
            if (usage) {
              state.activeTurn.lastUsage = usage;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const expectedCompactCancel =
            (Boolean(state.activeTurn?.autoCompactTriggered) || this.compactPromises.has(sessionId)) &&
            Boolean(state.activeTurn?.wasCancelled) &&
            /cancel|abort/i.test(msg);
          if (expectedCompactCancel) {
            state.lastError = null;
          } else {
            state.lastError = msg;
            if (state.activeTurn) {
              state.activeTurn.hadError = true;
            }
            this.broadcastSession(state, { type: 'error', sessionId, message: msg });
          }
        } finally {
          const turnAutoCompactTriggered = Boolean(state.activeTurn?.autoCompactTriggered);
          const turnStopReason = state.activeTurn?.lastStopReason ?? null;
          unpinAttachments();
          state.activePromptCount = Math.max(0, state.activePromptCount - 1);
          state.isRunning = state.activePromptCount > 0;
          state.lastActiveAt = Date.now();
          if (!state.isRunning) {
            state.pendingLocalPromptTexts.length = 0;
            this.finalizeActiveTurn(state);
          }
          state.stateVersion += 1;
          this.recordSessionStateVersion(sessionId, state.stateVersion);
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId,
            patch: {
              kind: 'running_state',
              isRunning: state.isRunning,
              lastError: state.lastError,
              stateVersion: state.stateVersion,
              turnStartedAt: state.isRunning ? (state.turnStartedAt ?? null) : null,
              serverNow: new Date().toISOString(),
            },
          });
          const stoppedMidTurnForCompact =
            !state.isRunning && turnAutoCompactTriggered && turnStopReason !== 'end_turn';
          if (!state.isRunning && (!state.lastError || stoppedMidTurnForCompact)) {
            this.onTurnFinished?.(sessionId);
            this.maybeTriggerAutoCompact(state, stoppedMidTurnForCompact);
          }
        }
      })();

      return { message: acceptedMessage, reloaded, stateVersion: acceptedStateVersion, completion };
    } catch (err) {
      unpinAttachments();
      throw err;
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.detachRevokedSessionSubscribers(state);
    }
    const turn = state.activeTurn;
    const prevCancelled = turn?.wasCancelled ?? false;
    if (turn) {
      turn.wasCancelled = true;
    }
    this.cancelSessionPendingInteractions(state);
    try {
      await this.acp.notify('session/cancel', { sessionId });
    } catch (err) {
      if (turn && state.activeTurn === turn) {
        turn.wasCancelled = prevCancelled;
      }
      throw err;
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.waitForInFlightLoad(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    this.assertSessionTrusted(state);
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
    if (isModelChange && this.applyContextLimitOverride(state) && state.usage) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: { kind: 'usage_update', usage: state.usage },
      });
    }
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

  private async applyModeOnAcp(state: ManagedSessionState, modeId: string, broadcast = true): Promise<void> {
    await this.acp.request('session/set_mode', { sessionId: state.sessionId, modeId });
    state.lastActiveAt = Date.now();
    if (state.modes) {
      state.modes = { ...state.modes, currentModeId: modeId };
      if (broadcast) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch: { kind: 'metadata_update', modes: state.modes },
        });
      }
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.waitForInFlightLoad(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    this.assertSessionTrusted(state);
    await this.ensureSessionLoadedInAcp(state);
    await this.applyModeOnAcp(state, modeId, true);
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    if (outcome === 'selected') {
      this.assertSessionTrusted(state);
    }
    const entry = state.pendingPermissions.get(requestId);
    if (!entry) return false;

    state.pendingPermissions.delete(requestId);
    syncWaitTimer(state);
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
    if (action === 'accept') {
      this.assertSessionTrusted(state);
    }
    const entry = state.pendingElicitations.get(requestId);
    if (!entry) return false;

    state.pendingElicitations.delete(requestId);
    syncWaitTimer(state);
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

    const patches = applyAcpSessionUpdate(state, updateObj, this.attachments);
    for (const patch of patches) {
      if (patch.kind === 'usage_update') {
        this.rawUsageMap.set(sessionId, { ...patch.usage });
        this.applyContextLimitOverride(state);
        if (state.usage) {
          patch.usage = state.usage;
        }
      }
    }
    if (state.isReplaying || state.silentRehydrate) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }

    for (const patch of patches) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch,
      });
    }
    this.maybeInitiateMidTurnAutoCompact(state);
    if (state.activeTurn?.lastOpenTextBlock && !state.activeTurn.lastOpenTextBlock.provisionalFinalized) {
      this.scheduleTextIdleFinalize(state);
    } else {
      this.clearTextIdleTimer(sessionId);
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
      if (!this.isCwdCurrentlyTrusted(state.cwd)) {
        this.revokeUntrustedSession(state);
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
      syncWaitTimer(state);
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
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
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
      } else if (
        settings.toolPermission === 'always-proceed' &&
        !decision.matchedRule &&
        !/unresolvable symlink/i.test(decision.reason)
      ) {
        // Turbo mode (`toolPermission: always-proceed`): auto-approve unless blocked by deny/ask rules
        const allowOnce = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once');
        if (allowOnce) {
          console.log(
            `[permission] auto-allowed turbo (always-proceed) tool=${resolvedName || resolvedKind || 'unknown'} session=${sessionId}`
          );
          evt.respond({ outcome: { outcome: 'selected', optionId: allowOnce.optionId } });
          return;
        }
      } else if (/Unparseable|Unsupported|Invalid/i.test(decision.reason)) {
        console.warn(
          `[permission] config warning (${decision.matchedRule || 'rule'}): ${decision.reason}; requiring manual approval for session=${sessionId}`
        );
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
    syncWaitTimer(state);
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
    await this.applyModeOnAcp(state, targetMode, false).catch(() => {});
  }

  /**
   * Restores historical uploaded image cards for sessions reloaded via `session/load`.
   * Official `agy acp` omits image blocks when replaying `user_message_chunk`, while persisting
   * the user's images under `~/.gemini/antigravity(-cli)/brain/<uuid>/.user_uploaded/` and recording
   * turn-to-image links in `transcript_full.jsonl` / `transcript.jsonl`.
   * Images are registered lazily by read-only path reference (zero image bytes read until clicked).
   */
  private async hydrateHistoricalUploadedImages(state: ManagedSessionState): Promise<void> {
    if (!this.attachments || !SESSION_UUID_RE.test(state.sessionId)) return;

    try {
      for (const brainRoot of this.brainRoots) {
        const sessionDir = path.join(brainRoot, state.sessionId);
        const uploadDir = path.join(sessionDir, '.user_uploaded');
        let realUploadDir: string;
        try {
          const st = await fsp.stat(uploadDir);
          if (!st.isDirectory()) continue;
          realUploadDir = await fsp.realpath(uploadDir);
        } catch {
          continue;
        }

        const logsDir = path.join(sessionDir, '.system_generated', 'logs');
        const fullTranscript = path.join(logsDir, 'transcript_full.jsonl');
        const compactTranscript = path.join(logsDir, 'transcript.jsonl');
        const transcriptPath = fs.existsSync(fullTranscript)
          ? fullTranscript
          : fs.existsSync(compactTranscript)
            ? compactTranscript
            : null;
        if (!transcriptPath) continue;

        const records = await extractTranscriptImageRecords(transcriptPath);
        if (records.length === 0) continue;

        const userMessages = state.messages.filter((m) => m.role === 'user');
        if (userMessages.length === 0) return;

        let cursor = 0;
        for (const rec of records) {
          const reqNorm = normalizePromptText(rec.requestText);
          let matchIdx = -1;

          // Pass 1: exact normalized text match from cursor forward (disambiguate duplicate short prompts by closest userTurnIndex)
          let bestExactDist = Number.POSITIVE_INFINITY;
          for (let i = cursor; i < userMessages.length; i++) {
            if (getUserMessageText(userMessages[i]) === reqNorm) {
              const dist = Math.abs(i - rec.userTurnIndex);
              if (dist < bestExactDist) {
                bestExactDist = dist;
                matchIdx = i;
              }
            }
          }

          // Pass 2: prefix match fallback for long prompts
          if (matchIdx === -1 && reqNorm.length >= 24) {
            const reqPrefix = reqNorm.slice(0, 80);
            for (let i = cursor; i < userMessages.length; i++) {
              const msgText = getUserMessageText(userMessages[i]);
              if (msgText.length >= 24 && (msgText.startsWith(reqPrefix) || reqNorm.startsWith(msgText.slice(0, 80)))) {
                matchIdx = i;
                break;
              }
            }
          }

          if (matchIdx === -1) continue;
          cursor = matchIdx + 1;
          const targetMsg = userMessages[matchIdx];

          for (const rawPath of rec.imagePaths) {
            try {
              const nativePath = toNativePath(rawPath);
              if (!nativePath) continue;
              const realImg = await fsp.realpath(nativePath);
              const rel = path.relative(realUploadDir, realImg);
              if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
                continue;
              }
              const st = await fsp.stat(realImg);
              if (!st.isFile()) continue;

              const stored = this.attachments.registerReadOnlyImage(realImg, st.size, path.basename(realImg), {
                workspacePath: state.cwd,
                sessionId: state.sessionId,
              });
              if (!stored) continue;

              const alreadyAttached = targetMsg.blocks.some(
                (b) => b.kind === 'image' && b.attachmentId === stored.attachmentId
              );
              if (!alreadyAttached) {
                targetMsg.blocks.push({
                  id: `blk_${crypto.randomBytes(5).toString('hex')}`,
                  kind: 'image',
                  mimeType: stored.mimeType,
                  attachmentId: stored.attachmentId,
                  name: stored.name,
                  size: stored.size,
                });
              }
            } catch {
              // Skip missing or inaccessible image files gracefully
            }
          }
        }
        return;
      }
    } catch {
      // Never fail session load due to optional historical image hydration
    }
  }

  private finalizeActiveTurn(state: ManagedSessionState, forcedStatus?: TurnFinishStatus): void {
    this.clearTextIdleTimer(state.sessionId);
    const turn = state.activeTurn;
    if (!turn) return;
    const endMs = Date.now();
    const endIso = new Date(endMs).toISOString();
    const openThoughtPatches: SessionDeltaPatch[] = [];
    finalizeOpenThoughtBlock(state, openThoughtPatches, endMs);
    for (const patch of openThoughtPatches) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch,
      });
    }
    syncWaitTimer(state, endMs);
    syncToolBusyTimer(state, endMs);
    const durationMs = Math.max(0, endMs - turn.startedAtMs);
    const waitMs = getCurrentWaitMs(turn, endMs);
    const activeModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const requestMetrics = buildTurnRequestMetrics(turn, endMs, durationMs, waitMs, activeModel);
    const isCancelledStopReason =
      turn.lastStopReason === 'cancelled' || turn.lastStopReason === 'canceled';
    const turnStatus: TurnFinishStatus =
      forcedStatus ??
      (isCancelledStopReason
        ? 'cancelled'
        : turn.hadError || state.lastError
          ? 'failed'
          : turn.lastStopReason
            ? 'completed'
            : turn.wasCancelled
              ? 'cancelled'
              : 'completed');

    const turnAssistantMsgs: ChatMessage[] = [];
    for (const msgId of turn.assistantMessageIds) {
      const m = state.messages.find((item) => item.id === msgId);
      if (m) turnAssistantMsgs.push(m);
    }

    // Freeze any still-open tool timers in this turn so aborted/disconnected tools don't spin forever
    for (const msg of turnAssistantMsgs) {
      for (const blk of msg.blocks) {
        if (blk.kind !== 'tool') continue;
        const t = blk.tool;
        if (!t.completedAt && t.startedAt) {
          const startMs = Date.parse(t.startedAt);
          const toolDur = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0;
          const nextStatus =
            isTerminalToolStatus(t.status)
              ? t.status
              : turnStatus === 'cancelled'
                ? 'cancelled'
                : turnStatus === 'failed'
                  ? 'failed'
                  : 'completed';
          blk.tool = {
            ...t,
            status: nextStatus,
            completedAt: endIso,
            durationMs: toolDur,
          };
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId: state.sessionId,
            patch: { kind: 'tool_upsert', messageId: msg.id, tool: blk.tool },
          });
        }
      }
    }

    const lastAssistantMsg = turnAssistantMsgs[turnAssistantMsgs.length - 1];
    if (lastAssistantMsg) {
      lastAssistantMsg.completedAt = endIso;
      lastAssistantMsg.durationMs = durationMs;
      lastAssistantMsg.waitMs = waitMs;
      lastAssistantMsg.timingSource = 'live';
      lastAssistantMsg.turnStatus = turnStatus;
      if (requestMetrics) {
        lastAssistantMsg.metrics = requestMetrics;
      }

      let lastTextIdx = -1;
      let lastToolIdx = -1;
      for (let i = 0; i < lastAssistantMsg.blocks.length; i++) {
        const b = lastAssistantMsg.blocks[i];
        if (b.kind === 'text') lastTextIdx = i;
        else if (b.kind === 'tool') lastToolIdx = i;
      }

      let finalBlockMeta:
        | {
            blockId: string;
            timestamp: string;
            elapsedMs: number;
            waitMs: number;
            isTurnFinal: boolean;
            timingSource: 'live';
          }
        | undefined;

      if (lastTextIdx !== -1 && lastTextIdx > lastToolIdx) {
        const finalBlk = lastAssistantMsg.blocks[lastTextIdx] as Extract<ChatBlock, { kind: 'text' }>;
        finalBlk.timestamp = endIso;
        finalBlk.elapsedMs = durationMs;
        finalBlk.waitMs = waitMs;
        finalBlk.isTurnFinal = true;
        finalBlk.timingSource = 'live';
        finalBlockMeta = {
          blockId: finalBlk.id,
          timestamp: endIso,
          elapsedMs: durationMs,
          waitMs,
          isTurnFinal: true,
          timingSource: 'live',
        };
      }

      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch: {
          kind: 'message_meta_update',
          messageId: lastAssistantMsg.id,
          messageMeta: {
            completedAt: endIso,
            durationMs,
            waitMs,
            timingSource: 'live',
            turnStatus,
            ...(requestMetrics ? { metrics: requestMetrics } : {}),
          },
          ...(finalBlockMeta ? { blockMeta: finalBlockMeta } : {}),
        },
      });
    }

    // Persist zero-plaintext metrics into local LRU cache
    if (this.turnMetrics && turn.userTurnIndices.length > 0) {
      const textBlocks: StoredTextBlockMetric[] = [];
      const thoughtBlocks: StoredThoughtBlockMetric[] = [];
      const tools: StoredToolMetric[] = [];
      for (const msg of turnAssistantMsgs) {
        for (const blk of msg.blocks) {
          if (blk.kind === 'text' && blk.timestamp && blk.elapsedMs !== undefined) {
            textBlocks.push({
              timestamp: blk.timestamp,
              elapsedMs: blk.elapsedMs,
              waitMs: blk.waitMs ?? 0,
              ...(blk.isTurnFinal ? { isTurnFinal: true } : {}),
            });
          } else if (blk.kind === 'thought' && blk.startedAt) {
            thoughtBlocks.push({
              startedAt: blk.startedAt,
              ...(blk.completedAt ? { completedAt: blk.completedAt } : {}),
              ...(blk.durationMs !== undefined ? { durationMs: blk.durationMs } : {}),
            });
          } else if (blk.kind === 'tool' && blk.tool.startedAt) {
            tools.push({
              toolCallId: blk.tool.toolCallId,
              startedAt: blk.tool.startedAt,
              ...(blk.tool.completedAt ? { completedAt: blk.tool.completedAt } : {}),
              ...(blk.tool.durationMs !== undefined ? { durationMs: blk.tool.durationMs } : {}),
            });
          }
        }
      }
      const steeringPrompts: StoredSteeringPromptMetric[] = [];
      for (let i = 1; i < turn.userTurnIndices.length; i++) {
        steeringPrompts.push({
          userTurnIndex: turn.userTurnIndices[i],
          textHash: turn.userTextHashes[i],
          sentAt: turn.userSentAts[i],
        });
      }
      this.turnMetrics.recordTurn({
        sessionId: state.sessionId,
        userTurnIndex: turn.userTurnIndices[0],
        textHash: turn.userTextHashes[0],
        sentAt: turn.userSentAts[0],
        ...(steeringPrompts.length > 0 ? { steeringPrompts } : {}),
        completedAt: endIso,
        durationMs,
        waitMs,
        status: turnStatus,
        textBlocks,
        ...(thoughtBlocks.length > 0 ? { thoughtBlocks } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(requestMetrics ? { metrics: requestMetrics } : {}),
      });
    }

    state.activeTurn = null;
    state.turnStartedAt = null;
  }

  private async hydrateSessionTiming(state: ManagedSessionState): Promise<void> {
    try {
      const userPositions: number[] = [];
      for (let i = 0; i < state.messages.length; i++) {
        if (state.messages[i].role === 'user') userPositions.push(i);
      }
      if (userPositions.length === 0) return;

      const userHashes = userPositions.map((pos) => hashPromptText(getUserMessageText(state.messages[pos])));

      // Layer 1: WebUI local exact cache (.agy-webui.turn-metrics.json)
      const cachedTurns = this.turnMetrics?.getSessionMetrics(state.sessionId) ?? [];
      const claimedUserTurns = new Set<number>();
      if (cachedTurns.length > 0) {
        this.applyCachedMetricsToState(state, userPositions, userHashes, cachedTurns, claimedUserTurns);
      }

      // Layer 2: CLI transcript.jsonl streaming backfill for any remaining un-hydrated turns
      const hasUnmatchedUsers = userPositions.some((_, idx) => !claimedUserTurns.has(idx));
      if (!hasUnmatchedUsers || !SESSION_UUID_RE.test(state.sessionId)) return;

      for (const brainRoot of this.brainRoots) {
        const logsDir = path.join(brainRoot, state.sessionId, '.system_generated', 'logs');
        const compactTranscript = path.join(logsDir, 'transcript.jsonl');
        const fullTranscript = path.join(logsDir, 'transcript_full.jsonl');
        const transcriptPath = fs.existsSync(compactTranscript)
          ? compactTranscript
          : fs.existsSync(fullTranscript)
            ? fullTranscript
            : null;
        if (!transcriptPath) continue;

        const transcriptTurns = await extractTranscriptTimingRecords(transcriptPath);
        if (transcriptTurns.length > 0) {
          this.applyTranscriptTimingToState(state, userPositions, transcriptTurns, claimedUserTurns);
        }
        return;
      }
    } catch {
      // Never fail session load due to optional timing hydration
    }
  }

  private applyCachedMetricsToState(
    state: ManagedSessionState,
    userPositions: number[],
    userHashes: string[],
    cachedTurns: StoredTurnMetric[],
    claimedUserTurns: Set<number>
  ): void {
    for (const entry of cachedTurns) {
      let openerIdx = -1;
      if (
        entry.userTurnIndex < userPositions.length &&
        !claimedUserTurns.has(entry.userTurnIndex) &&
        userHashes[entry.userTurnIndex] === entry.textHash
      ) {
        openerIdx = entry.userTurnIndex;
      } else {
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < userPositions.length; i++) {
          if (claimedUserTurns.has(i)) continue;
          if (userHashes[i] === entry.textHash) {
            const dist = Math.abs(i - entry.userTurnIndex);
            if (dist < bestDist) {
              bestDist = dist;
              openerIdx = i;
            }
          }
        }
      }
      if (openerIdx === -1) continue;

      claimedUserTurns.add(openerIdx);
      const openerMsg = state.messages[userPositions[openerIdx]];
      if (!openerMsg.timestamp) {
        openerMsg.timestamp = entry.sentAt;
        openerMsg.timingSource = 'cache';
      }

      let lastTurnUserIdx = openerIdx;
      if (entry.steeringPrompts) {
        for (const sp of entry.steeringPrompts) {
          const offset = sp.userTurnIndex - entry.userTurnIndex;
          const candidateIdx = openerIdx + offset;
          if (
            candidateIdx > lastTurnUserIdx &&
            candidateIdx < userPositions.length &&
            !claimedUserTurns.has(candidateIdx) &&
            userHashes[candidateIdx] === sp.textHash
          ) {
            claimedUserTurns.add(candidateIdx);
            lastTurnUserIdx = candidateIdx;
            const steerMsg = state.messages[userPositions[candidateIdx]];
            if (!steerMsg.timestamp) {
              steerMsg.timestamp = sp.sentAt;
              steerMsg.timingSource = 'cache';
            }
          }
        }
      }

      const startMsgIdx = userPositions[openerIdx] + 1;
      const endMsgIdx =
        lastTurnUserIdx + 1 < userPositions.length ? userPositions[lastTurnUserIdx + 1] : state.messages.length;
      const assistantMsgs: ChatMessage[] = [];
      for (let mIdx = startMsgIdx; mIdx < endMsgIdx; mIdx++) {
        if (state.messages[mIdx].role === 'assistant') {
          assistantMsgs.push(state.messages[mIdx]);
        }
      }
      if (assistantMsgs.length === 0) continue;

      const textBlocks: Array<Extract<ChatBlock, { kind: 'text' }>> = [];
      const thoughtBlocks: Array<Extract<ChatBlock, { kind: 'thought' }>> = [];
      const toolMap = new Map<string, StoredToolMetric>();
      if (entry.tools) {
        for (const t of entry.tools) {
          toolMap.set(t.toolCallId, t);
        }
      }
      for (const aMsg of assistantMsgs) {
        for (const blk of aMsg.blocks) {
          if (blk.kind === 'text') {
            textBlocks.push(blk);
          } else if (blk.kind === 'thought') {
            thoughtBlocks.push(blk);
          } else if (blk.kind === 'tool' && toolMap.size > 0) {
            const tm = toolMap.get(blk.tool.toolCallId);
            if (tm && !blk.tool.startedAt) {
              blk.tool.startedAt = tm.startedAt;
              if (tm.completedAt) blk.tool.completedAt = tm.completedAt;
              if (tm.durationMs !== undefined) blk.tool.durationMs = tm.durationMs;
            }
          }
        }
      }

      if (thoughtBlocks.length > 0 && entry.thoughtBlocks && entry.thoughtBlocks.length > 0) {
        const count = Math.min(thoughtBlocks.length, entry.thoughtBlocks.length);
        const blockOffset = thoughtBlocks.length - count;
        const metricOffset = entry.thoughtBlocks.length - count;
        for (let i = 0; i < count; i++) {
          const blk = thoughtBlocks[blockOffset + i];
          const tm = entry.thoughtBlocks[metricOffset + i];
          if (!blk.startedAt) {
            blk.startedAt = tm.startedAt;
            if (tm.completedAt) blk.completedAt = tm.completedAt;
            if (tm.durationMs !== undefined) blk.durationMs = tm.durationMs;
          }
        }
      }

      if (textBlocks.length > 0 && entry.textBlocks.length > 0) {
        const count = Math.min(textBlocks.length, entry.textBlocks.length);
        const blockOffset = textBlocks.length - count;
        const metricOffset = entry.textBlocks.length - count;
        for (let i = 0; i < count; i++) {
          const blk = textBlocks[blockOffset + i];
          const tb = entry.textBlocks[metricOffset + i];
          if (!blk.timingSource) {
            blk.timestamp = tb.timestamp;
            blk.elapsedMs = tb.elapsedMs;
            blk.waitMs = tb.waitMs;
            blk.isTurnFinal = Boolean(tb.isTurnFinal);
            blk.timingSource = 'cache';
          }
        }
      }

      const lastAssistantMsg = assistantMsgs[assistantMsgs.length - 1];
      if (!lastAssistantMsg.timingSource) {
        lastAssistantMsg.completedAt = entry.completedAt;
        lastAssistantMsg.durationMs = entry.durationMs;
        lastAssistantMsg.waitMs = entry.waitMs;
        lastAssistantMsg.timingSource = 'cache';
        lastAssistantMsg.turnStatus = entry.status;
      }
      if (!lastAssistantMsg.metrics && entry.metrics) {
        lastAssistantMsg.metrics = { ...entry.metrics };
      }
    }
  }

  private applyTranscriptTimingToState(
    state: ManagedSessionState,
    userPositions: number[],
    transcriptTurns: TranscriptTimingRecord[],
    claimedUserTurns: Set<number>
  ): void {
    const userTexts = userPositions.map((pos) => getUserMessageText(state.messages[pos]));
    let cursor = 0;
    for (const rec of transcriptTurns) {
      const reqNorm = normalizePromptText(rec.requestText);
      let matchIdx = -1;

      let bestExactDist = Number.POSITIVE_INFINITY;
      for (let i = cursor; i < userPositions.length; i++) {
        if (userTexts[i] === reqNorm) {
          const dist = Math.abs(i - rec.userTurnIndex);
          if (dist < bestExactDist) {
            bestExactDist = dist;
            matchIdx = i;
          }
        }
      }

      if (matchIdx === -1 && reqNorm.length >= 24) {
        const reqPrefix = reqNorm.slice(0, 80);
        for (let i = cursor; i < userPositions.length; i++) {
          const msgText = userTexts[i];
          if (msgText.length >= 24 && (msgText.startsWith(reqPrefix) || reqNorm.startsWith(msgText.slice(0, 80)))) {
            matchIdx = i;
            break;
          }
        }
      }

      if (matchIdx === -1) continue;
      cursor = matchIdx + 1;
      if (claimedUserTurns.has(matchIdx)) continue;

      const userMsg = state.messages[userPositions[matchIdx]];
      const sentMs = Date.parse(rec.sentAt);
      if (!Number.isFinite(sentMs)) continue;
      if (!userMsg.timestamp) {
        userMsg.timestamp = rec.sentAt;
        userMsg.timingSource = 'transcript';
      }

      const startMsgIdx = userPositions[matchIdx] + 1;
      const endMsgIdx = matchIdx + 1 < userPositions.length ? userPositions[matchIdx + 1] : state.messages.length;
      const assistantMsgs: ChatMessage[] = [];
      for (let mIdx = startMsgIdx; mIdx < endMsgIdx; mIdx++) {
        if (state.messages[mIdx].role === 'assistant') {
          assistantMsgs.push(state.messages[mIdx]);
        }
      }
      if (assistantMsgs.length === 0) continue;

      const lastAssistantMsg = assistantMsgs[assistantMsgs.length - 1];
      if (lastAssistantMsg.timingSource) continue;

      const textBlocks: Array<Extract<ChatBlock, { kind: 'text' }>> = [];
      for (const aMsg of assistantMsgs) {
        for (const blk of aMsg.blocks) {
          if (blk.kind === 'text') textBlocks.push(blk);
        }
      }

      let lastTextIdx = -1;
      let lastToolIdx = -1;
      for (let i = 0; i < lastAssistantMsg.blocks.length; i++) {
        const b = lastAssistantMsg.blocks[i];
        if (b.kind === 'text') lastTextIdx = i;
        else if (b.kind === 'tool') lastToolIdx = i;
      }
      const closesWithText = lastTextIdx !== -1 && lastTextIdx > lastToolIdx;

      if (textBlocks.length > 0 && rec.plannerTextTimes.length > 0) {
        const count = Math.min(textBlocks.length, rec.plannerTextTimes.length);
        const blockOffset = textBlocks.length - count;
        const timeOffset = rec.plannerTextTimes.length - count;
        for (let i = 0; i < count; i++) {
          const blk = textBlocks[blockOffset + i];
          const ts = rec.plannerTextTimes[timeOffset + i];
          const tsMs = Date.parse(ts);
          if (!Number.isFinite(tsMs)) continue;
          const isFinal = closesWithText && blockOffset + i === textBlocks.length - 1;
          blk.timestamp = ts;
          blk.elapsedMs = Math.max(0, tsMs - sentMs);
          blk.isTurnFinal = isFinal;
          blk.timingSource = 'transcript';
        }
        const endIso = rec.lastPlannerAt || rec.plannerTextTimes[rec.plannerTextTimes.length - 1];
        const endMs = Date.parse(endIso);
        if (Number.isFinite(endMs)) {
          lastAssistantMsg.completedAt = endIso;
          lastAssistantMsg.durationMs = Math.max(0, endMs - sentMs);
          lastAssistantMsg.timingSource = 'transcript';
          lastAssistantMsg.turnStatus = 'completed';
        }
      } else if (rec.lastPlannerAt) {
        const endMs = Date.parse(rec.lastPlannerAt);
        if (Number.isFinite(endMs)) {
          lastAssistantMsg.completedAt = rec.lastPlannerAt;
          lastAssistantMsg.durationMs = Math.max(0, endMs - sentMs);
          lastAssistantMsg.timingSource = 'transcript';
        }
      }
      if (!lastAssistantMsg.metrics && rec.usage) {
        const totalIn = (rec.usage.inputTokens ?? 0) + (rec.usage.cacheReadTokens ?? 0);
        const cacheHitRate =
          totalIn > 0 && rec.usage.cacheReadTokens !== undefined
            ? rec.usage.cacheReadTokens / totalIn
            : undefined;
        lastAssistantMsg.metrics = {
          ...(rec.usage.inputTokens !== undefined ? { inputTokens: rec.usage.inputTokens } : {}),
          ...(rec.usage.cacheReadTokens !== undefined ? { cacheReadTokens: rec.usage.cacheReadTokens } : {}),
          ...(rec.usage.outputTokens !== undefined ? { outputTokens: rec.usage.outputTokens } : {}),
          ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
          ...(rec.usage.model ? { model: rec.usage.model } : {}),
        };
      }
    }
  }

  private async waitForInitialMeta(state: ManagedSessionState, maxWaitMs: number): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (state.acpCommands.length > 0 && state.usage !== null) return;
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  private createEmptyState(sessionId: string, cwd: string, stateVersion = 0): ManagedSessionState {
    return {
      sessionId,
      cwd,
      title: '',
      isRunning: false,
      turnStartedAt: null,
      activeTurn: null,
      stateVersion,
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

  private isAutoCompactOverLimit(state: ManagedSessionState): { limitOverride: number; used: number } | null {
    const sid = state.sessionId;
    if (
      this.sideChatSessionIds.has(sid) ||
      this.compactedSessionIds.has(sid) ||
      this.handoffSeedSessionIds.has(sid)
    ) {
      return null;
    }
    const webuiSettings = readWebuiSettingsFile(this.webuiSettingsPath);
    if (webuiSettings.autoCompact === false) return null;
    const activeModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const limitOverride = resolveEffectiveContextLimit(webuiSettings, activeModel);
    if (!limitOverride || limitOverride <= 0) return null;
    if (!state.usage || state.usage.used < limitOverride) return null;
    return { limitOverride, used: state.usage.used };
  }

  private maybeInitiateMidTurnAutoCompact(state: ManagedSessionState): void {
    const turn = state.activeTurn;
    if (!state.isRunning || !turn || turn.autoCompactTriggered || turn.wasCancelled) {
      return;
    }
    if (!turn.autoCompactPending) {
      const over = this.isAutoCompactOverLimit(state);
      if (!over) return;
      turn.autoCompactPending = true;
      console.log(
        `[compact] Mid-turn limit reached for session=${state.sessionId} (used=${over.used} >= configuredLimit=${over.limitOverride}), waiting for safe tool boundary`
      );
    }
    if (turn.autoCompactPending && turn.runningToolIds.size === 0 && !this.compactPromises.has(state.sessionId)) {
      turn.autoCompactTriggered = true;
      console.log(
        `[compact] Pausing running turn between tools for auto-compact on session=${state.sessionId}`
      );
      void this.cancelTurn(state.sessionId).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[compact] Failed to pause running turn for auto-compact on session=${state.sessionId}: ${msg}`
        );
      });
    }
  }

  private async waitForTurnIdle(state: ManagedSessionState, timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (state.isRunning || state.activePromptCount > 0) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 40));
    }
    return true;
  }

  private maybeTriggerAutoCompact(state: ManagedSessionState, autoResumeFromMidTurn = false): void {
    const sid = state.sessionId;
    if (state.isRunning || this.compactPromises.has(sid)) {
      return;
    }
    const over = this.isAutoCompactOverLimit(state);
    if (!over) return;

    console.log(
      `[compact] Auto-compacting session=${sid} (used=${over.used} >= configuredLimit=${over.limitOverride})`
    );
    const resumePrompt = autoResumeFromMidTurn
      ? '上下文已达到设定上限并自动切换至此新会话，请直接承接以上压缩摘要中的最新进度与已完成改动，继续完成剩余任务。'
      : undefined;
    void this.compactSession(sid, state.cwd, true, { resumePrompt }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[compact] Auto-compact failed for session=${sid}: ${msg}`);
    });
  }

  private buildFallbackCompactionDigest(state: ManagedSessionState): string {
    const snippets: string[] = [];
    for (const msg of state.messages.slice(-16)) {
      const roleTag = msg.role === 'user' ? '用户' : '助手';
      const texts: string[] = [];
      for (const b of msg.blocks) {
        if (b.kind === 'text' && b.text.trim()) {
          texts.push(b.text.trim());
        } else if (b.kind === 'tool') {
          texts.push(`[工具 ${b.tool.title || b.tool.name}: ${b.tool.status}]`);
        }
      }
      if (texts.length > 0) {
        snippets.push(`- **${roleTag}**：${texts.join(' ').slice(0, 420)}`);
      }
    }
    return snippets.length > 0
      ? `### 最近上下文摘录（原会话 ${state.sessionId.slice(0, 8)}）\n${snippets.join('\n')}`
      : `继承自原会话 ${state.sessionId.slice(0, 8)}（历史长度已超限）。`;
  }

  private async executeCompactionCore(
    state: ManagedSessionState,
    auto: boolean,
    options?: { resumePrompt?: string }
  ): Promise<CompactSessionResponse> {
    const sessionId = state.sessionId;
    this.compactedSessionIds.add(sessionId);
    await this.ensureSessionLoadedInAcp(state);

    const compactPrompt =
      '请仅依据当前已有对话内容，用结构化 Markdown 生成一份简洁完整的上下文压缩接续摘要（包括：1. 核心目标与约束 2. 已完成修改与核实路径 3. 当前结论或阻塞点 4. 待办下一步）。严禁调用任何工具，直接输出摘要文本。';

    const beforeCount = state.messages.length;
    let summaryText = '';
    try {
      await this.acp.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: compactPrompt }] },
        auto ? 45_000 : 120_000
      );
      const emitted = state.messages
        .slice(beforeCount)
        .filter((m) => m.role === 'assistant')
        .flatMap((m) =>
          m.blocks
            .filter((b): b is Extract<ChatBlock, { kind: 'text' }> => b.kind === 'text')
            .map((b) => b.text.trim())
        )
        .filter(Boolean);
      summaryText = emitted.join('\n\n').trim();
    } catch {
      await this.acp.notify('session/cancel', { sessionId }).catch(() => {});
      // Fallback summary generated below
    }
    if (!summaryText) {
      summaryText = this.buildFallbackCompactionDigest(state);
    }

    const activeModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const activeThought = state.configOptions.find(
      (o) => o.id === 'thought_level' || o.category === 'thought_level'
    )?.currentValue;
    const activeMode = state.modes?.currentModeId;

    const freshSnap = await this.executeCreateSession(state.cwd, {
      model: activeModel,
      thoughtLevel: activeThought,
      mode: activeMode,
    });

    const handoffPrompt =
      `[上下文压缩接续 · 来自会话 ${sessionId.slice(0, 8)}]\n\n` +
      `原会话上下文已接近或超过设定上限，以下为压缩摘要。请继承所有目标、修改状态、文件路径和约束并待命；现在只需简短回复「已载入压缩上下文，可以继续」，不要调用工具：\n\n` +
      summaryText;

    this.handoffSeedSessionIds.add(freshSnap.sessionId);
    try {
      const seedResult = await this.executeAcceptAndStartPrompt(
        freshSnap.sessionId,
        handoffPrompt,
        [],
        [],
        state.cwd,
        undefined,
        { skipPreCompact: true }
      );
      await seedResult.completion.catch(() => {});
    } finally {
      this.handoffSeedSessionIds.delete(freshSnap.sessionId);
    }

    const freshState = this.sessions.get(freshSnap.sessionId);
    const latestSnap = freshState ? this.buildSnapshot(freshState) : freshSnap;
    this.broadcastGlobal({
      type: 'session_compacted',
      fromSessionId: sessionId,
      snapshot: latestSnap,
      auto,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    });

    if (options?.resumePrompt) {
      void this.acceptAndStartPrompt(
        freshSnap.sessionId,
        options.resumePrompt,
        [],
        [],
        state.cwd,
        undefined,
        undefined,
        { skipPreCompact: true }
      ).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[compact] Failed to auto-resume compacted session=${freshSnap.sessionId}: ${msg}`);
      });
    }

    return {
      fromSessionId: sessionId,
      snapshot: latestSnap,
      summaryText,
      auto,
    };
  }

  async compactSession(
    sessionId: string,
    rawCwd?: string,
    auto = false,
    options?: { stopIfRunning?: boolean; resumePrompt?: string }
  ): Promise<CompactSessionResponse> {
    const inflight = this.compactPromises.get(sessionId);
    if (inflight) return inflight;

    const task = (async (): Promise<CompactSessionResponse> => {
      await this.waitForInFlightLoad(sessionId);
      let state = this.sessions.get(sessionId);
      if (!state) {
        await this.loadOrGetSession(sessionId, rawCwd, false);
        state = this.sessions.get(sessionId);
      }
      if (!state) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      this.assertSessionTrusted(state);
      if (state.isRunning || state.activePromptCount > 0) {
        if (!options?.stopIfRunning) {
          throw new Error('当前会话仍在执行中，请等待本轮结束后自动压缩或先停止后再压缩');
        }
        this.compactedSessionIds.add(sessionId);
        await this.cancelTurn(sessionId);
        const becameIdle = await this.waitForTurnIdle(state, 15_000);
        if (!becameIdle) {
          this.compactedSessionIds.delete(sessionId);
          throw new Error('当前会话仍在执行中且暂未响应停止，请稍后再试或先手动停止');
        }
      }

      return this.executeCompactionCore(state, auto, { resumePrompt: options?.resumePrompt });
    })().finally(() => {
      if (this.compactPromises.get(sessionId) === task) {
        this.compactPromises.delete(sessionId);
      }
    });

    this.compactPromises.set(sessionId, task);
    return task;
  }

  refreshContextLimits(): void {
    for (const state of this.sessions.values()) {
      if (!this.applyContextLimitOverride(state) || !state.usage) continue;
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch: { kind: 'usage_update', usage: state.usage },
      });
    }
  }

  private applyContextLimitOverride(state: ManagedSessionState): boolean {
    const rawUsage = this.rawUsageMap.get(state.sessionId) || state.usage;
    if (!rawUsage) return false;
    if (!this.rawUsageMap.has(state.sessionId)) {
      this.rawUsageMap.set(state.sessionId, { ...rawUsage });
    }
    const modelId = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const webuiSettings = readWebuiSettingsFile(this.webuiSettingsPath);
    const limitOverride = resolveEffectiveContextLimit(webuiSettings, modelId);
    const nextUsage = applyContextLimitToUsage(rawUsage, limitOverride);
    if (!nextUsage) return false;
    const changed =
      !state.usage ||
      state.usage.used !== nextUsage.used ||
      state.usage.size !== nextUsage.size ||
      state.usage.percentage !== nextUsage.percentage;
    state.usage = nextUsage;
    return changed;
  }

  private buildSnapshot(state: ManagedSessionState, messageLimit?: SessionMessageLimit): SessionSnapshot {
    const totalMessages = state.messages.length;
    let sliced: ChatMessage[];
    if (messageLimit === 'auto') {
      sliced = selectAdaptiveTailMessages(state.messages, 'mobile');
    } else if (messageLimit === 'auto-desktop') {
      sliced = selectAdaptiveTailMessages(state.messages, 'desktop');
    } else if (typeof messageLimit === 'number' && messageLimit > 0 && totalMessages > messageLimit) {
      sliced = state.messages.slice(-messageLimit);
    } else {
      sliced = state.messages;
    }
    const hasMoreMessages = sliced.length < totalMessages;
    return {
      sessionId: state.sessionId,
      cwd: state.cwd,
      title: state.title,
      isRunning: state.isRunning,
      turnStartedAt: state.isRunning ? (state.turnStartedAt ?? null) : null,
      serverNow: new Date().toISOString(),
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
      usage: state.usage,
      configOptions: state.configOptions,
      modes: state.modes,
      availableCommands: mergeSlashCommands(state.acpCommands),
      messages: sliced.map((m) => cloneMessage(m, true)),
      totalMessages,
      hasMoreMessages,
      pendingPermissions: Array.from(state.pendingPermissions.values()).map((e) => e.permission),
      pendingElicitations: Array.from(state.pendingElicitations.values()).map((e) => e.elicitation),
      lastError: state.lastError,
    };
  }

  private attachBootId(payload: ServerWsMessage): ServerWsMessage {
    if (!this.bootId) return payload;
    if (payload.type === 'session_delta' || payload.type === 'session_snapshot') {
      return { ...payload, bootId: payload.bootId ?? this.bootId };
    }
    return payload;
  }

  private canSendToSocket(ws: WebSocket): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    if (this.isSocketAuthorized && !this.isSocketAuthorized(ws)) {
      this.allSockets.delete(ws);
      this.socketDesiredSubs.delete(ws);
      this.socketSubSeq.delete(ws);
      for (const s of this.sessions.values()) {
        s.subscribers.delete(ws);
      }
      try {
        ws.close(4001, 'Session revoked');
      } catch {
        // ignore close errors
      }
      return false;
    }
    return true;
  }

  private broadcastSession(state: ManagedSessionState, payload: ServerWsMessage): void {
    if (state.subscribers.size === 0) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }
    const serialized = JSON.stringify(this.attachBootId(payload));
    for (const ws of Array.from(state.subscribers)) {
      if (this.canSendToSocket(ws)) {
        ws.send(serialized);
      }
    }
  }

  broadcastGlobal(payload: ServerWsMessage): void {
    const serialized = JSON.stringify(this.attachBootId(payload));
    for (const ws of Array.from(this.allSockets)) {
      if (this.canSendToSocket(ws)) {
        ws.send(serialized);
      }
    }
  }

  private sendWs(ws: WebSocket, payload: ServerWsMessage): void {
    if (this.canSendToSocket(ws)) {
      ws.send(JSON.stringify(this.attachBootId(payload)));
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

function cloneMessage(msg: ChatMessage, stripToolDetails = false): ChatMessage {
  return {
    ...msg,
    blocks: msg.blocks.map((b) => {
      if (b.kind === 'tool' && stripToolDetails) {
        const t = b.tool;
        const hasDetail =
          t.rawInput !== undefined ||
          t.rawOutput !== undefined ||
          (Array.isArray(t.content) && t.content.length > 0) ||
          (Array.isArray(t.locations) && t.locations.length > 0);
        return {
          id: b.id,
          kind: 'tool',
          tool: {
            toolCallId: t.toolCallId,
            name: t.name,
            title: t.title,
            kind: t.kind,
            status: t.status,
            ...(t.startedAt ? { startedAt: t.startedAt } : {}),
            ...(t.completedAt ? { completedAt: t.completedAt } : {}),
            ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
            ...(hasDetail ? { detailOmitted: true } : {}),
          },
        };
      }
      return { ...b };
    }),
  };
}

function decodeURIComponentSafe(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizePromptText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').trim();
}

function getUserMessageText(msg: ChatMessage): string {
  const parts: string[] = [];
  for (const b of msg.blocks) {
    if (b.kind === 'text') parts.push(b.text);
  }
  return normalizePromptText(parts.join('\n'));
}

async function extractTranscriptImageRecords(
  transcriptPath: string
): Promise<Array<{ requestText: string; imagePaths: string[]; userTurnIndex: number }>> {
  const out: Array<{ requestText: string; imagePaths: string[]; userTurnIndex: number }> = [];
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let seenUserTurns = 0;
  try {
    for await (const line of rl) {
      // Fast substring pre-filter skips 99%+ of non-user lines without JSON.parse
      if (!line.includes('"USER_INPUT"')) continue;
      let parsed: { type?: string; content?: string };
      try {
        parsed = JSON.parse(line) as { type?: string; content?: string };
      } catch {
        continue;
      }
      if (parsed.type !== 'USER_INPUT' || typeof parsed.content !== 'string') continue;

      const hasRequestTag = parsed.content.includes('<USER_REQUEST>');
      const turnIdx = seenUserTurns;
      if (hasRequestTag) {
        seenUserTurns += 1;
      }
      if (!parsed.content.includes('.user_uploaded')) continue;

      const metaMatch = parsed.content.match(
        /The user has uploaded \d+ image\(s\):\r?\n([\s\S]*?)(?:\r?\nYou can embed|\r?\n<\/ADDITIONAL_METADATA>|$)/
      );
      if (!metaMatch) continue;

      const imagePaths = metaMatch[1]
        .split(/\r?\n/)
        .map((s) => s.replace(/^-\s*/, '').trim())
        .filter((s) => s.length > 0 && s.includes('.user_uploaded'));
      if (imagePaths.length === 0) continue;

      const reqMatch = parsed.content.match(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/);
      out.push({
        requestText: reqMatch ? reqMatch[1] : '',
        imagePaths,
        userTurnIndex: turnIdx,
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}

interface TranscriptTimingRecord {
  userTurnIndex: number;
  requestText: string;
  sentAt: string;
  plannerTextTimes: string[];
  lastPlannerAt?: string;
  usage?: {
    inputTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
    model?: string;
  };
}

async function extractTranscriptTimingRecords(transcriptPath: string): Promise<TranscriptTimingRecord[]> {
  const out: TranscriptTimingRecord[] = [];
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let seenUserTurns = 0;
  let current: TranscriptTimingRecord | null = null;
  try {
    for await (const line of rl) {
      // Fast substring pre-filter skips bulky GENERIC tool-output lines without JSON.parse
      const isUserLine = line.includes('"USER_INPUT"');
      const isPlannerLine = !isUserLine && line.includes('"PLANNER_RESPONSE"');
      if (!isUserLine && !isPlannerLine) continue;

      let parsed: {
        type?: string;
        source?: string;
        created_at?: string;
        content?: string;
        model?: string;
        input_tokens?: number;
        cache_read_tokens?: number;
        output_tokens?: number;
      };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }

      if (parsed.type === 'USER_INPUT' && typeof parsed.content === 'string') {
        const hasRequestTag = parsed.content.includes('<USER_REQUEST>');
        const isExplicit = parsed.source === 'USER_EXPLICIT' || hasRequestTag;
        if (!isExplicit) continue;
        const turnIdx = seenUserTurns;
        seenUserTurns += 1;
        if (typeof parsed.created_at !== 'string' || !Number.isFinite(Date.parse(parsed.created_at))) {
          current = null;
          continue;
        }
        const reqMatch = parsed.content.match(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/);
        const requestText = normalizePromptText(reqMatch ? reqMatch[1] : parsed.content);
        current = {
          userTurnIndex: turnIdx,
          requestText,
          sentAt: parsed.created_at,
          plannerTextTimes: [],
        };
        out.push(current);
      } else if (parsed.type === 'PLANNER_RESPONSE' && current) {
        if (typeof parsed.created_at === 'string' && Number.isFinite(Date.parse(parsed.created_at))) {
          current.lastPlannerAt = parsed.created_at;
          if (typeof parsed.content === 'string' && parsed.content.trim().length > 0) {
            current.plannerTextTimes.push(parsed.created_at);
          }
        }
        const hasUsageField =
          typeof parsed.input_tokens === 'number' ||
          typeof parsed.cache_read_tokens === 'number' ||
          typeof parsed.output_tokens === 'number';
        if (hasUsageField) {
          const prev = current.usage ?? {};
          const addCount = (a: number | undefined, b: unknown): number | undefined =>
            typeof b === 'number' && Number.isFinite(b) && b >= 0 ? (a ?? 0) + Math.round(b) : a;
          current.usage = {
            inputTokens: addCount(prev.inputTokens, parsed.input_tokens),
            cacheReadTokens: addCount(prev.cacheReadTokens, parsed.cache_read_tokens),
            outputTokens: addCount(prev.outputTokens, parsed.output_tokens),
            ...(typeof parsed.model === 'string' && parsed.model.trim() ? { model: parsed.model.trim() } : prev.model ? { model: prev.model } : {}),
          };
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}
