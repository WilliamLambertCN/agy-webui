import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeModelCallHistoryMetrics, type ModelCallStepMetric } from '../shared/model-call-history.js';
import type { AssistantStepUsage, TurnFinishStatus, TurnRequestMetrics } from '../shared/protocol.js';

export const TURN_METRICS_FILE_NAME = '.agy-webui.turn-metrics.json';
const TURN_METRICS_SCHEMA_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 2000;

export interface StoredSteeringPromptMetric {
  userTurnIndex: number;
  textHash: string;
  sentAt: string;
}

export interface StoredTextBlockMetric {
  timestamp: string;
  elapsedMs: number;
  waitMs: number;
  isTurnFinal?: boolean;
}

export interface StoredPlannerStepMetric {
  stepIndex: number;
  blockHash: string;
  usage: AssistantStepUsage;
}

export interface StoredToolMetric {
  toolCallId: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  modelCall?: ModelCallStepMetric;
}

export interface StoredThoughtBlockMetric {
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  blockHash?: string;
  modelCall?: ModelCallStepMetric;
}

export interface StoredTurnMetric {
  sessionId: string;
  userTurnIndex: number;
  textHash: string;
  sentAt: string;
  steeringPrompts?: StoredSteeringPromptMetric[];
  completedAt: string;
  durationMs: number;
  waitMs: number;
  status: TurnFinishStatus;
  textBlocks: StoredTextBlockMetric[];
  plannerSteps?: StoredPlannerStepMetric[];
  thoughtBlocks?: StoredThoughtBlockMetric[];
  tools?: StoredToolMetric[];
  requestMetrics?: TurnRequestMetrics[];
  updatedAt: number;
}

interface TurnMetricsFilePayload {
  schemaVersion: number;
  entries: StoredTurnMetric[];
}

export function hashPromptText(normalizedText: string): string {
  return crypto.createHash('sha256').update(normalizedText).digest('hex').slice(0, 16);
}

export function hashPlannerBlockText(sessionId: string, text: string): string {
  return crypto.createHash('sha256').update(sessionId).update('\0').update(text, 'utf16le').digest('hex');
}

function isValidBlockHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isValidIso(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0 && Number.isFinite(Date.parse(val));
}

function isValidDuration(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function isValidTurnStatus(val: unknown): val is TurnFinishStatus {
  return val === 'completed' || val === 'cancelled' || val === 'failed';
}

function sanitizeTurnRequestMetrics(raw: unknown): TurnRequestMetrics {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const counts = raw as Record<string, unknown>;
  const keys: (keyof TurnRequestMetrics)[] = [
    'firstTextLatencyMs', 'inputTokens', 'outputTokens', 'thoughtTokens',
    'cacheReadTokens', 'cacheWriteTokens', 'totalTokens',
  ];
  return Object.fromEntries(keys.map((key) => [key, counts[key]]).filter(([, count]) =>
    typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
  ));
}

function readStoredRequestMetrics(entry: Record<string, unknown>): TurnRequestMetrics[] | undefined {
  if (Array.isArray(entry.requestMetrics)) return entry.requestMetrics.map(sanitizeTurnRequestMetrics);
  if (entry.steeringPrompts || entry.metrics === undefined) return undefined;
  const counts = sanitizeTurnRequestMetrics(entry.metrics);
  return Object.keys(counts).length ? [counts] : undefined;
}

function isValidTurnIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function hasValidStoredTurnFields(entry: Record<string, unknown>): entry is Record<string, unknown> & Pick<
  StoredTurnMetric,
  'sessionId' | 'userTurnIndex' | 'textHash' | 'sentAt' | 'completedAt' | 'durationMs' | 'waitMs' | 'status'
> {
  return typeof entry.sessionId === 'string' && !!entry.sessionId &&
    isValidTurnIndex(entry.userTurnIndex) &&
    typeof entry.textHash === 'string' &&
    isValidIso(entry.sentAt) &&
    isValidIso(entry.completedAt) &&
    isValidDuration(entry.durationMs) &&
    isValidDuration(entry.waitMs) &&
    isValidTurnStatus(entry.status);
}

function readStoredTextBlocks(raw: unknown): StoredTextBlockMetric[] {
  if (!Array.isArray(raw)) return [];
  const blocks: StoredTextBlockMetric[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (!isValidIso(block.timestamp) || !isValidDuration(block.elapsedMs) || !isValidDuration(block.waitMs)) continue;
    blocks.push({
      timestamp: block.timestamp,
      elapsedMs: block.elapsedMs,
      waitMs: Math.min(block.elapsedMs, block.waitMs),
      ...(typeof block.isTurnFinal === 'boolean' ? { isTurnFinal: block.isTurnFinal } : {}),
    });
  }
  return blocks;
}

function readStoredSteeringPrompts(raw: unknown): StoredSteeringPromptMetric[] | undefined {
  if (!(Array.isArray(raw) && raw.length > 0)) return undefined;
  const prompts: StoredSteeringPromptMetric[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const prompt = item as Record<string, unknown>;
    if (!isValidTurnIndex(prompt.userTurnIndex) || typeof prompt.textHash !== 'string' || !isValidIso(prompt.sentAt)) continue;
    prompts.push({
      userTurnIndex: prompt.userTurnIndex,
      textHash: prompt.textHash,
      sentAt: prompt.sentAt,
    });
  }
  return prompts.length > 0 ? prompts : undefined;
}

function readStoredCompletionTiming(item: Record<string, unknown>): Pick<StoredThoughtBlockMetric, 'completedAt' | 'durationMs'> {
  return {
    ...(isValidIso(item.completedAt) ? { completedAt: item.completedAt } : {}),
    ...(isValidDuration(item.durationMs) ? { durationMs: item.durationMs } : {}),
  };
}

function readStoredThoughtBlock(item: unknown, completed: boolean): StoredThoughtBlockMetric | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const block = item as Record<string, unknown>;
  if (!isValidIso(block.startedAt)) return undefined;
  const timing = { startedAt: block.startedAt, ...readStoredCompletionTiming(block) };
  const { blockHash } = block;
  if (!completed || !isValidBlockHash(blockHash)) return timing;
  const modelCall = readStoredModelCall(block.modelCall);
  return modelCall ? { ...timing, blockHash, modelCall } : timing;
}

