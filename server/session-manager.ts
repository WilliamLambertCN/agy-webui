import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { BackgroundCommandTask } from '../shared/background-task.js';
import { readAgyBackgroundTasks, type AgyLiveCommands } from './agy-background-tasks.js';
import type { WebSocket } from 'ws';
import type {
  AcpConfigOption,
  AcpModesState,
  AcpSlashCommand,
  ChatBlock,
  ChatMessage,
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
  SubagentControl,
  SubagentObservation,
  ToolCallItem,
  TurnFinishStatus,
  TurnRequestMetrics,
} from '../shared/protocol.js';
import { WEBUI_BRIDGED_COMMANDS } from '../shared/protocol.js';
import type { AcpClient, AcpConnectionIdentity, AcpServerRequestEvent } from './acp-client.js';
import type { SubagentObserver } from './subagent-observer.js';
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
  hashPlannerBlockText,
  hashPromptText,
  TurnMetricsStore,
  type StoredPlannerStepMetric,
  type StoredSteeringPromptMetric,
  type StoredTextBlockMetric,
  type StoredThoughtBlockMetric,
  type StoredToolMetric,
  type StoredTurnMetric,
} from './turn-metrics-store.js';
import { checkpointMessageId, CompactionHistory, SESSION_UUID_RE } from './compaction-history.js';
import { readAgyContextEstimate, type AgyContextEstimate, type AgyEstimateRequest } from './agy-context-estimate.js';
import { usesVerifiedStepIds } from './planner-step-usage.js';
import { SessionGenerationReplay } from './session-generation-replay.js';
import { TurnGenerationMetrics } from './turn-generation-metrics.js';
import type { readAgyGeneratorMetrics } from './agy-generator-step-metrics.js';
import { SessionLabels, type SessionLabel } from './session-labels.js';
import { WorkspaceError, type WorkspaceService } from './workspace-service.js';

export { WEBUI_BRIDGED_COMMANDS };

