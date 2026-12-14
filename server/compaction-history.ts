import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type { ChatMessage, ContextCompaction } from '../shared/protocol.js';

export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TranscriptStep {
  step_index: number;
  type: string;
  status?: string;
  source?: string;
  content?: string;
  created_at?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
}

interface Checkpoint extends ContextCompaction {
  step: number;
  timestamp?: string;
}

interface ReplayAnchor {
  position: number;
  step?: number;
  time: number;
}

function replayMessageTime(message: ChatMessage): number {
  if (message.timestamp) return Date.parse(message.timestamp);
  for (const block of message.blocks) {
    if (block.kind === 'text' && block.timestamp) return Date.parse(block.timestamp);
  }
  return Date.parse(message.completedAt ?? '');
}

function replayAnchors(messages: ChatMessage[], textSteps?: ReadonlyMap<number, { messageId: string }>): ReplayAnchor[] {
  const firstSteps = new Map<string, number>();
  for (const [step, { messageId }] of textSteps ?? []) {
    firstSteps.set(messageId, Math.min(step, firstSteps.get(messageId) ?? Infinity));
  }
  return messages.flatMap((message, position) => {
    if (message.role === 'system') return [];
    const step = firstSteps.get(message.id);
    const time = replayMessageTime(message);
    return step !== undefined || Number.isFinite(time) ? [{ position, step, time }] : [];
  });
}

function checkpointPosition(record: Checkpoint, anchors: ReplayAnchor[], end: number, pending: boolean): number {
  const time = Date.parse(record.timestamp ?? '');
  let afterPrevious = 0;
  for (const anchor of anchors) {
    const relative = anchor.step === undefined ? anchor.time - time : anchor.step - record.step;
    if (relative > 0) return anchor.position;
    if (relative < 0) afterPrevious = anchor.position + 1;
  }
  return pending ? end : afterPrevious;
}

export async function resolveTranscript(roots: string[], sessionId: string): Promise<string | undefined> {
  if (!SESSION_UUID_RE.test(sessionId)) return undefined;
  for (const root of roots) {
    const folder = path.join(root, sessionId, '.system_generated', 'logs');
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = path.join(folder, name);
      if (!fs.existsSync(file)) continue;
      const real = await fsp.realpath(file);
      const realRoot = await fsp.realpath(root);
      if (path.relative(realRoot, real) === path.relative(root, file)) return real;
    }
  }
  return undefined;
}

function parseStep(line: string): TranscriptStep | undefined {
  if (!/"(?:USER_INPUT|CHECKPOINT|PLANNER_RESPONSE)"/.test(line)) return undefined;
  try {
    const row = JSON.parse(line);
    return typeof row?.type === 'string' ? row as TranscriptStep : undefined;
  } catch {
    return undefined;
  }
}

function readUserRequest(row: TranscriptStep): string | undefined {
  if (row.type !== 'USER_INPUT' || typeof row.content !== 'string') return undefined;
  const request = row.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)?.[1];
  if (request === undefined && row.source !== 'USER_EXPLICIT') return undefined;
  return (request ?? row.content).trim();
}

function readCheckpoint(row: TranscriptStep, tokensBefore?: number): Checkpoint | undefined {
  if (!Number.isSafeInteger(row.step_index) || row.status !== 'DONE' || typeof row.content !== 'string') return undefined;
  const summary = row.content.match(/<summary>\s*([\s\S]+?)\s*<\/summary>/i)?.[1]?.trim();
  const truncated = /^# Resuming from a compaction\r?\n/.test(row.content) && /\n<truncated \d+ bytes>\s+NOTE: The output was truncated because it was too long\./.test(row.content);
  if (!summary && !truncated) return undefined;
  return { step: row.step_index, timestamp: row.created_at, tokensBefore, summary };
}

function readPlannerInput(row: TranscriptStep, isCompactRequest: boolean): number | undefined {
  if (row.type !== 'PLANNER_RESPONSE' || isCompactRequest) return undefined;
  const { input_tokens: input, cache_read_tokens: cached = 0 } = row;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(cached) || cached < 0) {
    return undefined;
  }
  const total = input + cached;
  return Number.isSafeInteger(total) ? total : undefined;
}