function readStoredThoughtBlocks(raw: unknown, completed: boolean): StoredThoughtBlockMetric[] | undefined {
  if (!(Array.isArray(raw) && raw.length > 0)) return undefined;
  const blocks = raw.map((item) => readStoredThoughtBlock(item, completed)).filter((block) => block !== undefined);
  return blocks.length > 0 ? blocks : undefined;
}

function readStoredTool(item: unknown): StoredToolMetric | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const tool = item as Record<string, unknown>;
  if (typeof tool.toolCallId !== 'string' || !tool.toolCallId || !isValidIso(tool.startedAt)) return undefined;
  const modelCall = readStoredModelCall(tool.modelCall);
  return { toolCallId: tool.toolCallId, startedAt: tool.startedAt, ...readStoredCompletionTiming(tool), ...(modelCall ? { modelCall } : {}) };
}

function readStoredTools(raw: unknown): StoredToolMetric[] | undefined {
  if (!(Array.isArray(raw) && raw.length > 0)) return undefined;
  const tools = raw.map(readStoredTool).filter((tool): tool is StoredToolMetric => tool !== undefined);
  return tools.length > 0 ? tools : undefined;
}

function sanitizeStoredEntry(raw: unknown): StoredTurnMetric | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!hasValidStoredTurnFields(r)) return null;

  const clampedWaitMs = Math.min(r.durationMs, r.waitMs);
  const textBlocks = readStoredTextBlocks(r.textBlocks);
  const steeringPrompts = readStoredSteeringPrompts(r.steeringPrompts);
  const thoughtBlocks = readStoredThoughtBlocks(r.thoughtBlocks, r.status === 'completed');
  const tools = readStoredTools(r.tools);
  const requestMetrics = readStoredRequestMetrics(r);

  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
      ? r.updatedAt
      : Date.parse(r.completedAt);

  return {
    sessionId: r.sessionId,
    userTurnIndex: r.userTurnIndex,
    textHash: r.textHash,
    sentAt: r.sentAt,
    ...(steeringPrompts ? { steeringPrompts } : {}),
    completedAt: r.completedAt,
    durationMs: r.durationMs,
    waitMs: clampedWaitMs,
    status: r.status,
    textBlocks,
    ...(thoughtBlocks ? { thoughtBlocks } : {}),
    ...(tools ? { tools } : {}),
    ...(requestMetrics ? { requestMetrics } : {}),
    updatedAt,
  };
}

function readStoredTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readStoredModelCall(raw: unknown): ModelCallStepMetric | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const data = raw as Record<string, unknown>;
  if (typeof data.shared !== 'boolean') return undefined;
  const metrics = sanitizeModelCallHistoryMetrics(data.metrics);
  return Object.keys(metrics).length ? { metrics, shared: data.shared } : undefined;
}

