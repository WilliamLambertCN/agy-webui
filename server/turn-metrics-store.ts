import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnFinishStatus, TurnRequestMetrics } from '../shared/protocol.js';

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

export interface StoredToolMetric {
  toolCallId: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
}

export interface StoredThoughtBlockMetric {
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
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
  thoughtBlocks?: StoredThoughtBlockMetric[];
  tools?: StoredToolMetric[];
  metrics?: TurnRequestMetrics;
  updatedAt: number;
}

interface TurnMetricsFilePayload {
  schemaVersion: number;
  entries: StoredTurnMetric[];
}

export function hashPromptText(normalizedText: string): string {
  return crypto.createHash('sha256').update(normalizedText).digest('hex').slice(0, 16);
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

function sanitizeTurnRequestMetrics(raw: unknown): TurnRequestMetrics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const cleanNum = (val: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= max ? val : undefined;
  const out: TurnRequestMetrics = {};
  const ttftMs = cleanNum(r.ttftMs);
  if (ttftMs !== undefined) out.ttftMs = ttftMs;
  const llmDurationMs = cleanNum(r.llmDurationMs);
  if (llmDurationMs !== undefined) out.llmDurationMs = llmDurationMs;
  const outputTokens = cleanNum(r.outputTokens);
  if (outputTokens !== undefined) out.outputTokens = Math.round(outputTokens);
  const thoughtTokens = cleanNum(r.thoughtTokens);
  if (thoughtTokens !== undefined) out.thoughtTokens = Math.round(thoughtTokens);
  const inputTokens = cleanNum(r.inputTokens);
  if (inputTokens !== undefined) out.inputTokens = Math.round(inputTokens);
  const cacheReadTokens = cleanNum(r.cacheReadTokens);
  if (cacheReadTokens !== undefined) out.cacheReadTokens = Math.round(cacheReadTokens);
  const cacheWriteTokens = cleanNum(r.cacheWriteTokens);
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = Math.round(cacheWriteTokens);
  const tps = cleanNum(r.tps, 1_000_000);
  if (tps !== undefined) out.tps = Math.round(tps * 10) / 10;
  const cacheHitRate = cleanNum(r.cacheHitRate, 1);
  if (cacheHitRate !== undefined) out.cacheHitRate = cacheHitRate;
  if (typeof r.model === 'string' && r.model.trim()) {
    out.model = r.model.trim().slice(0, 128);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStoredEntry(raw: unknown): StoredTurnMetric | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.sessionId !== 'string' ||
    !r.sessionId ||
    typeof r.userTurnIndex !== 'number' ||
    !Number.isInteger(r.userTurnIndex) ||
    r.userTurnIndex < 0 ||
    typeof r.textHash !== 'string' ||
    !isValidIso(r.sentAt) ||
    !isValidIso(r.completedAt) ||
    !isValidDuration(r.durationMs) ||
    !isValidDuration(r.waitMs) ||
    !isValidTurnStatus(r.status)
  ) {
    return null;
  }

  const clampedWaitMs = Math.min(r.durationMs, r.waitMs);
  const textBlocks: StoredTextBlockMetric[] = [];
  if (Array.isArray(r.textBlocks)) {
    for (const tb of r.textBlocks) {
      if (!tb || typeof tb !== 'object') continue;
      const b = tb as Record<string, unknown>;
      if (isValidIso(b.timestamp) && isValidDuration(b.elapsedMs) && isValidDuration(b.waitMs)) {
        textBlocks.push({
          timestamp: b.timestamp,
          elapsedMs: b.elapsedMs,
          waitMs: Math.min(b.elapsedMs, b.waitMs),
          ...(typeof b.isTurnFinal === 'boolean' ? { isTurnFinal: b.isTurnFinal } : {}),
        });
      }
    }
  }

  let steeringPrompts: StoredSteeringPromptMetric[] | undefined;
  if (Array.isArray(r.steeringPrompts) && r.steeringPrompts.length > 0) {
    const cleaned: StoredSteeringPromptMetric[] = [];
    for (const sp of r.steeringPrompts) {
      if (!sp || typeof sp !== 'object') continue;
      const s = sp as Record<string, unknown>;
      if (
        typeof s.userTurnIndex === 'number' &&
        Number.isInteger(s.userTurnIndex) &&
        s.userTurnIndex >= 0 &&
        typeof s.textHash === 'string' &&
        isValidIso(s.sentAt)
      ) {
        cleaned.push({
          userTurnIndex: s.userTurnIndex,
          textHash: s.textHash,
          sentAt: s.sentAt,
        });
      }
    }
    if (cleaned.length > 0) steeringPrompts = cleaned;
  }

  let thoughtBlocks: StoredThoughtBlockMetric[] | undefined;
  if (Array.isArray(r.thoughtBlocks) && r.thoughtBlocks.length > 0) {
    const cleanedThoughts: StoredThoughtBlockMetric[] = [];
    for (const tb of r.thoughtBlocks) {
      if (!tb || typeof tb !== 'object') continue;
      const item = tb as Record<string, unknown>;
      if (!isValidIso(item.startedAt)) continue;
      cleanedThoughts.push({
        startedAt: item.startedAt,
        ...(isValidIso(item.completedAt) ? { completedAt: item.completedAt } : {}),
        ...(isValidDuration(item.durationMs) ? { durationMs: item.durationMs } : {}),
      });
    }
    if (cleanedThoughts.length > 0) thoughtBlocks = cleanedThoughts;
  }

  let tools: StoredToolMetric[] | undefined;
  if (Array.isArray(r.tools) && r.tools.length > 0) {
    const cleanedTools: StoredToolMetric[] = [];
    for (const t of r.tools) {
      if (!t || typeof t !== 'object') continue;
      const item = t as Record<string, unknown>;
      if (typeof item.toolCallId !== 'string' || !item.toolCallId || !isValidIso(item.startedAt)) {
        continue;
      }
      cleanedTools.push({
        toolCallId: item.toolCallId,
        startedAt: item.startedAt,
        ...(isValidIso(item.completedAt) ? { completedAt: item.completedAt } : {}),
        ...(isValidDuration(item.durationMs) ? { durationMs: item.durationMs } : {}),
      });
    }
    if (cleanedTools.length > 0) tools = cleanedTools;
  }

  const metrics = sanitizeTurnRequestMetrics(r.metrics);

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
    ...(metrics ? { metrics } : {}),
    updatedAt,
  };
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
        const clean = sanitizeStoredEntry(item);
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
    const clean = sanitizeStoredEntry({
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