function readAutomaticKeys(file?: string): Set<string> {
  if (!file || !fs.existsSync(file)) return new Set();
  try {
    return new Set(JSON.parse(fs.readFileSync(file, 'utf8')) as string[]);
  } catch {
    return new Set();
  }
}

export function checkpointMessageId(sessionId: string, step: number): string {
  return `compact_${sessionId}_${step}`;
}

export class CompactionHistory {
  private readonly automatic: Set<string>;

  constructor(private readonly brainRoots: string[], private readonly file?: string) {
    this.automatic = readAutomaticKeys(file);
  }

  async read(sessionId: string): Promise<Checkpoint[]> {
    const file = await resolveTranscript(this.brainRoots, sessionId);
    if (!file) return [];
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      return await this.readSteps(lines);
    } finally {
      lines.close();
      stream.destroy();
    }
  }

  private async readSteps(lines: AsyncIterable<string>): Promise<Checkpoint[]> {
    const records: Checkpoint[] = [];
    let isCompactRequest = false;
    let lastInput: number | undefined;
    let pending: Checkpoint | undefined;
    for await (const line of lines) {
      const row = parseStep(line);
      if (!row) continue;
      const request = readUserRequest(row);
      if (request !== undefined) isCompactRequest = request === '/compact';
      if (row.type === 'CHECKPOINT') {
        const checkpoint = readCheckpoint(row, lastInput);
        if (!checkpoint) continue;
        records.push(checkpoint);
        pending = checkpoint;
        isCompactRequest = true;
        lastInput = undefined;
        continue;
      }
      const used = readPlannerInput(row, isCompactRequest);
      if (used === undefined) continue;
      lastInput = used;
      if (pending) {
        pending.tokensAfter = used;
        pending = undefined;
      }
    }
    return records;
  }

  toMessage(sessionId: string, checkpoint: Checkpoint): ChatMessage {
    const { step, timestamp, summary, tokensBefore, tokensAfter } = checkpoint;
    const id = checkpointMessageId(sessionId, step);
    return {
      id,
      role: 'system',
      timestamp,
      blocks: [],
      compaction: { summary, tokensBefore, tokensAfter, trigger: this.automatic.has(id) ? 'auto' : undefined },
    };
  }

  markAutomatic(message: ChatMessage): void {
    this.automatic.add(message.id);
    message.compaction!.trigger = 'auto';
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify([...this.automatic]) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.warn('[compact] Cannot persist automatic checkpoint label:', err instanceof Error ? err.name : 'unknown error');
    }
  }

  async waitForCheckpoint(sessionId: string, previousStep: number): Promise<Checkpoint | undefined> {
    const deadline = Date.now() + 1_500;
    do {
      const latest = (await this.read(sessionId)).at(-1);
      if (latest && latest.step > previousStep) return latest;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    return undefined;
  }

  async restore(
    sessionId: string, messages: ChatMessage[], textSteps?: ReadonlyMap<number, { messageId: string }>,
  ): Promise<ChatMessage | undefined> {
    const records = await this.read(sessionId);
    if (!records.length) return undefined;
    const anchors = replayAnchors(messages, textSteps);
    const existing = new Map(messages.filter(message => message.compaction).map(message => [message.id, message]));
    const end = messages.length;
    const latest = records.at(-1);
    let pending: ChatMessage | undefined;
    let position = 0;
    let inserted = 0;
    for (const record of records) {
      const message = this.toMessage(sessionId, record);
      const unmeasured = record === latest && record.tokensAfter === undefined;
      const previous = existing.get(message.id);
      if (unmeasured) pending = previous ?? message;
      if (previous) continue;
      position = Math.max(position, checkpointPosition(record, anchors, end, unmeasured));
      messages.splice(position + inserted, 0, message);
      existing.set(message.id, message);
      inserted += 1;
    }
    return pending;
  }
}