function readStoredStepUsage(raw: unknown): AssistantStepUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const data = raw as Record<string, unknown>;
  const outputTokensIncludingThoughts = readStoredTokenCount(data.outputTokensIncludingThoughts);
  const cliReportedCacheReadTokens = readStoredTokenCount(data.cliReportedCacheReadTokens);
  const modelCall = readStoredModelCall(data.modelCall);
  if (outputTokensIncludingThoughts === undefined && cliReportedCacheReadTokens === undefined && !modelCall) return undefined;
  return {
    ...(outputTokensIncludingThoughts !== undefined ? { outputTokensIncludingThoughts } : {}),
    ...(cliReportedCacheReadTokens !== undefined ? { cliReportedCacheReadTokens } : {}),
    ...(modelCall ? { modelCall } : {}),
  };
}

function readStoredPlannerSteps(raw: unknown): StoredPlannerStepMetric[] {
  if (!Array.isArray(raw)) return [];
  const steps: StoredPlannerStepMetric[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { blockHash, stepIndex: rawIndex, usage: rawUsage } = item as Record<string, unknown>;
    const stepIndex = readStoredTokenCount(rawIndex);
    if (stepIndex === undefined || !isValidBlockHash(blockHash)) continue;
    const usage = readStoredStepUsage(rawUsage);
    if (usage) steps.push({ stepIndex, blockHash, usage });
  }
  return steps;
}

function readStoredTurnMetric(raw: unknown): StoredTurnMetric | null {
  const entry = sanitizeStoredEntry(raw);
  if (entry?.status !== 'completed') return entry;
  const steps = readStoredPlannerSteps((raw as Record<string, unknown>).plannerSteps);
  if (steps.length) entry.plannerSteps = steps;
  return entry;
}

/**
 * Lightweight zero-plaintext LRU cache for per-turn and per-tool timing metrics.
 * Persists atomically with mode 0o600; degrades gracefully to in-memory only on disk errors.
 */
export class TurnMetricsStore {
  private readonly filePath: string | null;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredTurnMetric>();
  private persistenceWarned = false;

  constructor(options: { filePath?: string | null; maxEntries?: number } = {}) {
    this.filePath = options.filePath ?? null;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  private entryKey(sessionId: string, userTurnIndex: number): string {
    return `${sessionId}:${userTurnIndex}`;
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TurnMetricsFilePayload>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
        console.warn(`[metrics] Ignoring invalid turn metrics file format (${this.filePath}); starting fresh.`);
        return;
      }
      for (const item of parsed.entries) {
        const clean = readStoredTurnMetric(item);
        if (!clean) continue;
        this.entries.set(this.entryKey(clean.sessionId, clean.userTurnIndex), clean);
      }
      this.evictOverflow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[metrics] Failed to read turn metrics (${this.filePath}): ${msg}; continuing in-memory.`);
    }
  }

  private evictOverflow(): void {
    if (this.entries.size <= this.maxEntries) return;
    const sorted = Array.from(this.entries.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const toDrop = this.entries.size - this.maxEntries;
    for (let i = 0; i < toDrop; i++) {
      this.entries.delete(sorted[i][0]);
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload: TurnMetricsFilePayload = {
      schemaVersion: TURN_METRICS_SCHEMA_VERSION,
      entries: Array.from(this.entries.values()),
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Windows ignores POSIX chmod
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      if (!this.persistenceWarned) {
        this.persistenceWarned = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[metrics] Failed to persist turn metrics (${this.filePath}): ${msg}; falling back to memory.`);
      }
    }
  }

  recordTurn(metric: Omit<StoredTurnMetric, 'updatedAt'> & { updatedAt?: number }): void {
    const clean = readStoredTurnMetric({
      ...metric,
      updatedAt: metric.updatedAt ?? Date.now(),
    });
    if (!clean) return;
    const key = this.entryKey(clean.sessionId, clean.userTurnIndex);
    this.entries.delete(key);
    this.entries.set(key, clean);
    this.evictOverflow();
    this.persistToDisk();
  }

  getSessionMetrics(sessionId: string): StoredTurnMetric[] {
    if (!sessionId) return [];
    const out: StoredTurnMetric[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) {
        out.push(entry);
      }
    }
    return out.sort((a, b) => a.userTurnIndex - b.userTurnIndex);
  }

  size(): number {
    return this.entries.size;
  }
}