const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;
const CHAT_UPDATES = new Set(['user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'plan']);

function clampString(val: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (val.length <= limit) return val;
  return `${val.slice(0, limit)}\n... [truncated ${val.length - limit} chars]`;
}

function limitCombinedToolOutput(output: object): unknown {
  try {
    const serialized = JSON.stringify(output);
    return serialized.length > MAX_TOOL_OUTPUT_CHARS * 2 ? clampString(serialized) : output;
  } catch {
    return output;
  }
}

export function clampToolOutput(raw: unknown, depth = 0): unknown {
  if (typeof raw === 'string') return clampString(raw);
  if (depth >= 4 || raw === null || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) {
    const items = raw.map((item) => clampToolOutput(item, depth + 1));
    return depth === 0 ? limitCombinedToolOutput(items) : items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = clampToolOutput(v, depth + 1);
  }
  return depth === 0 ? limitCombinedToolOutput(out) : out;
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
  hasDispatchedPrompt?: boolean;
  autoCompactTriggered?: boolean;
  requestMetrics: TurnRequestMetrics[];
  firstPromptDispatchedAt?: number;
  generations?: TurnGenerationMetrics;
  lastOpenTextBlock: {
    messageId: string;
    blockId: string;
    lastChunkAtMs: number;
    lastChunkWaitMs: number;
    provisionalFinalized: boolean;
  } | null;
  lastOpenThoughtBlock: { messageId: string; blockId: string } | null;
}

type FinalizedTurnMetrics = Pick<StoredTurnMetric, 'completedAt' | 'durationMs' | 'waitMs' | 'status'> & {
  requestMetrics: TurnRequestMetrics[];
};

type TurnBlockTiming = {
  textBlocks: StoredTextBlockMetric[];
  thoughtBlocks: StoredThoughtBlockMetric[];
  tools: StoredToolMetric[];
};

type LoadedPromptAttachment = { meta: StoredAttachment; buf: Buffer };

type PromptBlocks = {
  promptBlocks: Array<Record<string, unknown>>;
  uiBlocks: ChatBlock[];
  localTextsToSuppress: string[];
};

type BackgroundConnection = Pick<AgyLiveCommands, 'source' | 'connectedAt'>;

class SessionCommandWatch implements AgyLiveCommands {
  readonly activeToolCallIds = new Set<string>();
  private readonly tails = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private reading?: Promise<void>;
  private disposed = false;

  constructor(
    readonly sessionId: string,
    readonly source: AcpConnectionIdentity,
    readonly connectedAt: number,
    private readonly collect: (watch: SessionCommandWatch) => Promise<void>,
  ) {}

  observe(tool: ToolCallItem): void {
    const id = tool.toolCallId;
    if (isTerminalToolStatus(tool.status) || tool.completedAt) {
      this.finish(id);
      return;
    }
    if (this.activeToolCallIds.has(id) || this.tails.has(id)) return;
    this.activeToolCallIds.add(id);
    this.schedule();
  }

  finish(id: string): void {
    this.activeToolCallIds.delete(id);
    if (this.tails.has(id)) return;
    this.tails.set(id, Date.now());
    this.schedule();
  }

  reconcile(tasks: BackgroundCommandTask[] | undefined, sampledAt: number): void {
    for (const task of tasks ?? []) {
      if (task.status !== 'finished') continue;
      this.activeToolCallIds.delete(task.toolCallId);
      this.tails.delete(task.toolCallId);
    }
    for (const [id, start] of this.tails) {
      if (sampledAt - start >= 1000) this.tails.delete(id);
    }
  }

  private schedule(): void {
    if (this.disposed || this.reading) return;
    clearTimeout(this.timer);
    const now = Date.now();
    let delay = this.activeToolCallIds.size ? 500 : Infinity;
    for (const start of this.tails.values()) {
      const elapsed = now - start;
      const deadline = elapsed < 200 ? 200 : elapsed < 500 ? 500 : 1000;
      delay = Math.min(delay, Math.max(1, deadline - elapsed));
    }
    if (Number.isFinite(delay)) this.timer = setTimeout(() => void this.refresh(), delay).unref();
  }

  refresh(): Promise<void> {
    if (this.reading) return this.reading;
    clearTimeout(this.timer);
    this.reading = this.collect(this).finally(() => {
      this.reading = undefined;
      this.schedule();
    });
    return this.reading;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.activeToolCallIds.clear();
    this.tails.clear();
  }
}

export interface ManagedSessionState {
  commandWatch?: SessionCommandWatch;
  backgroundTasks?: BackgroundCommandTask[] | null;
  sessionId: string;
  cwd: string;
  title: string;
  isRunning: boolean;
  turnStartedAt?: string | null;
  activeTurn?: ActiveTurnTiming | null;
  stateVersion: number;
  activePromptCount: number;
  isCompacting?: boolean;
  awaitingPostCompactionUsage?: boolean;
  pendingCompactionMessage?: ChatMessage;
  isReplaying: boolean;
  replayedPlannerSteps?: SessionGenerationReplay;
  childGenerations?: TurnGenerationMetrics;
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
  observer?: SubagentObserver;
  initialMetaWaitMs?: number;
  textIdleFinalizeMs?: number;
  maxIdleSessions?: number;
  agySettingsPath?: string;
  webuiSettingsPath?: string;
  applyCliPermissions?: boolean;
  attachments?: AttachmentStore;
  turnMetrics?: TurnMetricsStore;
  sessionLabelsPath?: string;
  compactionHistoryPath?: string;
  brainRoots?: string[];
  readBackgroundTasks?: typeof readAgyBackgroundTasks;
  readGeneratorMetrics?: typeof readAgyGeneratorMetrics;
  readContextEstimate?: (request: AgyEstimateRequest) => Promise<AgyContextEstimate | undefined>;
  bootId?: string;
  onTurnFinished?: (sessionId: string) => void;
  isSocketAuthorized?: (ws: WebSocket) => boolean;
}

export const DEFAULT_SESSION_PAGE_LIMIT = 10;
export type AdaptiveViewportProfile = 'mobile' | 'desktop';
export type SessionMessageLimit = number | 'auto' | 'auto-desktop' | undefined;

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

function readAcpUsageCounts(raw: unknown): TurnRequestMetrics {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const usage = raw as Record<string, unknown>;
  const aliases = {
    inputTokens: ['inputTokens', 'input_tokens'],
    outputTokens: ['outputTokens', 'output_tokens'],
    cacheReadTokens: ['cachedReadTokens', 'cacheReadTokens', 'cache_read_tokens'],
    cacheWriteTokens: ['cachedWriteTokens', 'cacheCreationTokens', 'cache_creation_tokens'],
    thoughtTokens: ['thoughtTokens', 'thinkingTokens', 'thinking_tokens'],
    totalTokens: ['totalTokens', 'total_tokens'],
  };
  const counts = Object.entries(aliases).map(([field, keys]) =>
    [field, keys.map((key) => usage[key]).find((value) => value !== undefined && value !== null)]
  );
  return Object.fromEntries(counts.filter(([, count]) =>
    typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
  ));
}

function startPromptMetrics(turn: ActiveTurnTiming | null | undefined): TurnRequestMetrics {
  const metrics: TurnRequestMetrics = {};
  if (!turn) return metrics;
  turn.requestMetrics.push(metrics);
  turn.firstPromptDispatchedAt = turn.requestMetrics.length === 1 ? performance.now() : undefined;
  return metrics;
}

function recordFirstTextLatency(state: ManagedSessionState, text: string, contentType: string | undefined): void {
  const turn = state.activeTurn;
  if (state.isReplaying || turn?.firstPromptDispatchedAt === undefined || contentType !== 'text' || !text.trim()) return;
  turn.requestMetrics[0].firstTextLatencyMs = Math.round(performance.now() - turn.firstPromptDispatchedAt);
  turn.firstPromptDispatchedAt = undefined;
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

function ignoreUserPromptEcho(state: ManagedSessionState, text: string): boolean {
  const trimmed = text.trim();
  if (state.isReplaying) return trimmed === '/compact';
  const match = state.pendingLocalPromptTexts.indexOf(trimmed);
  if (match === -1) return false;
  state.pendingLocalPromptTexts.splice(match, 1);
  return true;
}

/**
 * Pure reducer applying a single ACP `session/update` payload onto a session state.
 * Returns any delta patches to broadcast to live subscribers.
 */
export function applyAcpSessionUpdate(
  state: ManagedSessionState,
  update: Record<string, unknown>,
  attachments?: AttachmentStore,
  source?: AcpConnectionIdentity
): SessionDeltaPatch[] {
  const patches: SessionDeltaPatch[] = [];
  const updateType = String(update.sessionUpdate || '');

  if (updateType === 'user_message_chunk') {
    applyUserChunk(state, patches, update.content, attachments);
  } else if (updateType === 'agent_thought_chunk') {
    applyAgentChunk(state, patches, 'thought', update);
  } else if (updateType === 'agent_message_chunk') {
    applyAgentChunk(state, patches, 'text', update, source);
  } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
    applyToolCall(state, patches, update);
  } else if (updateType === 'plan') {
    applyPlan(state, patches, update);
  } else if (updateType === 'usage_update') {
    state.usage = readContextUsage(update);
    patches.push({ kind: 'usage_update', usage: state.usage });
  } else {
    applySessionMetadata(state, patches, updateType, update);
  }
  return patches;
}

type AcpMessageRole = 'user' | 'assistant';
type AcpTextBlock = Extract<ChatBlock, { kind: 'text' | 'thought' }>;

function ensureMessage(state: ManagedSessionState, patches: SessionDeltaPatch[], role: AcpMessageRole): ChatMessage {
  const last = state.messages.at(-1);
  const assistantIds = role === 'assistant' && !state.isReplaying ? state.activeTurn?.assistantMessageIds : undefined;
  if (last?.role === role) {
    if (assistantIds && !assistantIds.includes(last.id)) assistantIds.push(last.id);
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
  assistantIds?.push(msg.id);
  patches.push({ kind: 'message_append', message: cloneMessage(msg) });
  return msg;
}

function finalizeOpenBlocks(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  nowMs?: number,
  continuingKind?: AcpTextBlock['kind']
): void {
  if (state.isReplaying) return;
  if (continuingKind !== 'text') finalizeOpenTextBlock(state, patches);
  if (continuingKind !== 'thought') finalizeOpenThoughtBlock(state, patches, nowMs);
}

function createTextBlock(
  state: ManagedSessionState,
  role: AcpMessageRole,
  kind: AcpTextBlock['kind'],
  text: string,
  nowMs: number
): AcpTextBlock {
  const id = `blk_${crypto.randomBytes(5).toString('hex')}`;
  if (kind === 'text') return { id, kind, text };
  if (state.isReplaying || role !== 'assistant') return { id, kind, text };
  const turn = state.activeTurn;
  const startMs = turn && turn.runningToolIds.size === 0
    ? Math.max(turn.startedAtMs, Math.min(nowMs, turn.reasoningStartedAtMs))
    : nowMs;
  return { id, kind, text, startedAt: new Date(startMs).toISOString() };
}

function trackOpenBlock(state: ManagedSessionState, msg: ChatMessage, block: AcpTextBlock, nowMs: number): void {
  const turn = state.activeTurn;
  if (state.isReplaying || msg.role !== 'assistant' || !turn) return;
  if (block.kind === 'thought') {
    turn.lastOpenThoughtBlock = { messageId: msg.id, blockId: block.id };
    return;
  }
  if (block.timestamp !== undefined || block.elapsedMs !== undefined) {
    delete block.timestamp;
    delete block.elapsedMs;
    delete block.waitMs;
    delete block.isTurnFinal;
    delete block.timingSource;
  }
  turn.lastOpenTextBlock = {
    messageId: msg.id,
    blockId: block.id,
    lastChunkAtMs: nowMs,
    lastChunkWaitMs: getCurrentWaitMs(turn, nowMs),
    provisionalFinalized: false,
  };
}

function continuingTextBlock(message: ChatMessage, kind: AcpTextBlock['kind']): AcpTextBlock | undefined {
  const last = message.blocks.at(-1);
  if (last?.kind !== kind || (last.kind === 'thought' && last.completedAt)) return undefined;
  return last;
}

function appendTextBlock(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  role: AcpMessageRole,
  blockKind: AcpTextBlock['kind'],
  text: string,
  newStep = false
): void {
  if (!text) return;
  const nowMs = Date.now();
  finalizeOpenBlocks(state, patches, nowMs, role === 'assistant' && !newStep ? blockKind : undefined);
  const msg = ensureMessage(state, patches, role);
  const last = newStep ? undefined : continuingTextBlock(msg, blockKind);
  let block: AcpTextBlock;
  let startedAt: string | undefined;
  if (last) {
    block = last;
    block.text += text;
  } else {
    block = createTextBlock(state, role, blockKind, text, nowMs);
    msg.blocks.push(block);
    if (block.kind === 'thought') startedAt = block.startedAt;
  }
  trackOpenBlock(state, msg, block, nowMs);
  patches.push({
    kind: 'block_text_delta',
    messageId: msg.id,
    blockId: block.id,
    blockKind,
    delta: text,
    ...(startedAt ? { startedAt } : {}),
  });
}

function startsNewTextStep(state: ManagedSessionState, update: Record<string, unknown>, source?: AcpConnectionIdentity): boolean {
  const message = state.messages.at(-1);
  if (message?.role !== 'assistant') return false;
  const last = message.blocks.at(-1);
  if (state.replayedPlannerSteps) return state.replayedPlannerSteps.startsNewTextStep(source, last, update);
  const metrics = state.childGenerations ?? state.activeTurn?.generations;
  return metrics?.startsNewTextStep(last, update) ?? false;
}

function applyAgentChunk(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  kind: AcpTextBlock['kind'],
  update: Record<string, unknown>,
  source?: AcpConnectionIdentity
): void {
  const content = update.content as { type?: string; text?: string } | undefined;
  if (typeof content?.text !== 'string') return;
  if (kind === 'text') recordFirstTextLatency(state, content.text, content.type);
  const newStep = kind === 'text' && startsNewTextStep(state, update, source);
  appendTextBlock(state, patches, 'assistant', kind, content.text, newStep);
}

type AcpResource = { uri?: string; mimeType?: string; text?: string; blob?: string };

function applyUserChunk(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  raw: unknown,
  attachments?: AttachmentStore
): void {
  const content = raw as { type?: string; text?: string; data?: string; mimeType?: string; resource?: AcpResource } | undefined;
  if (content?.type === 'text' && typeof content.text === 'string') {
    if (!ignoreUserPromptEcho(state, content.text)) appendTextBlock(state, patches, 'user', 'text', content.text);
    return;
  }
  if (!state.isReplaying) return;
  if (content?.type === 'image' && typeof content.data === 'string') {
    const msg = ensureMessage(state, patches, 'user');
    msg.blocks.push(replayImageBlock(content.data, content.mimeType, attachments));
  } else if (content?.type === 'resource' && content.resource && typeof content.resource === 'object') {
    appendReplayedResource(state, patches, content.resource, attachments);
  }
}

function replayImageBlock(data: string, mime: string | undefined, attachments?: AttachmentStore): ChatBlock {
  const mimeType = mime || 'image/png';
  const stored = attachments?.saveBase64Sync(data, undefined, mimeType);
  const id = `blk_${crypto.randomBytes(5).toString('hex')}`;
  if (!stored) return { id, kind: 'image', mimeType, data };
  return {
    id,
    kind: 'image',
    mimeType: stored.mimeType,
    attachmentId: stored.attachmentId,
    name: stored.name,
    size: stored.size,
  };
}

function appendReplayedResource(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  resource: AcpResource,
  attachments?: AttachmentStore
): void {
  const name = typeof resource.uri === 'string'
    ? decodeURIComponentSafe(resource.uri.replace(/\\/g, '/').split('/').pop() || 'attachment.txt')
    : 'attachment.txt';
  const mimeType = typeof resource.mimeType === 'string' ? resource.mimeType : 'text/plain';
  const stored = typeof resource.text === 'string'
    ? attachments?.saveTextSync(resource.text, name, mimeType)
    : typeof resource.blob === 'string'
      ? attachments?.saveBase64Sync(resource.blob, name, mimeType)
      : null;
  const msg = ensureMessage(state, patches, 'user');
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
    const size = typeof resource.text === 'string' ? Buffer.byteLength(resource.text, 'utf8') : 0;
    msg.blocks.push({
      id: `blk_${crypto.randomBytes(5).toString('hex')}`,
      kind: 'file',
      name,
      mimeType,
      size,
      isText: typeof resource.text === 'string',
    });
  }
}

type AcpToolCall = Partial<ToolCallItem> & { toolCallId: string };
type ToolBlock = Extract<ChatBlock, { kind: 'tool' }>;
const clampedCommandExitCodes = new WeakMap<ToolBlock, number>();

function commandExitCode(output: unknown): number | undefined {
  if (!output || typeof output !== 'object' || !Object.hasOwn(output, 'exit_code')) return;
  const code = (output as { exit_code: unknown }).exit_code;
  return typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
}

function clampToolBlockOutput(block: ToolBlock): void {
  const { tool } = block;
  const code = tool.name === 'run_command' ? commandExitCode(tool.rawOutput) : undefined;
  tool.rawOutput = clampToolOutput(tool.rawOutput);
  if (code !== undefined && typeof tool.rawOutput === 'string') clampedCommandExitCodes.set(block, code);
  else clampedCommandExitCodes.delete(block);
}

function findToolBlock(messages: ChatMessage[], toolCallId: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const block = msg.blocks.find(
      (b): b is ToolBlock => b.kind === 'tool' && b.tool.toolCallId === toolCallId
    );
    if (block) return { msg, block };
  }
}

function readToolCall(update: Record<string, unknown>, toolCallId: string): AcpToolCall {
  return {
    toolCallId,
    name: typeof update.name === 'string' ? update.name : undefined,
    title: typeof update.title === 'string' ? update.title : undefined,
    kind: typeof update.kind === 'string' ? update.kind : undefined,
    status: typeof update.status === 'string' ? update.status : undefined,
    rawInput: update.rawInput !== undefined ? update.rawInput : update.args,
    rawOutput: update.rawOutput,
    content: clampToolContent(update.content),
    locations: Array.isArray(update.locations) ? (update.locations as ToolCallItem['locations']) : undefined,
  };
}

function isDaemonCommand(tool: ToolCallItem): boolean {
  const input = tool.rawInput as { IsDaemon?: unknown } | undefined;
  return tool.name === 'run_command' && input?.IsDaemon === true;
}

function updatedToolTiming(prev: ToolCallItem, status: string, isReplaying: boolean) {
  let { completedAt, durationMs } = prev;
  if (!isReplaying && !completedAt && isTerminalToolStatus(status)) {
    const endMs = Date.now();
    completedAt = new Date(endMs).toISOString();
    const startMs = prev.startedAt ? Date.parse(prev.startedAt) : NaN;
    if (Number.isFinite(startMs)) durationMs = Math.max(0, endMs - startMs);
  }
  return {
    ...(prev.startedAt ? { startedAt: prev.startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function mergeToolCall(prev: ToolCallItem, incoming: AcpToolCall, isReplaying: boolean): ToolCallItem {
  const status = incoming.status || prev.status;
  return {
    ...prev,
    toolCallId: incoming.toolCallId,
    name: incoming.name || prev.name,
    title: incoming.title || prev.title,
    kind: incoming.kind || prev.kind,
    status,
    ...updatedToolTiming(prev, incoming.status ?? '', isReplaying),
    rawInput: incoming.rawInput !== undefined ? incoming.rawInput : prev.rawInput,
    rawOutput: incoming.rawOutput !== undefined ? incoming.rawOutput : prev.rawOutput,
    content: incoming.content !== undefined ? incoming.content : prev.content,
    locations: incoming.locations !== undefined ? incoming.locations : prev.locations,
  };
}

function createToolCall(incoming: AcpToolCall, startedAt?: string): ToolCallItem {
  const status = incoming.status || 'in_progress';
  return {
    toolCallId: incoming.toolCallId,
    name: incoming.name || incoming.kind || 'tool',
    title: incoming.title || incoming.name || 'Tool call',
    kind: incoming.kind,
    status,
    ...(startedAt ? { startedAt } : {}),
    ...(startedAt && isTerminalToolStatus(status) ? { completedAt: startedAt, durationMs: 0 } : {}),
    rawInput: incoming.rawInput,
    rawOutput: incoming.rawOutput,
    content: incoming.content,
    locations: incoming.locations,
  };
}

function appendToolCall(state: ManagedSessionState, patches: SessionDeltaPatch[], incoming: AcpToolCall): void {
  finalizeOpenBlocks(state, patches);
  const msg = ensureMessage(state, patches, 'assistant');
  const nowMs = Date.now();
  const tool = createToolCall(incoming, state.isReplaying ? undefined : new Date(nowMs).toISOString());
  const turn = state.activeTurn;
  if (!state.isReplaying && turn) {
    if (!tool.completedAt) {
      turn.runningToolIds.add(tool.toolCallId);
    } else if (turn.runningToolIds.size === 0) {
      turn.reasoningStartedAtMs = nowMs;
    }
  }
  const block: ToolBlock = { id: `blk_${tool.toolCallId}`, kind: 'tool', tool };
  clampToolBlockOutput(block);
  msg.blocks.push(block);
  patches.push({ kind: 'tool_upsert', messageId: msg.id, tool });
}

function applyToolCall(state: ManagedSessionState, patches: SessionDeltaPatch[], update: Record<string, unknown>): void {
  const toolCallId = String(update.toolCallId || `tool_${crypto.randomBytes(4).toString('hex')}`);
  const target = findToolBlock(state.messages, toolCallId);
  const incoming = readToolCall(update, toolCallId);
  if (!target) {
    appendToolCall(state, patches, incoming);
    return;
  }
  const tool = mergeToolCall(target.block.tool, incoming, state.isReplaying);
  const turn = state.activeTurn;
  if (!state.isReplaying && turn && turn.assistantMessageIds.includes(target.msg.id)) {
    if (isTerminalToolStatus(tool.status)) {
      turn.runningToolIds.delete(toolCallId);
      if (turn.runningToolIds.size === 0) turn.reasoningStartedAtMs = Date.now();
    } else {
      turn.runningToolIds.add(toolCallId);
    }
  }
  target.block.tool = tool;
  if (incoming.rawOutput !== undefined) clampToolBlockOutput(target.block);
  patches.push({ kind: 'tool_upsert', messageId: target.msg.id, tool });
}

function applyPlan(state: ManagedSessionState, patches: SessionDeltaPatch[], update: Record<string, unknown>): void {
  finalizeOpenBlocks(state, patches);
  const entries = Array.isArray(update.entries)
    ? (update.entries as Array<{ content?: string; status?: string; priority?: string }>).map(
        (e): PlanEntry => ({
          content: String(e.content || ''),
          status: String(e.status || 'pending'),
          priority: e.priority ? String(e.priority) : undefined,
        })
      )
    : [];
  const msg = ensureMessage(state, patches, 'assistant');
  const existing = msg.blocks.find((b): b is Extract<ChatBlock, { kind: 'plan' }> => b.kind === 'plan');
  if (existing) {
    existing.entries = entries;
  } else {
    msg.blocks.push({ id: `blk_plan_${crypto.randomBytes(4).toString('hex')}`, kind: 'plan', entries });
  }
  patches.push({ kind: 'plan_update', messageId: msg.id, entries });
}

function readContextUsage(update: Record<string, unknown>): ContextUsage {
  const used = Number(update.used) || 0;
  const size = Number(update.size) || 0;
  const percentage = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
  return { used, size, percentage };
}

function measuredContextTokens(usage: ContextUsage | null): number | undefined {
  return usage?.estimated ? undefined : usage?.used;
}

function sameContextUsage(current: ContextUsage, next: ContextUsage): boolean {
  return current.used === next.used && current.size === next.size && current.percentage === next.percentage &&
    current.estimated === next.estimated;
}

function normalizeAcpCommands(raw: unknown): AcpSlashCommand[] {
  const commands = Array.isArray(raw) ? raw : [];
  return commands
    .filter((c): c is { name: string; description?: string } => Boolean(c && typeof (c as { name?: unknown }).name === 'string'))
    .map((c) => ({
      name: c.name,
      description: String(c.description || ''),
      source: 'acp' as const,
    }));
}

function applySessionMetadata(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  updateType: string,
  update: Record<string, unknown>
): void {
  if (updateType === 'available_commands_update') {
    state.acpCommands = normalizeAcpCommands(update.availableCommands);
    patches.push({ kind: 'metadata_update', availableCommands: mergeSlashCommands(state.acpCommands) });
  } else if (updateType === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
    state.title = update.title.trim();
    patches.push({ kind: 'metadata_update', title: state.title });
  } else if (updateType === 'current_mode_update' && typeof update.currentModeId === 'string') {
    state.modes = state.modes
      ? { ...state.modes, currentModeId: update.currentModeId }
      : { currentModeId: update.currentModeId, availableModes: [] };
    patches.push({ kind: 'metadata_update', modes: state.modes });
  } else if (updateType === 'config_option_update' && Array.isArray(update.configOptions)) {
    state.configOptions = normalizeConfigOptions(update.configOptions);
    patches.push({ kind: 'metadata_update', configOptions: state.configOptions });
  }
}

interface SubagentOwner {
  source: AcpConnectionIdentity;
  turn: ActiveTurnTiming;
}

interface ChildWrite {
  owner: SubagentOwner;
  key: string;
  view?: ManagedSessionState;
  pending?: { text: string; queued: boolean; started: boolean; cancelling: boolean };
  failure?: string;
}

function unsupportedSubagentConnection(source?: AcpConnectionIdentity) {
  if (!source) return 'ACP 连接已断开';
  if (source.processPerSession !== false) return '独立进程模式下只能查看，无法安全续聊';
  if (source.version !== '1.5.30' || source.name !== 'Antigravity ACP Server' || source.protocolVersion !== 1) {
    return '仅支持 AGY 1.5.30 的原生 ACP 连接';
  }
}

function childMode(row: SubagentObservation): 'queue' | 'continue' | undefined {
  if (row.status === 'active') return 'queue';
  if (row.status === 'stopped' && row.terminationReason === 'NO_TOOL_CALL' && row.fullyIdle === true) return 'continue';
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
  private readonly readBackgroundTasks: typeof readAgyBackgroundTasks;
  private commandConnection?: BackgroundConnection;
  private readonly readGeneratorMetrics?: typeof readAgyGeneratorMetrics;
  private readonly bootId?: string;
  private readonly onTurnFinished?: (sessionId: string) => void;
  private readonly isSocketAuthorized?: (ws: WebSocket) => boolean;
  private readonly sessions = new Map<string, ManagedSessionState>();
  private readonly observer?: SubagentObserver;
  private readonly childViews = new Map<string, ManagedSessionState>();
  private readonly subagentOwners = new Map<string, SubagentOwner>();
  private readonly childWrites = new Map<string, ChildWrite>();
  private readonly childLoads = new Map<string, Promise<ManagedSessionState>>();
  private readonly loadedInCurrentAcp = new Set<string>();
  private readonly loadingPromises = new Map<string, Promise<ManagedSessionState>>();
  private readonly rehydratePromises = new Map<string, Promise<void>>();
  private readonly closingPromises = new Map<string, Promise<void>>();
  private readonly alignPromises = new Map<string, Promise<void>>();
  private readonly textFinalizeTimers = new Map<string, { timer: NodeJS.Timeout; key: string }>();
  private activeCreateSessionCount = 0;
  private activePromptAdmissions = 0;
  private deletingSession = false;
  private readonly knownTitles = new Map<string, string>();
  private readonly knownSessionCwds = new Map<string, string>();
  private readonly lastSessionStateVersion = new Map<string, number>();
  private readonly sessionPreferredConfig = new Map<string, PreferredSessionConfig>();
  private readonly rawUsageMap = new Map<string, ContextUsage>();
  private readonly sessionLabels: SessionLabels;
  private readonly compactionHistory: CompactionHistory;
  private readonly readContextEstimate: NonNullable<SessionManagerOptions['readContextEstimate']>;
  private readonly compactPromises = new Map<string, Promise<void>>();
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
    this.observer = options.observer;
    this.readBackgroundTasks = options.readBackgroundTasks ?? readAgyBackgroundTasks;
    this.setCommandConnection(acp.getConnectionIdentity?.());
    acp.on('processStarted', () => {
      this.setCommandConnection(undefined);
      this.resetSubagents();
    });
    this.workspaces = workspaces;
    this.initialMetaWaitMs = options.initialMetaWaitMs ?? 600;
    this.textIdleFinalizeMs = Math.max(0, options.textIdleFinalizeMs ?? 1500);
    this.maxIdleSessions = options.maxIdleSessions ?? 15;
    this.agySettingsPath = options.agySettingsPath;
    this.webuiSettingsPath = options.webuiSettingsPath;
    this.applyCliPermissions = options.applyCliPermissions ?? Boolean(options.agySettingsPath);
    this.attachments = options.attachments;
    this.turnMetrics = options.turnMetrics;
    this.readGeneratorMetrics = options.readGeneratorMetrics;
    this.sessionLabels = new SessionLabels(options.sessionLabelsPath);
    this.brainRoots = options.brainRoots ?? [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    this.compactionHistory = new CompactionHistory(this.brainRoots, options.compactionHistoryPath);
    this.readContextEstimate = options.readContextEstimate ?? readAgyContextEstimate;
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
      this.setCommandConnection(status.connected ? this.acp.getConnectionIdentity?.() : undefined);
      this.broadcastGlobal({
        type: 'acp_status',
        connected: status.connected,
        version: status.version,
        error: status.error,
      });
      if (!status.connected) {
        this.resetSubagents();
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
          this.interruptDaemons(s, 'unknown');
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
      this.detachChildViews(ws);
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
    for (const entry of state.pendingPermissions.values()) this.completePermission(state, entry);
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
    this.stopCommandWatch(state, false);
    this.removeChildViews(state.sessionId);
    this.clearTextIdleTimer(state.sessionId);
    this.detachRevokedSessionSubscribers(state);
    state.activeTurn?.generations?.abort();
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

  private async rawSessionList() {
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
    return this.inFlightRawList;
  }

  private resolveListedTitle(sessionId: string, active: ManagedSessionState | undefined, listed?: string) {
    const title = this.sessionLabels.title(sessionId) || listed?.trim();
    if (!title) return active?.title || 'Untitled session';
    this.knownTitles.set(sessionId, title);
    if (active && active.title !== title) {
      active.title = title;
      this.broadcastSession(active, { type: 'session_delta', sessionId, patch: { kind: 'metadata_update', title } });
    }
    return title;
  }

  private listedSessionState(active?: ManagedSessionState) {
    return {
      isRunning: active?.isRunning || false,
      pendingPermissionCount: active?.pendingPermissions.size || 0,
      pendingElicitationCount: active?.pendingElicitations.size || 0,
    };
  }

  private isMainListEntry(id?: string): id is string {
    return Boolean(id && !this.sessionLabels.isSide(id));
  }

  private listedWorkspace(sessionId: string, rawCwd: string | undefined, trusted: Map<string, ReturnType<WorkspaceService['listTrusted']>[number]>) {
    const nativeCwd = rawCwd ? toNativePath(rawCwd) : '';
    const normalizedCwd = nativeCwd ? normalizeWorkspacePath(nativeCwd) : '';
    if (nativeCwd) this.knownSessionCwds.set(sessionId, nativeCwd);
    const ws = normalizedCwd ? trusted.get(normalizedCwd) : undefined;
    const allowAny = this.workspaces.allowsAnyWorkspace?.();
    return {
      cwd: ws?.path || nativeCwd,
      normalizedCwd,
      workspaceName: ws?.name || (nativeCwd ? path.basename(nativeCwd) : 'Unknown'),
      isTrustedWorkspace: Boolean(ws || (allowAny && nativeCwd)),
    };
  }

  private visibleWorkspace(workspace: Pick<SessionSummary, 'normalizedCwd' | 'isTrustedWorkspace'>,
    active: ManagedSessionState | undefined, includeUntrusted: boolean, filter?: string) {
    if (active && !workspace.isTrustedWorkspace) this.revokeUntrustedSession(active);
    if (!includeUntrusted && !workspace.isTrustedWorkspace) return false;
    return !filter || workspace.normalizedCwd === filter;
  }

  async listSessions(workspaceFilter?: string, includeUntrusted = false): Promise<SessionSummary[]> {
    const trusted = new Map(this.workspaces.listTrusted().map(w => [w.normalizedPath, w]));
    const filterNorm = workspaceFilter && normalizeWorkspacePath(workspaceFilter);
    const results: SessionSummary[] = [];
    for (const { sessionId, cwd, title, updatedAt } of await this.rawSessionList()) {
      if (!this.isMainListEntry(sessionId)) continue;
      const workspace = this.listedWorkspace(sessionId, cwd, trusted);
      const rootId = this.observer?.rootOf(sessionId);
      if (rootId) {
        const root = this.sessions.get(rootId);
        if (root) this.clearChildPermissions(root);
        continue;
      }
      const active = this.sessions.get(sessionId);
      if (!this.visibleWorkspace(workspace, active, includeUntrusted, filterNorm)) continue;
      results.push({
        sessionId, ...workspace, title: this.resolveListedTitle(sessionId, active, title),
        updatedAt: updatedAt || '', ...this.listedSessionState(active),
      });
    }
    return results;
  }

  private async findManagedSession(sessionId: string): Promise<SessionSummary> {
    const session = (await this.listSessions()).find((item) => item.sessionId === sessionId);
    if (!session) throw new WorkspaceError('找不到此会话，或它不在受信任的工作区', 404);
    return session;
  }

  async renameSession(sessionId: string, title: string): Promise<string> {
    const session = await this.findManagedSession(sessionId);
    this.workspaces.assertTrusted(session.cwd);
    const name = this.sessionLabels.rename(sessionId, title);
    this.knownTitles.set(sessionId, name);
    const state = this.sessions.get(sessionId);
    if (state) {
      state.title = name;
      this.broadcastSession(state, { type: 'session_delta', sessionId, patch: { kind: 'metadata_update', title: name } });
    }
    return name;
  }

  async assertSessionDeletable(sessionId: string): Promise<void> {
    if (!SESSION_UUID_RE.test(sessionId)) throw new WorkspaceError('删除需要完整的会话 ID', 400);
    await this.findManagedSession(sessionId);
    this.assertDeletionIdle();
  }

  private assertDeletionIdle(): void {
    if (this.hasAnyActiveWork()) {
      throw new WorkspaceError('请等所有会话空闲且没有待处理请求后再删除', 409);
    }
  }

  async deleteSavedSession(sessionId: string, remove: () => Promise<void>): Promise<void> {
    const cwd = this.knownSessionCwds.get(sessionId);
    if (!cwd) throw new WorkspaceError('此会话已不存在', 404);
    this.workspaces.assertTrusted(cwd);
    this.assertDeletionIdle();
    this.deletingSession = true;
    try {
      await this.acp.stopForMaintenance();
      this.workspaces.assertTrusted(cwd);
      await remove();
      this.forgetDeletedSession(sessionId);
    } finally {
      await this.acp.resumeAfterMaintenance().catch(() => {
        console.warn('[session] ACP did not resume after deletion; the next request will reconnect');
      });
      this.deletingSession = false;
    }
  }

  private forgetDeletedSession(sessionId: string): void {
    this.removeChildViews(sessionId);
    this.observer?.forget(sessionId);
    this.clearTextIdleTimer(sessionId);
    this.stopCommandWatch(this.sessions.get(sessionId), false);
    this.sessions.delete(sessionId);
    this.knownTitles.delete(sessionId);
    this.knownSessionCwds.delete(sessionId);
    this.rawUsageMap.delete(sessionId);
    this.sessionPreferredConfig.delete(sessionId);
    this.attachments?.revokeBySession(sessionId);
    try {
      this.sessionLabels.delete(sessionId);
    } catch {
      console.warn('[session] Could not remove the WebUI display name of a deleted session');
    }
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

  async forkSession(
    parentSessionId: string,
    rawCwd: string | undefined,
    kind: SessionLabel['kind'],
    prefs?: PreferredSessionConfig
  ): Promise<SessionSnapshot> {
    if (this.sessionLabels.isSide(parentSessionId)) {
      throw new WorkspaceError('请从主会话创建分支或侧聊', 400);
    }
    const parent = await this.loadOrGetSession(parentSessionId, undefined, false, undefined, 1);
    if (this.compactPromises.has(parentSessionId)) throw new WorkspaceError('请等当前会话压缩完成后再操作', 409);
    if (rawCwd && normalizeWorkspacePath(rawCwd) !== normalizeWorkspacePath(parent.cwd)) {
      throw new WorkspaceError('请求的工作空间与原会话不一致', 403);
    }
    const label: SessionLabel = kind === 'side'
      ? { kind, parentSessionId }
      : { kind, title: `fork: ${parent.title || 'Untitled session'}` };

    this.activeCreateSessionCount += 1;
    try {
      const state = this.sessions.get(parentSessionId)!;
      await this.ensureSessionLoadedInAcp(state);
      return await this.createFork(state, label, prefs);
    } finally {
      this.activeCreateSessionCount -= 1;
    }
  }

  private async createFork(parent: ManagedSessionState, label: SessionLabel, prefs?: PreferredSessionConfig) {
    const resp = await this.acp.request<{
      sessionId?: string;
      modes?: AcpModesState;
      configOptions?: unknown[];
    }>('session/fork', { sessionId: parent.sessionId, cwd: parent.cwd, mcpServers: [] });
    const sessionId = resp?.sessionId;
    if (!sessionId || sessionId === parent.sessionId) throw new Error('Antigravity 未能创建分支');
    this.sessionLabels.set(sessionId, label);
    this.knownSessionCwds.set(sessionId, parent.cwd);
    const inheritedPrefs = this.sessionPreferredConfig.get(parent.sessionId);
    if (label.kind === 'fork') {
      return this.loadOrGetSession(sessionId, parent.cwd, false, inheritedPrefs, 'auto');
    }
    const state = this.createEmptyState(sessionId, parent.cwd);
    state.modes = resp.modes ?? parent.modes;
    state.configOptions = normalizeConfigOptions(resp.configOptions);
    this.loadedInCurrentAcp.add(sessionId);
    this.sessions.set(sessionId, state);
    this.evictIdleSessionsIfNeeded(sessionId);
    await this.applyPreferredConfigOptions(state, { ...inheritedPrefs, ...prefs }, true);
    await this.refreshBackgroundTasks(state);
    return this.buildSnapshot(state, 'auto');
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

  private setCommandConnection(source: AcpConnectionIdentity | undefined): void {
    if (this.commandConnection?.source === source) return;
    this.commandConnection = source && { source, connectedAt: Date.now() };
    for (const state of this.sessions.values()) this.stopCommandWatch(state, true);
  }

  private backgroundPatch(state: ManagedSessionState): SessionDeltaPatch {
    return { kind: 'background_tasks_update', backgroundTasks: state.backgroundTasks ?? null };
  }

  private updateBackgroundTasks(state: ManagedSessionState, tasks: BackgroundCommandTask[] | null): void {
    if (isDeepStrictEqual(state.backgroundTasks ?? null, tasks)) return;
    state.backgroundTasks = tasks;
    this.broadcastSession(state, { type: 'session_delta', sessionId: state.sessionId, patch: this.backgroundPatch(state) });
  }

  private withLiveEvidence(tasks: BackgroundCommandTask[] | null | undefined, watch?: SessionCommandWatch): BackgroundCommandTask[] | null {
    if (!tasks) return null;
    return tasks.map(task => task.status === 'running' && !watch?.activeToolCallIds.has(task.toolCallId)
      ? { ...task, status: 'unknown' } : task);
  }

  private expireRunningTasks(state: ManagedSessionState): void {
    this.updateBackgroundTasks(state, this.withLiveEvidence(state.backgroundTasks, state.commandWatch));
  }

  private stopCommandWatch(state: ManagedSessionState | undefined, notify: boolean): void {
    if (!state) return;
    state.commandWatch?.dispose();
    state.commandWatch = undefined;
    if (notify) this.expireRunningTasks(state);
    else state.backgroundTasks = null;
  }

  private hasLiveCommand(state: ManagedSessionState): boolean {
    const watch = state.commandWatch;
    return !!watch && watch.activeToolCallIds.size > 0 && this.commandWatchCurrent(state, watch);
  }

  private commandWatchCurrent(state: ManagedSessionState, watch: SessionCommandWatch): boolean {
    if (this.sessions.get(watch.sessionId) !== state || state.commandWatch !== watch) return false;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return false;
    }
    if (this.acp.getConnectionIdentity?.() === watch.source) return true;
    this.stopCommandWatch(state, true);
    return false;
  }

  private commandWatch(state: ManagedSessionState): SessionCommandWatch | undefined {
    const connection = this.commandConnection;
    if (!connection || this.acp.getConnectionIdentity?.() !== connection.source || state.isReplaying) return;
    if (this.sessions.get(state.sessionId) !== state || !this.isCwdCurrentlyTrusted(state.cwd)) return;
    return state.commandWatch ??= new SessionCommandWatch(state.sessionId, connection.source, connection.connectedAt,
      watch => this.collectBackgroundTasks(state, watch));
  }

  private async refreshBackgroundTasks(state: ManagedSessionState): Promise<void> {
    if (state.commandWatch) this.commandWatchCurrent(state, state.commandWatch);
    await this.commandWatch(state)?.refresh();
    this.assertSessionTrusted(state);
    if (this.sessions.get(state.sessionId) !== state) throw new WorkspaceError('会话已关闭', 409);
  }

  private async collectBackgroundTasks(state: ManagedSessionState, watch: SessionCommandWatch): Promise<void> {
    if (!this.commandWatchCurrent(state, watch)) return;
    const root = this.brainRoots[0];
    const { sessionId, source } = watch;
    const sampledAt = Date.now();
    const tasks = root && usesVerifiedStepIds(source) && SESSION_UUID_RE.test(sessionId)
      ? await this.readBackgroundTasks({
          source, sessionId, conversationsDir: path.join(path.dirname(root), 'conversations'),
          currentConnection: () => this.commandWatchCurrent(state, watch) ? watch : undefined,
        }).catch(() => undefined)
      : undefined;
    if (!this.commandWatchCurrent(state, watch)) return;
    watch.reconcile(tasks, sampledAt);
    this.updateBackgroundTasks(state, this.withLiveEvidence(tasks, watch));
  }

  private observeCommand(state: ManagedSessionState, update: Record<string, unknown>, tool: ToolCallItem): void {
    if (tool.name !== 'run_command' || update.toolCallId !== tool.toolCallId) return;
    if (update.name !== 'run_command' && !state.commandWatch?.activeToolCallIds.has(tool.toolCallId)) return;
    const watch = this.commandWatch(state);
    if (!watch) return;
    watch.observe(tool);
    this.expireRunningTasks(state);
  }

  private interruptCommands(state: ManagedSessionState, messages: ChatMessage[]): void {
    const watch = state.commandWatch;
    if (!watch?.activeToolCallIds.size) return;
    for (const message of messages) {
      for (const block of message.blocks) {
        if (block.kind === 'tool' && watch.activeToolCallIds.has(block.tool.toolCallId)) watch.finish(block.tool.toolCallId);
      }
    }
    this.expireRunningTasks(state);
  }

  private sessionHasActiveWork(state: ManagedSessionState): boolean {
    return state.isRunning || state.pendingPermissions.size > 0 || state.pendingElicitations.size > 0 ||
      this.compactPromises.has(state.sessionId) || this.hasActiveSubagent(state.sessionId) || this.hasLiveCommand(state);
  }

  hasAnyActiveWork(excludeSessionId?: string): boolean {
    if (this.childLoads.size || this.deletingSession || this.activeCreateSessionCount > 0 || this.activePromptAdmissions > 0 || this.rehydratePromises.size > 0) return true;
    if ([...this.loadingPromises.keys()].some((id) => id !== excludeSessionId)) return true;
    return [...this.sessions.values()].some((state) =>
      this.sessionHasActiveWork(state) || (state.sessionId !== excludeSessionId && (state.isReplaying || state.silentRehydrate))
    );
  }

  async loadOrGetSession(
    sessionId: string,
    rawCwd?: string,
    forceReload = false,
    preferredConfig?: PreferredSessionConfig,
    messageLimit?: SessionMessageLimit
  ): Promise<SessionSnapshot> {
    this.assertMainSession(sessionId);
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
      if (!forceReload || this.sessionHasActiveWork(existing)) {
        existing.lastActiveAt = Date.now();
        if (!existing.isRunning && existing.configOptions.length > 0) {
          await this.alignCachedSessionConfigSerialized(existing, preferredConfig);
        }
        await this.refreshBackgroundTasks(existing);
        return this.buildSnapshot(existing, messageLimit);
      }
    }

    this.stopCommandWatch(existing, false);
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
    let knownTitle = this.sessionLabels.title(sessionId) || this.knownTitles.get(sessionId) || '';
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
      await this.restoreCompactionHistory(state);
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
          !this.sessionHasActiveWork(s) &&
          !this.loadingPromises.has(s.sessionId) &&
          !this.rehydratePromises.has(s.sessionId) &&
          !this.closingPromises.has(s.sessionId) &&
          !s.isReplaying &&
          !s.silentRehydrate &&
          s.subscribers.size === 0
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    for (const st of candidates) {
      if (this.sessions.size <= this.maxIdleSessions) break;
      this.clearTextIdleTimer(st.sessionId);
      this.recordSessionStateVersion(st.sessionId, st.stateVersion);
      this.removeChildViews(st.sessionId);
      this.stopCommandWatch(st, false);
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
      this.stopCommandWatch(state, true);
      this.cancelSessionPendingInteractions(state);
      this.sessions.delete(sessionId);
    }

    this.removeChildViews(sessionId);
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

  private assertMainSession(sessionId: string) {
    if (this.deletingSession) throw new WorkspaceError('正在删除会话，请稍候再加载', 409);
    if (this.observer?.rootOf(sessionId)) throw new WorkspaceError('普通会话入口对子会话只读，请从所属会话的后台 Agent 打开', 403);
  }

  private hasActiveSubagent(rootId: string) {
    return this.observer?.list(rootId).some(row => row.status === 'active' || row.status === 'started' ||
      this.childWrites.get(row.conversationId)?.pending) ?? false;
  }

  private resetSubagents() {
    for (const state of this.sessions.values()) this.clearChildPermissions(state, true);
    this.subagentOwners.clear();
    this.childWrites.clear();
    for (const id of this.childViews.keys()) this.dropChildView(id);
    this.childLoads.clear();
    this.observer?.markDisconnected();
  }

  private detachChildViews(ws: WebSocket, rootId?: string) {
    for (const [id, state] of this.childViews) {
      if (rootId && this.observer?.rootOf(id) !== rootId) continue;
      state.subscribers.delete(ws);
      this.socketDesiredSubs.get(ws)?.delete(id);
    }
    this.trimChildViews();
  }

  private dropChildView(id: string) {
    const view = this.childViews.get(id);
    this.childViews.delete(id);
    view?.childGenerations?.abort();
  }

  private trimChildViews() {
    const idle = [...this.childViews.values()]
      .filter(view => !view.isReplaying && !view.subscribers.size && !this.childLoads.has(view.sessionId) && !this.childWrites.has(view.sessionId))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    for (const view of idle.slice(this.maxIdleSessions)) this.dropChildView(view.sessionId);
  }

  private removeChildViews(rootId: string) {
    this.subagentOwners.delete(rootId);
    for (const row of this.observer?.list(rootId) ?? []) {
      const id = row.conversationId;
      const view = this.childViews.get(id);
      for (const ws of view?.subscribers ?? []) {
        this.sendWs(ws, { type: 'subagent_error', rootId, sessionId: id, message: '子会话已不可访问' });
      }
      this.childWrites.delete(id);
      this.dropChildView(id);
    }
  }

  publishSubagents(rootId: string, event?: SubagentObservation) {
    const state = this.sessions.get(rootId);
    if (!state || !this.observer) return;
    this.clearChildPermissions(state);
    if (event && event.rootConversationId === rootId) {
      this.observeChildWrite(state, event);
      this.childViews.get(event.conversationId)?.childGenerations?.schedule();
    }
    const patch = { kind: 'subagents_update' as const, subagents: this.observer.list(rootId) };
    this.broadcastSession(state, { type: 'session_delta', sessionId: rootId, patch });
    this.publishChildControls(state);
  }

  private trackSubagentOwner(root: ManagedSessionState, request: Promise<unknown>) {
    if (!this.observer) return;
    const source = this.acp.getConnectionIdentity?.();
    const { sessionId, activeTurn } = root;
    if (!source || !activeTurn || unsupportedSubagentConnection(source)) return;
    if (root.activePromptCount !== 1) {
      this.subagentOwners.delete(sessionId);
      this.publishChildControls(root);
      return;
    }
    const owner = { source, turn: activeTurn };
    this.subagentOwners.set(sessionId, owner);
    const finish = () => {
      if (this.subagentOwners.get(sessionId) === owner) this.subagentOwners.delete(sessionId);
      for (const [id, write] of this.childWrites) {
        if (write.owner === owner && !write.pending) this.childWrites.delete(id);
      }
      this.publishChildControls(root);
    };
    void request.then(finish, finish);
  }

  private childOwnerActive(root: ManagedSessionState, owner: SubagentOwner) {
    return this.subagentOwners.get(root.sessionId) === owner && this.loadedInCurrentAcp.has(root.sessionId) &&
      root.activeTurn === owner.turn && !owner.turn.wasCancelled && !owner.turn.hadError &&
      root.activePromptCount === 1 && root.isRunning && !root.isCompacting && !this.compactPromises.has(root.sessionId);
  }

  private observeChildWrite(root: ManagedSessionState, row: SubagentObservation) {
    const id = row.conversationId;
    const owner = this.subagentOwners.get(root.sessionId);
    if (row.hookEventName === 'SessionStart' && row.status === 'started' && owner && this.childOwnerActive(root, owner)) {
      this.childWrites.set(id, { owner, key: crypto.randomUUID() });
      return;
    }
    const write = this.childWrites.get(id);
    if (!write) return;
    if (row.status === 'unknown') write.failure = '无法确认子会话的运行状态';
    if (!write.pending) write.key = crypto.randomUUID();
    if (row.hookEventName === 'PreInvocation') this.beginChildInput(root, id, write);
  }

  private beginChildInput(root: ManagedSessionState, id: string, write: ChildWrite) {
    const { view, pending } = write;
    if (!pending || pending.started || pending.cancelling || !view || this.childViews.get(id) !== view) return;
    if (write.owner.source !== this.acp.getConnectionIdentity() || !this.isCwdCurrentlyTrusted(root.cwd)) return;
    pending.started = true;
    const content = { type: 'text', text: pending.text };
    const patches = applyAcpSessionUpdate(view, { sessionUpdate: 'user_message_chunk', content });
    view.pendingLocalPromptTexts.push(pending.text.trim());
    this.publishChildPatches(root.sessionId, view, patches);
  }

  private childControl(root: ManagedSessionState, row: SubagentObservation): SubagentControl {
    const source = this.acp.getConnectionIdentity?.();
    const reason = unsupportedSubagentConnection(source);
    if (reason) return { mode: 'disabled', reason };
    const write = this.childWrites.get(row.conversationId);
    if (!write || write.owner.source !== source || !write.view || write.view !== this.childViews.get(row.conversationId)) {
      return { mode: 'disabled', reason: '仅支持当前主任务创建的 Agent，且主任务须仍在运行' };
    }
    if (!write.pending) return this.idleChildControl(root, row, write);
    return this.pendingChildControl(write.key, write.pending);
  }

  private pendingChildControl(key: string, pending: NonNullable<ChildWrite['pending']>): SubagentControl {
    const mode = pending.cancelling ? 'cancelling' : pending.queued && !pending.started ? 'queued' : 'running';
    return { mode, key, queuedText: pending.started ? undefined : pending.text };
  }

  private idleChildControl(root: ManagedSessionState, row: SubagentObservation, write: ChildWrite): SubagentControl {
    if (write.failure) return { mode: 'disabled', reason: write.failure };
    if (!this.childOwnerActive(root, write.owner)) return { mode: 'disabled', reason: '主会话原请求已结束或状态已变化' };
    if (root.pendingPermissions.size || root.pendingElicitations.size) return { mode: 'disabled', reason: '请先在主会话处理待确认的请求' };
    const mode = childMode(row);
    if (!mode) return { mode: 'disabled', reason: '仅在运行中或已正常停止并空闲时可继续' };
    return { mode, key: write.key };
  }

  private publishChildControls(root: ManagedSessionState) {
    if (!this.childViews.size || !this.observer || !this.isCwdCurrentlyTrusted(root.cwd)) return;
    const rootId = root.sessionId;
    for (const row of this.observer.list(rootId)) {
      const sessionId = row.conversationId;
      const view = this.childViews.get(sessionId);
      if (!view?.subscribers.size) continue;
      const control = this.childControl(root, row);
      for (const ws of view.subscribers) {
        if (this.canViewChild(ws, rootId, sessionId)) this.sendWs(ws, { type: 'subagent_control', rootId, sessionId, control });
      }
    }
  }

  private requireChildWrite(rootId: string, id: string, key: unknown) {
    const root = this.verifyChild(rootId, id);
    const row = this.observer?.list(rootId).find(item => item.conversationId === id);
    const write = this.childWrites.get(id);
    if (!row || !write?.view || write.view.isReplaying) throw new WorkspaceError('请先打开当前主任务创建的子会话', 409);
    const control = this.childControl(root, row);
    if (control.mode === 'disabled') throw new WorkspaceError(control.reason, 409);
    if (key !== control.key) throw new WorkspaceError('子会话已变化或指令已提交，请核对最新内容', 409);
    return { root, write, mode: control.mode };
  }

  sendSubagentPrompt(rootId: string, id: string, key: unknown, text: unknown) {
    const { root, write, mode } = this.requireChildWrite(rootId, id, key);
    if (mode !== 'queue' && mode !== 'continue') throw new WorkspaceError('已有指令在处理', 409);
    if (typeof text !== 'string' || !text.trim() || text.length > 16000 || text.trimStart().startsWith('/')) {
      throw new WorkspaceError('请输入 1 至 16000 个字符的普通文本，不支持斜杠命令', 400);
    }
    write.key = crypto.randomUUID();
    write.pending = { text, queued: mode === 'queue', started: false, cancelling: false };
    try {
      const request = this.acp.promptSubagent(write.owner.source, id, text);
      void request.then(result => this.finishChildPrompt(root, id, write, result?.stopReason),
        () => this.finishChildPrompt(root, id, write));
    } catch {
      this.finishChildPrompt(root, id, write);
      throw new WorkspaceError('子会话连接已变化，无法发送', 409);
    }
    this.publishChildControls(root);
    return mode;
  }

  private finishChildPrompt(root: ManagedSessionState, id: string, write: ChildWrite, stopReason?: string) {
    if (this.childWrites.get(id) !== write || !write.pending || !write.view) return;
    if (stopReason !== 'end_turn' || !write.pending.started || write.pending.cancelling) {
      write.failure = stopReason === 'cancelled' ? '本次子会话请求已取消' : '未确认本次指令正常结束，请核对会话记录';
    }
    write.pending = undefined;
    write.key = crypto.randomUUID();
    write.view.pendingLocalPromptTexts.length = 0;
    write.view.childGenerations?.schedule();
    if (!this.childOwnerActive(root, write.owner)) this.childWrites.delete(id);
    this.publishChildControls(root);
  }

  cancelSubagentPrompt(rootId: string, id: string, key: unknown) {
    const { root, write, mode } = this.requireChildWrite(rootId, id, key);
    if (!write.pending || (mode !== 'queued' && mode !== 'running')) throw new WorkspaceError('当前没有可停止的子任务', 409);
    try {
      this.acp.cancelSubagent(write.owner.source, id);
    } catch {
      throw new WorkspaceError('无法确认停止请求，请检查连接', 409);
    }
    write.pending.cancelling = true;
    for (const entry of root.pendingPermissions.values()) {
      if (entry.permission.sessionId === id) this.completePermission(root, entry);
    }
    this.publishChildControls(root);
  }

  private cancelChildWrites(root: ManagedSessionState) {
    this.subagentOwners.delete(root.sessionId);
    for (const [id, write] of this.childWrites) {
      if (write.owner.turn !== root.activeTurn || !write.pending || write.pending.cancelling) continue;
      try {
        this.acp.cancelSubagent(write.owner.source, id);
        write.pending.cancelling = true;
      } catch {
        write.failure = '无法确认子任务已停止';
      }
    }
    this.publishChildControls(root);
  }

  private requireRoot(rootId: string) {
    const root = this.sessions.get(rootId);
    if (!root || root.isReplaying || this.deletingSession) throw new WorkspaceError('请先打开所属会话', 404);
    this.assertSessionTrusted(root);
    return root;
  }

  listSubagents(rootId: string) {
    this.requireRoot(rootId);
    return this.observer?.list(rootId) ?? [];
  }

  private verifyChild(rootId: string, id: string) {
    if (!this.observer || this.observer.rootOf(id) !== rootId || !SESSION_UUID_RE.test(id)) {
      throw new WorkspaceError('找不到此子会话', 404);
    }
    const root = this.requireRoot(rootId);
    const cwd = this.knownSessionCwds.get(id);
    const view = this.childViews.get(id);
    if ((view && view.cwd !== root.cwd) || (cwd && normalizeWorkspacePath(cwd) !== normalizeWorkspacePath(root.cwd))) {
      throw new WorkspaceError('子会话工作区不匹配', 403);
    }
    return root;
  }

  private prepareChildMetrics(rootId: string, view: ManagedSessionState, source?: AcpConnectionIdentity) {
    const root = this.brainRoots[0];
    if (!root || !source || unsupportedSubagentConnection(source)) return;
    const { sessionId } = view;
    const isCurrent = () => {
      if (this.childViews.get(sessionId) !== view || this.acp.getConnectionIdentity() !== source) return false;
      try {
        return !unsupportedSubagentConnection(source) && this.verifyChild(rootId, sessionId).cwd === view.cwd;
      } catch {
        return false;
      }
    };
    view.childGenerations = new TurnGenerationMetrics({
      root, sessionId, source, isCurrent,
      emit: patch => {
        if (!view.isReplaying && isCurrent()) this.publishChildPatches(rootId, view, [patch]);
      },
    }, 'child');
  }

  private bindLoadedChild(view: ManagedSessionState, source?: AcpConnectionIdentity) {
    const write = this.childWrites.get(view.sessionId);
    if (write && write.owner.source === source && source === this.acp.getConnectionIdentity()) write.view = view;
  }

  private async replayChild(rootId: string, id: string, state: ManagedSessionState) {
    try {
      await this.listSessions(undefined, true);
      this.verifyChild(rootId, id);
      if (this.childViews.get(id) !== state) throw new WorkspaceError('连接已变化', 409);
      const source = this.acp.getConnectionIdentity?.();
      this.prepareChildMetrics(rootId, state, source);
      const resp = await this.acp.request<{ sessionId?: string; cwd?: string }>('session/load', {
        sessionId: id, cwd: state.cwd, mcpServers: [],
      });
      if (resp?.sessionId && resp.sessionId !== id) throw new WorkspaceError('子会话不匹配', 403);
      if (resp?.cwd && normalizeWorkspacePath(resp.cwd) !== normalizeWorkspacePath(state.cwd)) {
        throw new WorkspaceError('子会话工作区不匹配', 403);
      }
      await state.childGenerations?.childLoaded();
      this.bindLoadedChild(state, source);
      state.isReplaying = false;
      return state;
    } catch (error) {
      if (this.childViews.get(id) === state) this.dropChildView(id);
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError('无法加载子会话，请稍后重试', 502);
    }
  }

  private async childView(rootId: string, id: string) {
    const root = this.verifyChild(rootId, id);
    this.trimChildViews();
    const cached = this.childViews.get(id);
    if (cached && !cached.isReplaying) return cached;
    let pending = this.childLoads.get(id);
    if (!pending) {
      const state = this.createEmptyState(id, root.cwd);
      state.isReplaying = true;
      this.childViews.set(id, state);
      pending = this.replayChild(rootId, id, state).finally(() => {
        if (this.childLoads.get(id) === pending) this.childLoads.delete(id);
      });
      this.childLoads.set(id, pending);
    }
    const view = await pending;
    this.verifyChild(rootId, id);
    if (this.childViews.get(id) !== view) throw new WorkspaceError('连接已变化', 409);
    return view;
  }

  private snapshotChild(rootId: string, state: ManagedSessionState) {
    const root = this.verifyChild(rootId, state.sessionId);
    if (this.childViews.get(state.sessionId) !== state || root.cwd !== state.cwd) {
      throw new WorkspaceError('子会话已不可访问', 403);
    }
    if (state.childGenerations && !state.childGenerations.current()) state.childGenerations = undefined;
    state.lastActiveAt = Date.now();
    const snapshot = this.buildSnapshot(state, 'auto-desktop');
    const row = this.listSubagents(rootId).find(item => item.conversationId === state.sessionId);
    if (!row) throw new WorkspaceError('找不到此子会话', 404);
    snapshot.subagentControl = this.childControl(root, row);
    snapshot.isRunning = row.status === 'started' || row.status === 'active' || Boolean(this.childWrites.get(state.sessionId)?.pending);
    return snapshot;
  }

  async subagentSnapshot(rootId: string, childId: string) {
    return this.snapshotChild(rootId, await this.childView(rootId, childId.toLowerCase()));
  }

  private canViewChild(ws: WebSocket, rootId: string, id: string, seq?: number) {
    return this.isSocketSubDesired(ws, id, seq) && this.sessions.get(rootId)?.subscribers.has(ws) &&
      this.canSendToSocket(ws);
  }

  private async subscribeChild(ws: WebSocket, rootId: string, id: string, seq: number) {
    try {
      if (!this.canViewChild(ws, rootId, id, seq)) {
        this.sendWs(ws, { type: 'error', sessionId: id, message: '请先订阅所属会话' });
        return;
      }
      const view = await this.childView(rootId, id);
      if (!this.canViewChild(ws, rootId, id, seq)) return;
      const snapshot = this.snapshotChild(rootId, view);
      const live = this.acp.getConnectionIdentity?.()?.processPerSession === false;
      view.subscribers.add(ws);
      this.sendWs(ws, { type: 'subagent_snapshot', rootId, snapshot, live });
    } catch {
      if (!this.isSocketSubDesired(ws, id, seq)) return;
      this.sendWs(ws, { type: 'subagent_error', rootId, sessionId: id, message: '无法读取子会话，请检查连接和工作区授权。' });
    }
  }

  private applySubagentUpdate(id: string, update: Record<string, unknown>): boolean {
    const view = this.childViews.get(id);
    if (!view) return false;
    const rootId = this.observer?.rootOf(id);
    if (!rootId) {
      this.dropChildView(id);
      return true;
    }
    try {
      this.verifyChild(rootId, id);
    } catch {
      this.removeChildViews(rootId);
      return true;
    }
    const patches = applyAcpSessionUpdate(view, update);
    if (!view.isReplaying) this.publishChildPatches(rootId, view, patches);
    for (const patch of patches) {
      const message = patch.kind === 'tool_upsert' ? view.messages.find(item => item.id === patch.messageId) : view.messages.at(-1);
      view.childGenerations?.observe(message, update, patch);
    }
    return true;
  }

  private publishChildPatches(rootId: string, view: ManagedSessionState, patches: SessionDeltaPatch[]) {
    const id = view.sessionId;
    for (const ws of view.subscribers) {
      if (!this.canViewChild(ws, rootId, id)) {
        view.subscribers.delete(ws);
        continue;
      }
      for (const patch of patches) this.sendWs(ws, { type: 'subagent_delta', rootId, sessionId: id, patch });
    }
  }

  async subscribe(
    ws: WebSocket,
    sessionId: string,
    skipSnapshot = false,
    preferredConfig?: PreferredSessionConfig,
    messageLimit: SessionMessageLimit = 'auto'
  ): Promise<void> {
    if (ws.readyState !== ws.OPEN) return;
    const seq = this.requestSubscription(ws, sessionId);
    const rootId = this.observer?.rootOf(sessionId);
    if (rootId) return this.subscribeChild(ws, rootId, sessionId, seq);
    const effectiveLimit: SessionMessageLimit = messageLimit === 0 ? undefined : messageLimit;
    this.subscriberLimits.set(ws, effectiveLimit);
    await this.subscribeMain(ws, sessionId, seq, skipSnapshot, preferredConfig, effectiveLimit);
  }

  private requestSubscription(ws: WebSocket, sessionId: string) {
    let desired = this.socketDesiredSubs.get(ws);
    if (!desired) {
      desired = new Set<string>();
      this.socketDesiredSubs.set(ws, desired);
    }
    desired.add(sessionId);
    return this.bumpSocketSubSeq(ws, sessionId);
  }

  private async subscribeMain(ws: WebSocket, sessionId: string, seq: number, skipSnapshot: boolean,
    preferredConfig: PreferredSessionConfig | undefined, limit: SessionMessageLimit) {
    const cached = this.sessions.get(sessionId);
    if (!cached || cached.isReplaying || this.loadingPromises.has(sessionId)) {
      await this.loadOrGetSession(sessionId, undefined, false, preferredConfig, limit);
    } else {
      await this.refreshBackgroundTasks(cached);
    }
    const state = this.sessions.get(sessionId);
    if (!state || !this.isSocketSubDesired(ws, sessionId, seq)) return;
    this.assertSessionTrusted(state);
    state.subscribers.add(ws);
    state.lastActiveAt = Date.now();
    if (!skipSnapshot) {
      this.sendWs(ws, { type: 'session_snapshot', snapshot: this.buildSnapshot(state, limit) });
    } else {
      this.sendWs(ws, { type: 'session_delta', sessionId, patch: this.backgroundPatch(state) });
      if (this.observer) this.sendWs(ws, { type: 'session_delta', sessionId, patch: { kind: 'subagents_update', subagents: this.observer.list(sessionId) } });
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
      if (this.sessionLabels.isSide(s.sessionId)) continue;
      this.clearChildPermissions(s);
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
    this.childViews.get(sessionId)?.subscribers.delete(ws);
    this.detachChildViews(ws, sessionId);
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
    clientMessageId?: string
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
      preferredConfig
    );
  }

  private async executeAcceptAndStartPrompt(
    ...args: Parameters<SessionManager['prepareAndStartPrompt']>
  ): ReturnType<SessionManager['prepareAndStartPrompt']> {
    if (this.deletingSession) throw new WorkspaceError('正在删除会话，请稍候再发送', 409);
    this.activePromptAdmissions += 1;
    try {
      return await this.prepareAndStartPrompt(...args);
    } finally {
      this.activePromptAdmissions -= 1;
    }
  }

  private async prepareAndStartPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    resumeAfterCompaction = false
  ): Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }> {
    const trimmed = text.trim();
    const loadedAttachments: LoadedPromptAttachment[] = [];
    const pinnedAttachmentIds: string[] = [];
    let unpinned = false;
    const unpinAttachments = () => {
      if (unpinned || pinnedAttachmentIds.length === 0 || !this.attachments) return;
      unpinned = true;
      for (const attId of pinnedAttachmentIds) {
        this.attachments.unpin(attId);
      }
    };

    const seen = new Set<string>();
    const missingItems: string[] = [];
    const startAttachmentRead = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      if (!this.attachments) throw new AttachmentError('附件存储不可用，无法发送包含附件的消息', 503);
      const meta = this.attachments.get(id);
      if (!meta) {
        missingItems.push(id);
        return;
      }
      const needsDiskPin = meta.kind !== 'image' && !(meta.isText && meta.size <= INLINE_TEXT_MAX_BYTES);
      if (needsDiskPin && this.attachments.pin(meta.attachmentId)) pinnedAttachmentIds.push(meta.attachmentId);
      return { meta, buffer: this.attachments.readBuffer(meta.attachmentId) };
    };

    try {
      for (const id of attachmentIds) {
        const read = startAttachmentRead(id);
        if (!read) continue;
        const { meta, buffer } = read;
        const buf = await buffer;
        if (buf) loadedAttachments.push({ meta, buf });
        else missingItems.push(`${meta.name} (${meta.attachmentId})`);
      }
      this.validatePromptContent(trimmed, images, loadedAttachments, missingItems);

      let reloaded = await this.waitForInFlightLoad(sessionId);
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

      await this.ensureSessionLoadedInAcp(state);
      this.rememberPromptConfig(sessionId, state.configOptions);
      const blocks = this.buildPromptBlocks(trimmed, images, loadedAttachments);
      await this.compactBeforePrompt(state, resumeAfterCompaction);
      const { message, stateVersion } = this.acceptPromptMessage(sessionId, state, blocks);
      const completion = this.runAcceptedPrompt(state, blocks.promptBlocks, unpinAttachments);
      return { message, reloaded, stateVersion, completion };
    } catch (err) {
      unpinAttachments();
      throw err;
    }
  }

  private validatePromptContent(
    text: string,
    images: ImageAttachment[],
    loaded: LoadedPromptAttachment[],
    missing: string[]
  ): void {
    if (missing.length > 0) {
      throw new AttachmentError(`以下附件已失效或无法读取，请重新上传后再发送：${missing.join('、')}`, 400);
    }
    if (!text && images.length === 0 && loaded.length === 0) throw new Error('Prompt cannot be empty');
  }

  private rememberPromptConfig(sessionId: string, options: AcpConfigOption[]): void {
    if (this.sessionPreferredConfig.has(sessionId) || options.length === 0) return;
    const model = options.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const thoughtLevel = options.find((o) => o.id === 'thought_level' || o.category === 'thought_level')?.currentValue;
    if (model || thoughtLevel) this.recordSessionPref(sessionId, { model, thoughtLevel });
  }

  private buildPromptBlocks(text: string, images: ImageAttachment[], loaded: LoadedPromptAttachment[]): PromptBlocks {
    const blocks: PromptBlocks = { promptBlocks: [], uiBlocks: [], localTextsToSuppress: [] };
    const { promptBlocks, uiBlocks, localTextsToSuppress } = blocks;
    if (text) {
      promptBlocks.push({ type: 'text', text });
      uiBlocks.push({ id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'text', text });
      localTextsToSuppress.push(text);
    }
    for (const img of images) {
      if (!img.data || !img.mimeType) continue;
      promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      const stored = this.attachments?.saveBase64Sync(img.data, img.name, img.mimeType);
      const id = `blk_${crypto.randomBytes(5).toString('hex')}`;
      if (stored) {
        uiBlocks.push({
          id, kind: 'image', mimeType: stored.mimeType,
          attachmentId: stored.attachmentId, name: stored.name, size: stored.size,
        });
      } else {
        uiBlocks.push({ id, kind: 'image', mimeType: img.mimeType, data: img.data, name: img.name });
      }
    }
    for (const attachment of loaded) this.appendPromptAttachment(blocks, attachment);
    if (promptBlocks.length === 0) throw new Error('Prompt cannot be empty');
    return blocks;
  }

  private appendPromptAttachment(blocks: PromptBlocks, { meta: att, buf }: LoadedPromptAttachment): void {
    const { promptBlocks, uiBlocks, localTextsToSuppress } = blocks;
    if (att.kind === 'image') {
      promptBlocks.push({ type: 'image', data: buf.toString('base64'), mimeType: att.mimeType });
      uiBlocks.push({
        id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'image', mimeType: att.mimeType,
        attachmentId: att.attachmentId, name: att.name, size: att.size,
      });
      return;
    }
    if (att.isText && att.size <= INLINE_TEXT_MAX_BYTES) {
      const text = buf.toString('utf8');
      const uri = `file:///${att.diskPath.replace(/\\/g, '/').replace(/^\/+/, '')}`;
      promptBlocks.push({ type: 'resource', resource: { uri, mimeType: att.mimeType, text } });
    } else {
      const refNote = `[用户上传了附件「${att.name}」（${att.mimeType}，${formatAttachmentBytes(att.size)}），已保存至临时路径：${att.diskPath}。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。]`;
      promptBlocks.push({ type: 'text', text: refNote });
      localTextsToSuppress.push(refNote);
    }
    uiBlocks.push({
      id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'file', attachmentId: att.attachmentId,
      name: att.name, mimeType: att.mimeType, size: att.size, isText: att.isText,
    });
  }

  private acceptPromptMessage(sessionId: string, state: ManagedSessionState, blocks: PromptBlocks) {
    const promptStartMs = Date.now();
    const promptStartIso = new Date(promptStartMs).toISOString();
    if (state.activeTurn) {
      this.clearTextIdleTimer(sessionId);
      state.activeTurn.generations?.abort();
      const preSteerPatches: SessionDeltaPatch[] = [];
      finalizeOpenTextBlock(state, preSteerPatches);
      finalizeOpenThoughtBlock(state, preSteerPatches, promptStartMs);
      for (const patch of preSteerPatches) {
        this.broadcastSession(state, { type: 'session_delta', sessionId, patch });
      }
    }
    const userMsg = this.appendPromptToTurn(state, blocks.uiBlocks, promptStartMs, promptStartIso);
    for (const text of blocks.localTextsToSuppress) state.pendingLocalPromptTexts.push(text);
    state.lastActiveAt = promptStartMs;
    state.lastError = null;
    state.activePromptCount += 1;
    state.isRunning = true;
    state.stateVersion += 1;
    this.recordSessionStateVersion(sessionId, state.stateVersion);
    const stateVersion = state.stateVersion;
    const message = cloneMessage(userMsg);
    this.broadcastSession(state, {
      type: 'session_delta', sessionId, patch: { kind: 'message_append', message },
    });
    this.broadcastSession(state, {
      type: 'session_delta', sessionId,
      patch: {
        kind: 'running_state', isRunning: true, lastError: null, stateVersion,
        turnStartedAt: state.turnStartedAt ?? promptStartIso,
        serverNow: promptStartIso,
      },
    });
    return { message, stateVersion };
  }

  private appendPromptToTurn(
    state: ManagedSessionState,
    uiBlocks: ChatBlock[],
    promptStartMs: number,
    promptStartIso: string
  ): ChatMessage {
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
        requestMetrics: [],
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
    return userMsg;
  }

  private async runAcceptedPrompt(
    state: ManagedSessionState,
    prompt: Array<Record<string, unknown>>,
    releaseAttachments: () => void
  ): Promise<void> {
    const { sessionId, activeTurn } = state;
    const metrics = startPromptMetrics(activeTurn);
    try {
      const ready = this.prepareObservedPrompt(state, activeTurn);
      if (ready && !(await ready)) return;
      if (activeTurn) activeTurn.hasDispatchedPrompt = true;
      const request = this.acp.request<{ stopReason?: string; usage?: unknown }>(
        'session/prompt', { sessionId, prompt }, 0
      );
      this.trackSubagentOwner(state, request);
      const result = await request;
      if (!activeTurn || state.activeTurn !== activeTurn) return;
      activeTurn.lastStopReason = result?.stopReason?.trim().toLowerCase() || null;
      Object.assign(metrics, readAcpUsageCounts(result?.usage));
      if (activeTurn.lastStopReason !== 'end_turn') activeTurn.generations?.abort();
    } catch (err) {
      this.failAcceptedPrompt(state, activeTurn, err);
    } finally {
      releaseAttachments();
      await this.completeObservedPrompt(state, activeTurn);
    }
  }

  private failAcceptedPrompt(state: ManagedSessionState, turn: ManagedSessionState['activeTurn'], error: unknown): void {
    if (state.activeTurn !== turn) return;
    turn?.generations?.abort();
    const message = error instanceof Error ? error.message : String(error);
    if (this.isCompactionCancellation(state, message)) return;
    state.lastError = message;
    if (turn) turn.hadError = true;
    this.broadcastSession(state, { type: 'error', sessionId: state.sessionId, message });
  }

  private async completeObservedPrompt(state: ManagedSessionState, turn: ManagedSessionState['activeTurn']): Promise<void> {
    if (state.activeTurn !== turn) return;
    if (turn) turn.firstPromptDispatchedAt = undefined;
    await this.refreshCompactionUsage(state);
    if (turn?.lastStopReason === 'end_turn') await turn.generations?.finish();
    if (state.activeTurn === turn) this.finishAcceptedPrompt(state);
  }

  private prepareObservedPrompt(state: ManagedSessionState, turn: ManagedSessionState['activeTurn']): Promise<boolean> | undefined {
    if (!turn) return undefined;
    if (turn.generations) return this.waitForObservedPrompt(state, turn, turn.generations);
    const root = this.brainRoots[0];
    const source = this.acp.getConnectionIdentity?.();
    if (!root || !usesVerifiedStepIds(source) || source.processPerSession !== false || turn.requestMetrics.length !== 1) return undefined;
    const { sessionId, cwd } = state;
    if (!SESSION_UUID_RE.test(sessionId) || !this.isCwdCurrentlyTrusted(cwd)) return undefined;
    turn.generations = new TurnGenerationMetrics({
      root, source, sessionId, read: this.readGeneratorMetrics,
      isCurrent: () => state.sessionId === sessionId && state.cwd === cwd && this.canObserveGeneration(state, turn, source),
      emit: patch => this.broadcastSession(state, { type: 'session_delta', sessionId, patch }),
    });
    return this.waitForObservedPrompt(state, turn, turn.generations);
  }

  private async waitForObservedPrompt(state: ManagedSessionState, turn: ActiveTurnTiming, observation: TurnGenerationMetrics): Promise<boolean> {
    const highWater = await observation.ready;
    if (state.activeTurn !== turn || turn.wasCancelled || this.acp.getConnectionIdentity() !== observation.source) return false;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return false;
    }
    if (turn.requestMetrics.length === 1) {
      turn.firstPromptDispatchedAt = performance.now();
      if (highWater !== undefined) observation.start(highWater);
    }
    return true;
  }

  private canObserveGeneration(state: ManagedSessionState, turn: ActiveTurnTiming, source: AcpConnectionIdentity): boolean {
    return this.sessions.get(state.sessionId) === state && state.activeTurn === turn &&
      state.activePromptCount === 1 && turn.requestMetrics.length === 1 && !turn.wasCancelled && !turn.hadError &&
      this.acp.getConnectionIdentity() === source && usesVerifiedStepIds(source) && source.processPerSession === false &&
      this.isCwdCurrentlyTrusted(state.cwd);
  }

  private isCompactionCancellation(state: ManagedSessionState, message: string): boolean {
    const turn = state.activeTurn;
    return Boolean(turn?.wasCancelled && (turn.autoCompactTriggered || this.compactPromises.has(state.sessionId))) && /cancel|abort/i.test(message);
  }

  private finishAcceptedPrompt(state: ManagedSessionState): void {
    const { sessionId, activeTurn } = state;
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
    if (state.isRunning || state.lastError) return;
    this.onTurnFinished?.(sessionId);
    if (activeTurn) this.maybeCompactAfterTurn(state, activeTurn);
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.stopCommandWatch(state, false);
      this.detachRevokedSessionSubscribers(state);
    }
    const turn = state.activeTurn;
    const prevCancelled = turn?.wasCancelled ?? false;
    if (turn) {
      turn.wasCancelled = true;
      turn.generations?.abort();
    }
    this.cancelChildWrites(state);
    this.cancelSessionPendingInteractions(state);
    try {
      await this.acp.notify('session/cancel', { sessionId });
      if (!turn) this.interruptDaemons(state, 'unknown');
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
    const state = this.sessions.get(this.observer?.rootOf(sessionId) ?? sessionId);
    const entry = state?.pendingPermissions.get(requestId);
    if (!state || !entry || entry.permission.sessionId !== sessionId) return false;
    if (outcome === 'selected') {
      if (!this.canResolvePermission(state, entry, optionId)) return false;
    }
    this.completePermission(state, entry, outcome === 'selected' ? optionId : undefined);
    return true;
  }

  private canResolvePermission(state: ManagedSessionState, entry: PendingPermissionEntry, optionId?: string) {
    const { permission } = entry;
    this.assertSessionTrusted(state);
    if (!permission.rootSessionId) return true;
    if (!optionId || !permission.options.some(option => option.optionId === optionId)) return false;
    try {
      if (this.permissionOwner(permission.sessionId) === state) return true;
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
    }
    this.completePermission(state, entry);
    return false;
  }

  private completePermission(state: ManagedSessionState, entry: PendingPermissionEntry, optionId?: string, disconnected = false) {
    const { sessionId, requestId } = entry.permission;
    if (!state.pendingPermissions.delete(requestId)) return;
    syncWaitTimer(state);
    try {
      if (!disconnected) entry.respond({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
    } finally {
      this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId });
      if (!disconnected) this.publishChildControls(state);
    }
  }

  private clearChildPermissions(state: ManagedSessionState, disconnected = false) {
    for (const entry of state.pendingPermissions.values()) {
      const { sessionId, rootSessionId } = entry.permission;
      if (!rootSessionId) continue;
      if (disconnected) {
        this.completePermission(state, entry, undefined, true);
        continue;
      }
      try {
        if (this.permissionOwner(sessionId) === state) continue;
      } catch (err) {
        if (!(err instanceof WorkspaceError)) throw err;
      }
      this.completePermission(state, entry);
    }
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
      this.publishChildControls(state);
    }
    return true;
  }

  private ignoreSessionUpdate(state: ManagedSessionState, update: Record<string, unknown>): boolean {
    const updateType = String(update.sessionUpdate || '');
    if (updateType === 'session_info_update' && this.sessionLabels.title(state.sessionId)) return true;
    if (updateType === 'usage_update' && this.ignoreCompactionUsage(state, update.used)) return true;
    return Boolean(state.silentRehydrate || (state.isCompacting && !state.isRunning)) && CHAT_UPDATES.has(updateType);
  }

  private ignoreCompactionUsage(state: ManagedSessionState, used: unknown): boolean {
    if (state.isCompacting) return true;
    if (!state.awaitingPostCompactionUsage) return false;
    const tokens = Number(used);
    return state.isReplaying || state.silentRehydrate || !state.activeTurn?.hasDispatchedPrompt ||
      state.activeTurn.wasCancelled || !Number.isSafeInteger(tokens) || tokens <= 0;
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = String(params.sessionId || '');
    const update = params.update;
    if (!sessionId || !update || typeof update !== 'object') return;

    if (this.applySubagentUpdate(sessionId, update as Record<string, unknown>)) return;
    const state = this.sessions.get(sessionId);
    if (!state) return;

    const updateObj = update as Record<string, unknown>;
    if (this.ignoreSessionUpdate(state, updateObj)) return;

    const patches = applyAcpSessionUpdate(state, updateObj, this.attachments, this.acp.getConnectionIdentity?.());
    this.applySessionUsageOverride(state, patches);
    this.publishSessionUpdate(state, updateObj, patches);
  }

  private applySessionUsageOverride(state: ManagedSessionState, patches: SessionDeltaPatch[]): void {
    for (const patch of patches) {
      if (patch.kind !== 'usage_update') continue;
      state.awaitingPostCompactionUsage = false;
      this.rawUsageMap.set(state.sessionId, { ...patch.usage });
      this.applyContextLimitOverride(state);
      if (state.usage) patch.usage = state.usage;
    }
  }

  private publishSessionUpdate(state: ManagedSessionState, update: Record<string, unknown>, patches: SessionDeltaPatch[]): void {
    if (state.silentRehydrate) return;
    if (state.isReplaying) {
      this.trackReplayedPlannerSteps(state, update, patches);
      return;
    }
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }

    for (const patch of patches) {
      this.broadcastSession(state, { type: 'session_delta', sessionId: state.sessionId, patch });
      this.observeTurnPatch(state, update, patch);
      if (patch.kind === 'tool_upsert') {
        this.observeCommand(state, update, patch.tool);
        this.persistDaemonTiming(state.sessionId, patch.tool);
      }
    }
    this.maybeInitiateMidTurnAutoCompact(state, update.sessionUpdate);
    if (state.activeTurn?.lastOpenTextBlock && !state.activeTurn.lastOpenTextBlock.provisionalFinalized) {
      this.scheduleTextIdleFinalize(state);
    } else {
      this.clearTextIdleTimer(state.sessionId);
    }
  }

  private readAssistantTextChunk(state: ManagedSessionState, update: Record<string, unknown>, patch: SessionDeltaPatch) {
    if (update.sessionUpdate !== 'agent_message_chunk' || patch.kind !== 'block_text_delta') return undefined;
    const message = state.messages.at(-1);
    if (message?.role !== 'assistant' || message.id !== patch.messageId) return undefined;
    const block = message.blocks.at(-1);
    if (block?.kind !== 'text' || block.id !== patch.blockId) return undefined;
    const content = update.content as { type?: string } | undefined;
    return { messageId: message.id, block, stepId: content?.type === 'text' ? update.messageId : undefined };
  }

  private observeTurnPatch(state: ManagedSessionState, update: Record<string, unknown>, patch: SessionDeltaPatch): void {
    const turn = state.activeTurn;
    if (!turn?.generations) return;
    const message = state.messages.at(-1);
    if (message?.role === 'user' && message.id !== turn.userMessageIds[0]) turn.generations.abort();
    else turn.generations.observe(message, update, patch);
  }

  private trackReplayedPlannerSteps(state: ManagedSessionState, update: Record<string, unknown>, patches: SessionDeltaPatch[]): void {
    const source = this.acp.getConnectionIdentity?.();
    if (!usesVerifiedStepIds(source)) return;
    const replay = state.replayedPlannerSteps ??= new SessionGenerationReplay(source, this.turnMetrics && {
      sessionId: state.sessionId, turns: this.turnMetrics.getSessionMetrics(state.sessionId),
    });
    replay.observe(source, update, patches);
    if (!replay.accepts(source)) return;
    for (const patch of patches) {
      const chunk = this.readAssistantTextChunk(state, update, patch);
      if (chunk) replay.targets.record(chunk.messageId, chunk.block, chunk.stepId);
    }
  }

  private handleServerRequest(evt: AcpServerRequestEvent): void {
    const sessionId = typeof evt.params.sessionId === 'string' ? evt.params.sessionId : '';
    if (evt.method === 'elicitation/create') {
      const state = this.sessions.get(sessionId);
      if (!state || !this.isCwdCurrentlyTrusted(state.cwd)) {
        if (state) this.revokeUntrustedSession(state);
        evt.respond({ action: 'cancel' });
        return;
      }
      this.requestElicitation(evt, state);
    } else if (evt.method === 'session/request_permission') {
      this.requestPermission(evt, sessionId);
    } else {
      evt.reject(-32601, `Unsupported client method: ${evt.method}`);
    }
  }

  private requestElicitation(evt: AcpServerRequestEvent, state: ManagedSessionState) {
    const { sessionId } = state;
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
    this.broadcastInteraction(state, { type: 'elicitation_requested', elicitation });
  }

  private permissionOwner(sessionId: string) {
    const rootId = this.observer?.rootOf(sessionId);
    if (!rootId) {
      const state = this.sessions.get(sessionId);
      if (state) this.assertSessionTrusted(state);
      return state;
    }
    const root = this.verifyChild(rootId, sessionId);
    const row = this.observer?.list(rootId).find(item => item.conversationId === sessionId);
    if (row?.status !== 'started' && row?.status !== 'active') return undefined;
    if (this.childWrites.get(sessionId)?.pending?.cancelling || root.activeTurn?.wasCancelled) return undefined;
    return root;
  }

  private permissionOptions(evt: AcpServerRequestEvent) {
    const rawOptions = Array.isArray(evt.params.options) ? evt.params.options : [];
    const options: PermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        optionId: String(o.optionId || ''),
        name: String(o.name || o.optionId || 'Option'),
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }));

    return options;
  }

  private permissionTool(sessionId: string, value: unknown) {
    const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined;
    const source = this.childViews.get(sessionId) ?? this.sessions.get(sessionId);
    const known = source && toolCallId ? this.findToolCallInState(source, toolCallId) : undefined;
    const name = typeof raw.name === 'string' ? raw.name : known?.name;
    return { name, toolCall: this.permissionToolDetails(raw, toolCallId, known) };
  }

  private permissionToolDetails(raw: Record<string, unknown>, toolCallId?: string, known?: ToolCallItem): PendingPermission['toolCall'] {
    return {
      toolCallId,
      title: typeof raw.title === 'string' ? raw.title : known?.title,
      kind: typeof raw.kind === 'string' ? raw.kind : known?.kind,
      rawInput: raw.rawInput !== undefined ? raw.rawInput : known?.rawInput,
      locations: Array.isArray(raw.locations) ? raw.locations as PendingPermission['toolCall']['locations'] : known?.locations,
    };
  }

  private applyPermissionPolicy(evt: AcpServerRequestEvent, permission: PendingPermission, sessionCwd: string, toolName?: string) {
    if (!this.applyCliPermissions || !this.agySettingsPath) return false;
    const settings = readAgySettingsFile(this.agySettingsPath);
    const decision = evaluateCliPermission({ sessionCwd, toolName, ...permission.toolCall }, extractCliPermissionRules(settings));
    if (decision.action === 'deny') {
      const reject = permission.options.find(o => o.kind === 'reject_once' || o.optionId === 'reject_once')
        ?? permission.options.find(o => o.kind?.includes('reject'));
      evt.respond({ outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } });
      return true;
    }
    if (permission.rootSessionId) return false;
    return this.allowMainPermission(evt, permission, decision, settings.toolPermission);
  }

  private allowMainPermission(evt: AcpServerRequestEvent, permission: PendingPermission,
    decision: ReturnType<typeof evaluateCliPermission>, mode: unknown) {
    const turbo = mode === 'always-proceed' && !decision.matchedRule && !/unresolvable symlink/i.test(decision.reason);
    if (decision.action !== 'allow' && !turbo) return false;
    const allow = permission.options.find(o => o.kind === 'allow_once' || o.optionId === 'allow_once');
    if (!allow) return false;
    evt.respond({ outcome: { outcome: 'selected', optionId: allow.optionId } });
    return true;
  }

  private requestPermission(evt: AcpServerRequestEvent, sessionId: string) {
    let state: ManagedSessionState | undefined;
    try {
      state = this.permissionOwner(sessionId);
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
    }
    const options = this.permissionOptions(evt);
    if (!state || (sessionId !== state.sessionId && !options.length)) {
      evt.respond({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const { name, toolCall } = this.permissionTool(sessionId, evt.params.toolCall);
    const requestId = `perm_${String(evt.id)}_${crypto.randomBytes(3).toString('hex')}`;
    const permission: PendingPermission = {
      requestId, sessionId, createdAt: new Date().toISOString(), toolCall, options,
      ...(state.sessionId !== sessionId ? { rootSessionId: state.sessionId } : {}),
    };
    if (this.applyPermissionPolicy(evt, permission, state.cwd, name)) return;
    state.pendingPermissions.set(requestId, { permission, respond: evt.respond });
    syncWaitTimer(state);
    this.broadcastInteraction(state, { type: 'permission_requested', permission });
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
    if (forcedStatus) turn.generations?.abort();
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
    const metrics: FinalizedTurnMetrics = {
      completedAt: endIso,
      durationMs: Math.max(0, endMs - turn.startedAtMs),
      waitMs: getCurrentWaitMs(turn, endMs),
      status: this.resolveFinishedTurnStatus(state, turn, forcedStatus),
      requestMetrics: turn.requestMetrics.map((request) => ({ ...request })),
    };
    const assistantMessages: ChatMessage[] = [];
    for (const messageId of turn.assistantMessageIds) {
      const message = state.messages.find((item) => item.id === messageId);
      if (message) assistantMessages.push(message);
    }
    if (metrics.status !== 'completed') this.interruptDaemons(state, metrics.status === 'cancelled' ? 'cancelled' : 'unknown', assistantMessages);
    this.finalizeOpenToolTimers(state, assistantMessages, endMs, metrics);
    this.finalizeLastAssistantMessage(state, assistantMessages.at(-1), metrics);
    this.persistFinishedTurn(state.sessionId, turn, assistantMessages, metrics);
    state.activeTurn = null;
    state.turnStartedAt = null;
  }

  private resolveFinishedTurnStatus(state: ManagedSessionState, turn: ActiveTurnTiming, forcedStatus?: TurnFinishStatus): TurnFinishStatus {
    if (forcedStatus) return forcedStatus;
    if (turn.lastStopReason === 'cancelled' || turn.lastStopReason === 'canceled') return 'cancelled';
    if (turn.hadError || state.lastError) return 'failed';
    return !turn.lastStopReason && turn.wasCancelled ? 'cancelled' : 'completed';
  }

  private persistDaemonTiming(sessionId: string, tool: ToolCallItem): void {
    if (!this.turnMetrics || !tool.completedAt || !isDaemonCommand(tool)) return;
    for (const turn of this.turnMetrics.getSessionMetrics(sessionId)) {
      const target = turn.tools?.find(item => item.toolCallId === tool.toolCallId && item.startedAt === tool.startedAt);
      if (!target || target.completedAt) continue;
      const tools = turn.tools?.map(item => item === target
        ? { ...item, completedAt: tool.completedAt, durationMs: tool.durationMs } : item);
      this.turnMetrics.recordTurn({ ...turn, tools });
      return;
    }
  }

  private interruptDaemons(state: ManagedSessionState, status: 'unknown' | 'cancelled', messages = state.messages) {
    this.interruptCommands(state, messages);
    for (const message of messages) {
      for (const block of message.blocks) {
        if (block.kind !== 'tool' || !isDaemonCommand(block.tool)) continue;
        if (block.tool.completedAt || isTerminalToolStatus(block.tool.status) || block.tool.status === 'unknown') continue;
        block.tool = { ...block.tool, status };
        this.broadcastSession(state, {
          type: 'session_delta', sessionId: state.sessionId,
          patch: { kind: 'tool_upsert', messageId: message.id, tool: block.tool },
        });
      }
    }
  }

  private finalizeOpenToolTimers(state: ManagedSessionState, messages: ChatMessage[], endMs: number, metrics: FinalizedTurnMetrics): void {
    for (const message of messages) {
      for (const block of message.blocks) {
        if (block.kind !== 'tool' || block.tool.completedAt || !block.tool.startedAt) continue;
        if (isDaemonCommand(block.tool)) continue;
        const startMs = Date.parse(block.tool.startedAt);
        block.tool = {
          ...block.tool,
          status: isTerminalToolStatus(block.tool.status) ? block.tool.status : metrics.status,
          completedAt: metrics.completedAt,
          durationMs: Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0,
        };
        this.broadcastSession(state, {
          type: 'session_delta', sessionId: state.sessionId,
          patch: { kind: 'tool_upsert', messageId: message.id, tool: block.tool },
        });
      }
    }
  }

  private finalizeLastAssistantMessage(state: ManagedSessionState, message: ChatMessage | undefined, metrics: FinalizedTurnMetrics): void {
    if (!message) return;
    const { status: turnStatus, completedAt, durationMs, waitMs, requestMetrics } = metrics;
    const messageMeta = { completedAt, durationMs, waitMs, timingSource: 'live' as const, turnStatus, requestMetrics };
    Object.assign(message, messageMeta);
    const blockMeta = this.finalizeLastTextBlock(message, metrics);
    this.broadcastSession(state, {
      type: 'session_delta', sessionId: state.sessionId,
      patch: { kind: 'message_meta_update', messageId: message.id, messageMeta, ...(blockMeta ? { blockMeta } : {}) },
    });
  }

  private finalizeLastTextBlock(message: ChatMessage, metrics: FinalizedTurnMetrics) {
    let lastTextIndex = -1;
    let lastToolIndex = -1;
    for (const [index, block] of message.blocks.entries()) {
      if (block.kind === 'text') lastTextIndex = index;
      else if (block.kind === 'tool') lastToolIndex = index;
    }
    if (lastTextIndex <= lastToolIndex) return undefined;
    const lastText = message.blocks[lastTextIndex];
    const timing = {
      timestamp: metrics.completedAt, elapsedMs: metrics.durationMs, waitMs: metrics.waitMs,
      isTurnFinal: true, timingSource: 'live' as const,
    };
    Object.assign(lastText, timing);
    return { blockId: lastText.id, ...timing };
  }

  private collectStoredBlockTiming(sessionId: string, messages: ChatMessage[]): TurnBlockTiming {
    const timing: TurnBlockTiming = { textBlocks: [], thoughtBlocks: [], tools: [] };
    for (const message of messages) {
      for (const block of message.blocks) this.recordStoredBlockTiming(sessionId, timing, block);
    }
    return timing;
  }

  private recordStoredBlockTiming(sessionId: string, timing: TurnBlockTiming, block: ChatBlock): void {
    if (block.kind === 'text' && block.timestamp && block.elapsedMs !== undefined) {
      timing.textBlocks.push({ timestamp: block.timestamp, elapsedMs: block.elapsedMs, waitMs: block.waitMs ?? 0, isTurnFinal: block.isTurnFinal });
    } else if (block.kind === 'thought' && block.startedAt) {
      const { startedAt, completedAt, durationMs, modelCall } = block;
      const blockHash = modelCall ? hashPlannerBlockText(sessionId, block.text) : undefined;
      timing.thoughtBlocks.push({ startedAt, completedAt, durationMs, blockHash, modelCall });
    } else if (block.kind === 'tool' && block.tool.startedAt) {
      const { toolCallId, startedAt, completedAt, durationMs, modelCall } = block.tool;
      timing.tools.push({ toolCallId, startedAt, completedAt, durationMs, modelCall });
    }
  }

  private persistFinishedTurn(sessionId: string, turn: ActiveTurnTiming, messages: ChatMessage[], metrics: FinalizedTurnMetrics): void {
    if (!this.turnMetrics || !turn.userTurnIndices.length) return;
    const steeringPrompts: StoredSteeringPromptMetric[] = [];
    for (let i = 1; i < turn.userTurnIndices.length; i++) {
      steeringPrompts.push({ userTurnIndex: turn.userTurnIndices[i], textHash: turn.userTextHashes[i], sentAt: turn.userSentAts[i] });
    }
    this.turnMetrics.recordTurn({
      ...metrics,
      ...this.collectStoredBlockTiming(sessionId, messages),
      sessionId,
      userTurnIndex: turn.userTurnIndices[0],
      textHash: turn.userTextHashes[0],
      sentAt: turn.userSentAts[0],
      steeringPrompts,
      plannerSteps: metrics.status === 'completed' ? this.collectStoredPlannerSteps(sessionId, turn) : undefined,
    });
  }

  private collectStoredPlannerSteps(sessionId: string, turn: ActiveTurnTiming): StoredPlannerStepMetric[] {
    const steps: StoredPlannerStepMetric[] = [];
    for (const { block, stepIndex } of turn.generations?.verifiedSteps ?? []) {
      const usage = block.stepUsage;
      if (!usage) continue;
      steps.push({ stepIndex, blockHash: hashPlannerBlockText(sessionId, block.text), usage });
    }
    return steps;
  }

  private async hydrateSessionTiming(state: ManagedSessionState): Promise<void> {
    try {
      const cachedTurns = this.turnMetrics?.getSessionMetrics(state.sessionId) ?? [];
      const userPositions: number[] = [];
      for (let i = 0; i < state.messages.length; i++) {
        if (state.messages[i].role === 'user') userPositions.push(i);
      }
      if (userPositions.length === 0) return;

      const userHashes = userPositions.map((pos) => hashPromptText(getUserMessageText(state.messages[pos])));
      this.restoreCachedGenerations(state, cachedTurns, userPositions, userHashes);

      // Layer 1: WebUI local exact cache (.agy-webui.turn-metrics.json)
      const claimedUserTurns = new Set<number>();
      if (cachedTurns.length > 0) {
        this.applyCachedMetricsToState(state, userPositions, userHashes, cachedTurns, claimedUserTurns);
      }

      // Layer 2: CLI transcript.jsonl streaming backfill for any remaining un-hydrated turns
      const hasUnmatchedUsers = userPositions.some((_, idx) => !claimedUserTurns.has(idx));
      if (hasUnmatchedUsers && SESSION_UUID_RE.test(state.sessionId)) {
        await this.hydrateTranscriptTiming(state, userPositions, claimedUserTurns);
      }
    } catch {
      // Never fail session load due to optional timing hydration
    }
  }

  private async hydrateTranscriptTiming(state: ManagedSessionState, userPositions: number[], claimedUserTurns: Set<number>): Promise<void> {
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
  }

  private restoreCachedGenerations(state: ManagedSessionState, turns: StoredTurnMetric[], positions: number[], hashes: string[]): void {
    const replay = state.replayedPlannerSteps;
    if (!replay?.accepts(this.acp.getConnectionIdentity?.()) || !this.isCwdCurrentlyTrusted(state.cwd)) return;
    replay.restore(state.sessionId, turns, ({ userTurnIndex, textHash }) => {
      if (hashes[userTurnIndex] !== textHash) return [];
      return this.turnAssistantMessages(state.messages, positions, userTurnIndex, userTurnIndex);
    });
  }

  private applyCachedMetricsToState(
    state: ManagedSessionState,
    userPositions: number[],
    userHashes: string[],
    cachedTurns: StoredTurnMetric[],
    claimedUserTurns: Set<number>
  ): void {
    const claimPrompt = (index: number, sentAt: string) => {
      claimedUserTurns.add(index);
      const message = state.messages[userPositions[index]];
      if (!message.timestamp) {
        message.timestamp = sentAt;
        message.timingSource = 'cache';
      }
    };
    for (const entry of cachedTurns) {
      const opener = this.findCachedOpener(entry, userPositions.length, userHashes, claimedUserTurns);
      if (opener === -1) continue;
      claimPrompt(opener, entry.sentAt);
      let lastUser = opener;
      for (const prompt of entry.steeringPrompts ?? []) {
        const index = opener + (prompt.userTurnIndex - entry.userTurnIndex);
        if (index > lastUser && index < userPositions.length && !claimedUserTurns.has(index) && userHashes[index] === prompt.textHash) {
          claimPrompt(index, prompt.sentAt);
          lastUser = index;
        }
      }
      const replies = this.turnAssistantMessages(state.messages, userPositions, opener, lastUser);
      this.restoreCachedReplyTiming(replies, entry);
    }
  }

  private findCachedOpener(entry: StoredTurnMetric, userCount: number, hashes: string[], claimed: Set<number>): number {
    const { userTurnIndex, textHash } = entry;
    if (userTurnIndex < userCount && !claimed.has(userTurnIndex) && hashes[userTurnIndex] === textHash) return userTurnIndex;
    let match = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userCount; i++) {
      if (claimed.has(i) || hashes[i] !== textHash) continue;
      const distance = Math.abs(i - userTurnIndex);
      if (distance < bestDistance) {
        bestDistance = distance;
        match = i;
      }
    }
    return match;
  }

  private turnAssistantMessages(messages: ChatMessage[], userPositions: number[], opener: number, lastUser: number): ChatMessage[] {
    const end = lastUser + 1 < userPositions.length ? userPositions[lastUser + 1] : messages.length;
    const replies: ChatMessage[] = [];
    for (let i = userPositions[opener] + 1; i < end; i++) {
      if (messages[i].role === 'assistant') replies.push(messages[i]);
    }
    return replies;
  }

  private restoreCachedReplyTiming(replies: ChatMessage[], entry: StoredTurnMetric): void {
    const last = replies.at(-1);
    if (!last) return;
    this.restoreCachedBlockTiming(replies, entry);
    if (!last.timingSource) {
      last.completedAt = entry.completedAt;
      last.durationMs = entry.durationMs;
      last.waitMs = entry.waitMs;
      last.timingSource = 'cache';
      last.turnStatus = entry.status;
    }
    if (!last.requestMetrics && entry.requestMetrics) {
      last.requestMetrics = entry.requestMetrics.map((metrics) => ({ ...metrics }));
    }
  }

  private restoreCachedBlockTiming(replies: ChatMessage[], entry: StoredTurnMetric): void {
    const texts: Array<Extract<ChatBlock, { kind: 'text' }>> = [];
    const thoughts: Array<Extract<ChatBlock, { kind: 'thought' }>> = [];
    const tools = new Map<string, StoredToolMetric>();
    for (const tool of entry.tools ?? []) tools.set(tool.toolCallId, tool);
    for (const reply of replies) {
      for (const block of reply.blocks) {
        if (block.kind === 'text') texts.push(block);
        else if (block.kind === 'thought') thoughts.push(block);
        else if (block.kind === 'tool' && tools.size > 0) {
          this.restoreCachedDuration(block.tool, tools.get(block.tool.toolCallId));
        }
      }
    }
    this.applyTrailingTimings(thoughts, entry.thoughtBlocks ?? [], (block, metric) => this.restoreCachedDuration(block, metric));
    this.applyTrailingTimings(texts, entry.textBlocks, (block, metric) => {
      if (block.timingSource) return;
      block.timestamp = metric.timestamp;
      block.elapsedMs = metric.elapsedMs;
      block.waitMs = metric.waitMs;
      block.isTurnFinal = Boolean(metric.isTurnFinal);
      block.timingSource = 'cache';
    });
  }

  private restoreCachedDuration(
    target: ToolCallItem | Extract<ChatBlock, { kind: 'thought' }>,
    metric: StoredToolMetric | StoredThoughtBlockMetric | undefined
  ): void {
    if (!metric || target.startedAt) return;
    target.startedAt = metric.startedAt;
    if (metric.completedAt) target.completedAt = metric.completedAt;
    if (metric.durationMs !== undefined) target.durationMs = metric.durationMs;
  }

  private applyTrailingTimings<Block, Timing>(
    blocks: Block[],
    timings: Timing[],
    apply: (block: Block, timing: Timing, isLast: boolean) => void
  ): void {
    const count = Math.min(blocks.length, timings.length);
    const blockOffset = blocks.length - count;
    const timingOffset = timings.length - count;
    for (let i = 0; i < count; i++) {
      apply(blocks[blockOffset + i], timings[timingOffset + i], i === count - 1);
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
      const matchIdx = this.findTranscriptTurn(userTexts, cursor, rec);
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
      const replies = this.turnAssistantMessages(state.messages, userPositions, matchIdx, matchIdx);
      const last = replies.at(-1);
      if (!last || last.timingSource) continue;
      this.restoreTranscriptReplyTiming(replies, last, rec, sentMs);
    }
  }

  private findTranscriptTurn(userTexts: string[], cursor: number, rec: TranscriptTimingRecord): number {
    const request = normalizePromptText(rec.requestText);
    let match = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = cursor; i < userTexts.length; i++) {
      if (userTexts[i] !== request) continue;
      const distance = Math.abs(i - rec.userTurnIndex);
      if (distance < bestDistance) {
        bestDistance = distance;
        match = i;
      }
    }
    if (match !== -1 || request.length < 24) return match;
    const prefix = request.slice(0, 80);
    for (let i = cursor; i < userTexts.length; i++) {
      const text = userTexts[i];
      if (text.length >= 24 && (text.startsWith(prefix) || request.startsWith(text.slice(0, 80)))) return i;
    }
    return -1;
  }

  private restoreTranscriptReplyTiming(
    replies: ChatMessage[],
    last: ChatMessage,
    rec: TranscriptTimingRecord,
    sentMs: number
  ): void {
    const texts = replies.flatMap((reply) => reply.blocks.filter((block) => block.kind === 'text'));
    const hasTextTiming = texts.length > 0 && rec.plannerTextTimes.length > 0;
    let endIso = rec.lastPlannerAt;
    if (hasTextTiming) {
      const closesWithText = this.replyEndsWithText(last);
      this.applyTrailingTimings(texts, rec.plannerTextTimes, (block, timestamp, isLast) => {
        const tsMs = Date.parse(timestamp);
        if (!Number.isFinite(tsMs)) return;
        block.timestamp = timestamp;
        block.elapsedMs = Math.max(0, tsMs - sentMs);
        block.isTurnFinal = closesWithText && isLast;
        block.timingSource = 'transcript';
      });
      endIso = endIso || rec.plannerTextTimes.at(-1);
    }
    if (!endIso) return;
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(endMs)) return;
    last.completedAt = endIso;
    last.durationMs = Math.max(0, endMs - sentMs);
    last.timingSource = 'transcript';
    if (hasTextTiming) last.turnStatus = 'completed';
  }

  private replyEndsWithText(reply: ChatMessage): boolean {
    for (let i = reply.blocks.length - 1; i >= 0; i--) {
      const kind = reply.blocks[i].kind;
      if (kind === 'text' || kind === 'tool') return kind === 'text';
    }
    return false;
  }

  private async waitForInitialMeta(state: ManagedSessionState, maxWaitMs: number): Promise<void> {
    await this.refreshBackgroundTasks(state);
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
      title: this.sessionLabels.title(sessionId) || '',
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

  private autoCompactLimit(state: ManagedSessionState): number | null {
    if (state.awaitingPostCompactionUsage || this.sessionLabels.isSide(state.sessionId)) return null;
    const settings = readWebuiSettingsFile(this.webuiSettingsPath);
    if (settings.autoCompact === false || !state.usage || state.usage.estimated) return null;
    const model = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const limit = resolveEffectiveContextLimit(settings, model);
    return limit && state.usage.used >= limit ? limit : null;
  }

  private async compactBeforePrompt(state: ManagedSessionState, resuming: boolean): Promise<void> {
    const pending = this.compactPromises.get(state.sessionId);
    if (pending) return pending;
    if (resuming || state.isRunning) return;
    const limit = this.autoCompactLimit(state);
    if (!limit) return;
    console.log(`[compact] Before prompt session=${state.sessionId} (used=${state.usage?.used} >= limit=${limit})`);
    await this.startCompaction(state, 'auto');
  }

  private maybeInitiateMidTurnAutoCompact(state: ManagedSessionState, updateType: unknown): void {
    if (updateType !== 'usage_update' && updateType !== 'tool_call_update') return;
    const turn = state.activeTurn;
    if (!turn || turn.autoCompactTriggered || turn.wasCancelled) return;
    if (turn.runningToolIds.size > 0 || this.compactPromises.has(state.sessionId) || !this.autoCompactLimit(state)) return;
    turn.autoCompactTriggered = true;
    void this.cancelTurn(state.sessionId).catch((err) => {
      turn.autoCompactTriggered = false;
      this.reportCompactionError(state, err);
    });
  }

  private maybeCompactAfterTurn(state: ManagedSessionState, turn: ActiveTurnTiming): void {
    if (this.compactPromises.has(state.sessionId) || !this.autoCompactLimit(state)) return;
    if (turn.wasCancelled && !turn.autoCompactTriggered) return;
    const task = this.startCompaction(state, 'auto');
    void task.then(async () => {
      if (!turn.autoCompactTriggered || turn.lastStopReason === 'end_turn' || state.isRunning) return;
      await this.executeAcceptAndStartPrompt(
        state.sessionId, '请从刚才暂停处继续完成当前任务。', [], [], state.cwd, undefined, true
      );
    }).catch((err) => this.reportCompactionError(state, err));
  }

  private reportCompactionError(state: ManagedSessionState, err: unknown): void {
    const message = `上下文压缩失败，会话未切换：${err instanceof Error ? err.message : String(err)}`;
    console.warn(`[compact] ${state.sessionId}: ${message}`);
    this.broadcastSession(state, { type: 'error', sessionId: state.sessionId, message });
  }

  private async pauseForCompaction(state: ManagedSessionState): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (state.activeTurn?.runningToolIds.size) {
      if (Date.now() >= deadline) throw new Error('工具仍在执行，请等工具结束后再压缩');
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!state.isRunning) return;
    await this.cancelTurn(state.sessionId);
    while (state.isRunning) {
      if (Date.now() >= deadline) throw new Error('当前会话未响应停止，请稍后重试');
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  private setCompacting(state: ManagedSessionState, isCompacting: boolean): void {
    state.isCompacting = isCompacting;
    this.broadcastSession(state, {
      type: 'session_delta', sessionId: state.sessionId, patch: { kind: 'compaction_state', isCompacting },
    });
  }

  private startCompaction(state: ManagedSessionState, trigger: 'auto' | 'manual'): Promise<void> {
    const { sessionId } = state;
    state.awaitingPostCompactionUsage = true;
    this.setCompacting(state, true);
    const task = this.runNativeCompaction(state, trigger).finally(() => {
      this.compactPromises.delete(sessionId);
      this.setCompacting(state, false);
    });
    this.compactPromises.set(sessionId, task);
    return task;
  }

  private async runNativeCompaction(state: ManagedSessionState, trigger: 'auto' | 'manual'): Promise<void> {
    const { sessionId } = state;
    await this.pauseForCompaction(state);
    await this.ensureSessionLoadedInAcp(state);
    const last = (await this.compactionHistory.read(sessionId)).at(-1)?.step ?? -1;
    const source = this.acp.getConnectionIdentity?.();
    const result = await this.acp.request<{ stopReason?: string }>(
      'session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] }, 0
    );
    if (result?.stopReason !== 'end_turn') {
      throw new Error(`Antigravity 未完成原地压缩（${result?.stopReason || '无结束状态'}）`);
    }
    await this.appendCompactionRecord(state, last, trigger, source);
    console.log(`[compact] Native /compact finished session=${sessionId}`);
  }

  private async appendCompactionRecord(
    state: ManagedSessionState, last: number, trigger: 'auto' | 'manual', source?: AcpConnectionIdentity
  ): Promise<void> {
    const { sessionId } = state;
    const record = await this.compactionHistory.waitForCheckpoint(sessionId, last);
    if (!record) throw new Error('未能确认 Antigravity 已为当前会话写入新的压缩摘要');
    if (this.sessions.get(sessionId) !== state || !this.isCwdCurrentlyTrusted(state.cwd)) return;
    const message = this.compactionHistory.toMessage(sessionId, record);
    if (trigger === 'auto') this.compactionHistory.markAutomatic(message);
    if (record.tokensAfter !== undefined) {
      state.pendingCompactionMessage = undefined;
      this.setCompactionUsage(state, record.tokensAfter, true);
    } else {
      await this.preparePendingCompaction(state, message, source, true);
      if (!this.isPendingCheckpoint(state, message)) return;
    }
    state.messages.push(message);
    this.broadcastSession(state, { type: 'session_delta', sessionId, patch: { kind: 'message_append', message } });
  }

  private isPendingCheckpoint(state: ManagedSessionState, message: ChatMessage): boolean {
    return this.sessions.get(state.sessionId) === state && state.pendingCompactionMessage === message &&
      this.isCwdCurrentlyTrusted(state.cwd);
  }

  private canEstimateCheckpoint(state: ManagedSessionState, message: ChatMessage, source: AcpConnectionIdentity): boolean {
    return !state.isRunning && !state.usage && this.isPendingCheckpoint(state, message) &&
      this.loadedInCurrentAcp.has(state.sessionId) && this.acp.getConnectionIdentity?.() === source;
  }

  private async estimateCheckpoint(
    state: ManagedSessionState, message: ChatMessage, source: AcpConnectionIdentity
  ): Promise<AgyContextEstimate | undefined> {
    const { sessionId } = state;
    const root = this.brainRoots[0];
    const checkpointStep = Number(message.id.slice(message.id.lastIndexOf('_') + 1));
    if (!root || !SESSION_UUID_RE.test(sessionId) || checkpointMessageId(sessionId, checkpointStep) !== message.id) return;
    if (!this.canEstimateCheckpoint(state, message, source)) return;
    const conversationsDir = path.join(path.dirname(root), 'conversations');
    const estimate = await this.readContextEstimate({ source, sessionId, conversationsDir, checkpointStep });
    if (estimate?.step !== checkpointStep || !this.canEstimateCheckpoint(state, message, source)) return;
    const latest = (await this.compactionHistory.read(sessionId)).at(-1);
    if (latest?.step === checkpointStep && latest.tokensAfter === undefined) return estimate;
  }

  private async preparePendingCompaction(
    state: ManagedSessionState, message: ChatMessage, source: AcpConnectionIdentity | undefined, broadcast: boolean
  ): Promise<void> {
    const previous = state.usage;
    state.awaitingPostCompactionUsage = true;
    state.pendingCompactionMessage = message;
    state.usage = null;
    if (usesVerifiedStepIds(source) && source.processPerSession === false) {
      const estimate = await this.estimateCheckpoint(state, message, source).catch(() => undefined);
      if (estimate && this.canEstimateCheckpoint(state, message, source)) {
        const { used, size, percentage, estimated } = estimate;
        message.compaction = { ...message.compaction, tokensAfter: used, estimated };
        this.setCompactionUsage(state, { used, size, percentage, estimated }, broadcast);
        return;
      }
    }
    if (broadcast && previous && !state.usage && this.isPendingCheckpoint(state, message)) {
      this.broadcastCompactionUsageReset(state);
    }
  }

  private broadcastCompactionUsageReset(state: ManagedSessionState): void {
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }
    for (const ws of state.subscribers) {
      this.sendWs(ws, { type: 'session_snapshot', snapshot: this.buildSnapshot(state, this.subscriberLimits.get(ws)) });
    }
  }

  private setCompactionUsage(state: ManagedSessionState, usage: ContextUsage | number, broadcast: boolean): void {
    const { sessionId } = state;
    state.usage = typeof usage === 'number'
      ? { used: usage, size: this.rawUsageMap.get(sessionId)?.size ?? 0, percentage: 0 }
      : usage;
    this.rawUsageMap.set(sessionId, state.usage);
    this.applyContextLimitOverride(state);
    if (broadcast) {
      this.broadcastSession(state, { type: 'session_delta', sessionId, patch: { kind: 'usage_update', usage: state.usage } });
    }
  }

  private async restoreCompactionHistory(state: ManagedSessionState): Promise<void> {
    const replay = state.replayedPlannerSteps;
    delete state.replayedPlannerSteps;
    try {
      const source = this.acp.getConnectionIdentity?.();
      const textSteps = replay?.accepts(source) ? replay.targets.uniqueTargets() : undefined;
      const pending = await this.compactionHistory.restore(state.sessionId, state.messages, textSteps);
      if (this.sessions.get(state.sessionId) !== state || !this.isCwdCurrentlyTrusted(state.cwd)) return;
      if (pending) {
        await this.preparePendingCompaction(state, pending, source, false);
      } else if (!state.usage) {
        const latest = state.messages.filter((message) => message.compaction).at(-1)?.compaction;
        if (latest?.tokensAfter !== undefined) this.setCompactionUsage(state, latest.tokensAfter, false);
      }
    } catch (err) {
      console.warn('[compact] Cannot restore checkpoint history:', err instanceof Error ? err.name : 'unknown error');
    }
  }

  private async refreshCompactionUsage(state: ManagedSessionState): Promise<void> {
    const message = state.pendingCompactionMessage;
    if (!message?.compaction || !state.activeTurn?.hasDispatchedPrompt) return;
    try {
      const latest = (await this.compactionHistory.read(state.sessionId)).at(-1);
      if (latest?.tokensAfter === undefined || checkpointMessageId(state.sessionId, latest.step) !== message.id) return;
      if (!this.isPendingCheckpoint(state, message)) return;
      const { tokensAfter } = latest;
      message.compaction = { ...message.compaction, tokensAfter };
      delete message.compaction.estimated;
      state.pendingCompactionMessage = undefined;
      state.awaitingPostCompactionUsage = false;
      if (measuredContextTokens(state.usage) === undefined) this.setCompactionUsage(state, tokensAfter, true);
      this.broadcastSession(state, {
        type: 'session_delta', sessionId: state.sessionId, patch: { kind: 'compaction_usage', messageId: message.id, tokensAfter },
      });
    } catch (err) {
      console.warn('[compact] Cannot read usage after compaction:', err instanceof Error ? err.name : 'unknown error');
    }
  }

  async compactSession(sessionId: string): Promise<void> {
    if (this.deletingSession) throw new WorkspaceError('正在删除会话，请稍候再压缩', 409);
    if (this.sessionLabels.isSide(sessionId)) throw new WorkspaceError('请从主会话执行压缩', 400);
    const active = this.sessions.get(sessionId);
    if (!active || this.loadingPromises.has(sessionId)) {
      await this.loadOrGetSession(sessionId, undefined, false, undefined, 1);
    }
    const state = this.sessions.get(sessionId)!;
    this.assertSessionTrusted(state);
    return this.compactPromises.get(sessionId) ?? this.startCompaction(state, 'manual');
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
    if (!state.usage) return false;
    const rawUsage = this.rawUsageMap.get(state.sessionId) ?? state.usage;
    if (!this.rawUsageMap.has(state.sessionId)) {
      this.rawUsageMap.set(state.sessionId, { ...rawUsage });
    }
    const modelId = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
    const webuiSettings = readWebuiSettingsFile(this.webuiSettingsPath);
    const limitOverride = resolveEffectiveContextLimit(webuiSettings, modelId);
    const nextUsage = applyContextLimitToUsage(rawUsage, limitOverride);
    if (!nextUsage) return false;
    const changed = !sameContextUsage(state.usage, nextUsage);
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
      isCompacting: Boolean(state.isCompacting),
      backgroundTasks: state.backgroundTasks ?? null,
      subagents: this.observer?.list(state.sessionId),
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
      this.detachChildViews(ws);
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

  private broadcastInteraction(
    state: ManagedSessionState,
    payload: Extract<ServerWsMessage, { type: 'permission_requested' | 'elicitation_requested' }>
  ): void {
    this.publishChildControls(state);
    if (this.sessionLabels.isSide(state.sessionId)) {
      this.broadcastSession(state, { ...payload, sideChat: true });
    } else {
      this.broadcastGlobal(payload);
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

function hasToolDetail(tool: ToolCallItem): boolean {
  return tool.rawInput !== undefined || tool.rawOutput !== undefined || Boolean(tool.content?.length || tool.locations?.length);
}

function summarizeToolBlock(block: ToolBlock): ToolBlock {
  const { tool } = block;
  const exitCode = tool.name === 'run_command' ? clampedCommandExitCodes.get(block) ?? commandExitCode(tool.rawOutput) : undefined;
  return {
    id: block.id,
    kind: 'tool',
    tool: {
      toolCallId: tool.toolCallId,
      name: tool.name,
      title: tool.title,
      kind: tool.kind,
      status: tool.status,
      ...(tool.modelCall ? { modelCall: tool.modelCall } : {}),
      ...(tool.startedAt ? { startedAt: tool.startedAt } : {}),
      ...(tool.completedAt ? { completedAt: tool.completedAt } : {}),
      ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
      ...(hasToolDetail(tool) ? { detailOmitted: true } : {}),
      ...(exitCode !== undefined ? { rawOutput: { exit_code: exitCode } } : {}),
    },
  };
}

function cloneMessage(msg: ChatMessage, stripToolDetails = false): ChatMessage {
  return {
    ...msg,
    blocks: msg.blocks.map((block) => {
      if (stripToolDetails && block.kind === 'tool') return summarizeToolBlock(block);
      return { ...block };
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
}

type TranscriptTimingLine = { type?: string; source?: string; created_at?: string; content?: string };

function parseTranscriptTimingLine(line: string): TranscriptTimingLine | undefined {
  if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return;
  try {
    return JSON.parse(line) as TranscriptTimingLine;
  } catch {
    return undefined;
  }
}

function startTranscriptTiming(index: number, content: string, sentAt: string | undefined): TranscriptTimingRecord | null {
  if (typeof sentAt !== 'string' || !Number.isFinite(Date.parse(sentAt))) return null;
  const request = content.match(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/);
  return {
    userTurnIndex: index,
    requestText: normalizePromptText(request ? request[1] : content),
    sentAt,
    plannerTextTimes: [],
  };
}

function recordTranscriptPlannerTime(current: TranscriptTimingRecord, line: TranscriptTimingLine): void {
  const timestamp = line.created_at;
  if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return;
  current.lastPlannerAt = timestamp;
  if (typeof line.content === 'string' && line.content.trim().length > 0) current.plannerTextTimes.push(timestamp);
}

async function extractTranscriptTimingRecords(transcriptPath: string): Promise<TranscriptTimingRecord[]> {
  const out: TranscriptTimingRecord[] = [];
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let seenUserTurns = 0;
  let current: TranscriptTimingRecord | null = null;
  try {
    for await (const line of rl) {
      const parsed = parseTranscriptTimingLine(line);
      if (!parsed) continue;
      if (parsed.type === 'USER_INPUT' && typeof parsed.content === 'string') {
        if (parsed.source !== 'USER_EXPLICIT' && !parsed.content.includes('<USER_REQUEST>')) continue;
        current = startTranscriptTiming(seenUserTurns++, parsed.content, parsed.created_at);
        if (current) out.push(current);
      } else if (parsed.type === 'PLANNER_RESPONSE' && current) {
        recordTranscriptPlannerTime(current, parsed);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}
