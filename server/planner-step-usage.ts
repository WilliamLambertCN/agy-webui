import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type { AssistantStepUsage, ChatBlock } from '../shared/protocol.js';
import type { AcpConnectionIdentity } from './acp-client.js';
import { resolveTranscript, SESSION_UUID_RE } from './compaction-history.js';

const FULL_TRANSCRIPT = 'transcript_full.jsonl';
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const VERIFIED_AGENT = 'Antigravity ACP Server';
const VERIFIED_VERSION = '1.5.30';

interface PlannerTranscriptRow {
  step_index: number;
  type?: string;
  status?: string;
  content?: unknown;
  thinking?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
}

type TextBlock = Extract<ChatBlock, { kind: 'text' }>;

interface StepTarget<T = TextBlock> {
  messageId: string;
  block: T;
}

interface TrackedBlock<T> extends StepTarget<T> {
  indexes: Set<number | undefined>;
}

export interface MatchedPlannerStepUsage extends StepTarget {
  stepIndex: number;
  usage: AssistantStepUsage;
}

export function usesVerifiedStepIds(source?: AcpConnectionIdentity): source is AcpConnectionIdentity {
  return source?.name === VERIFIED_AGENT && source.version === VERIFIED_VERSION && source.protocolVersion === 1 && !source.processPerSession;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseStepId(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const index = /^step-(0|[1-9][0-9]*)$/.exec(value)?.[1];
  return index === undefined ? undefined : count(Number(index));
}

export function verifiedTextStepIndex(source: AcpConnectionIdentity | undefined, update: Record<string, unknown>): number | undefined {
  if (!usesVerifiedStepIds(source) || source.processPerSession !== false || update.sessionUpdate !== 'agent_message_chunk') return undefined;
  const content = update.content as { type?: unknown; text?: unknown } | undefined;
  return content?.type === 'text' && typeof content.text === 'string' ? parseStepId(update.messageId) : undefined;
}

function parseRow(line: string): PlannerTranscriptRow {
  const row = JSON.parse(line) as PlannerTranscriptRow | null;
  if (count(row?.step_index) === undefined) throw new Error('Unknown transcript row');
  return row!;
}

async function inspectFullTranscript<T>(
  root: string,
  sessionId: string,
  onMissing: T | undefined,
  inspect: (lines: AsyncIterable<string>) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (!SESSION_UUID_RE.test(sessionId)) return undefined;
  try {
    const file = await resolveTranscript([root], sessionId);
    if (!file) return onMissing;
    if (path.basename(file) !== FULL_TRANSCRIPT) return undefined;
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) return undefined;
    if (info.size === 0) return onMissing;
    const stream = fs.createReadStream(file, { encoding: 'utf8', end: info.size - 1 });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      return await inspect(lines);
    } finally {
      lines.close();
      stream.destroy();
    }
  } catch {
    return undefined;
  }
}

async function readHighWater(lines: AsyncIterable<string>): Promise<number> {
  let max = -1;
  for await (const line of lines) max = Math.max(max, parseRow(line).step_index);
  return max;
}

function usageForRow(row: PlannerTranscriptRow, block: TextBlock, includeWithoutCounts: boolean): AssistantStepUsage | undefined {
  if (row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE') return undefined;
  const { content } = row;
  if (typeof content !== 'string' || !content.trim()) return undefined;
  if (block.text !== content && block.text !== `\n\n${content}`) return undefined;
  return readStepCounts(row) ?? (includeWithoutCounts ? {} : undefined);
}

function readStepCounts(row: PlannerTranscriptRow): AssistantStepUsage | undefined {
  const outputTokensIncludingThoughts = count(row.output_tokens);
  const cliReportedCacheReadTokens = count(row.cache_read_tokens);
  if (outputTokensIncludingThoughts === undefined && cliReportedCacheReadTokens === undefined) return undefined;
  return {
    ...(outputTokensIncludingThoughts !== undefined ? { outputTokensIncludingThoughts } : {}),
    ...(cliReportedCacheReadTokens !== undefined ? { cliReportedCacheReadTokens } : {}),
  };
}

async function matchNewRows(
  lines: AsyncIterable<string>,
  highWater: number,
  targets: ReadonlyMap<number, StepTarget>,
  includeWithoutCounts: boolean,
): Promise<MatchedPlannerStepUsage[] | undefined> {
  const matches: MatchedPlannerStepUsage[] = [];
  let sawUserInput = false;
  let previous = highWater;
  for await (const line of lines) {
    const row = parseRow(line);
    if (row.step_index <= highWater) continue;
    if (row.step_index <= previous) return undefined;
    previous = row.step_index;
    if (row.type === 'USER_INPUT') {
      if (sawUserInput) return undefined;
      sawUserInput = true;
    }
    const target = targets.get(row.step_index);
    if (!sawUserInput || !target) continue;
    const usage = usageForRow(row, target.block, includeWithoutCounts);
    if (usage) matches.push({ ...target, stepIndex: row.step_index, usage });
  }
  return matches;
}

export class PlannerStepTargets<T extends TextBlock | ThoughtBlock = TextBlock> {
  private readonly byBlock = new Map<T, TrackedBlock<T>>();
  private readonly byIndex = new Map<number, Set<T>>();

  record(messageId: string, block: T, rawStepId: unknown): void {
    const index = parseStepId(rawStepId);
    const target = this.byBlock.get(block) ?? { block, messageId, indexes: new Set<number | undefined>() };
    target.indexes.add(index);
    this.byBlock.set(block, target);
    if (index === undefined) return;
    const blocks = this.byIndex.get(index) ?? new Set<T>();
    blocks.add(block);
    this.byIndex.set(index, blocks);
  }

  uniqueIndexBefore(block: T, next: number): number | undefined {
    if (this.byIndex.has(next)) return undefined;
    const indexes = this.byBlock.get(block)?.indexes;
    if (indexes?.size !== 1) return undefined;
    const [index] = indexes;
    return index !== undefined && this.byIndex.get(index)?.size === 1 ? index : undefined;
  }

  uniqueTargets(): Map<number, StepTarget<T>> {
    const targets = new Map<number, StepTarget<T>>();
    for (const [index, blocks] of this.byIndex) {
      if (blocks.size !== 1) continue;
      const block = blocks.values().next().value!;
      const target = this.byBlock.get(block)!;
      if (target.indexes.size === 1) targets.set(index, { messageId: target.messageId, block });
    }
    return targets;
  }
}

export class PlannerStepObservation {
  private readonly targets = new PlannerStepTargets();
  private revision = 0;
  private collecting = false;
  readonly ready: Promise<number | undefined>;

  constructor(
    private readonly root: string,
    private readonly sessionId: string,
    readonly source: AcpConnectionIdentity,
  ) {
    this.ready = inspectFullTranscript(root, sessionId, -1, readHighWater);
  }

  startCollecting(): void {
    this.collecting = true;
  }

  record(messageId: string, block: TextBlock, rawStepId: unknown): void {
    if (!this.collecting) return;
    this.revision += 1;
    this.targets.record(messageId, block, rawStepId);
  }

  async match(includeWithoutCounts = false): Promise<MatchedPlannerStepUsage[]> {
    const highWater = await this.ready;
    if (highWater === undefined) return [];
    const targets = this.targets.uniqueTargets();
    if (!targets.size) return [];
    const revision = this.revision;
    const matches = await inspectFullTranscript(this.root, this.sessionId, undefined, (lines) =>
      matchNewRows(lines, highWater, targets, includeWithoutCounts),
    );
    return this.revision === revision ? matches ?? [] : [];
  }
}

type ThoughtBlock = Extract<ChatBlock, { kind: 'thought' }>;

export interface PlannerThoughtStepScope {
  readonly sessionId: string;
  readonly source?: AcpConnectionIdentity;
}

export interface MatchedPlannerThoughtStep {
  messageId: string;
  block: ThoughtBlock;
  stepIndex: number;
}

interface RecordedThoughtBlock {
  messageId: string;
  block: ThoughtBlock;
  firstStepIndex: number | undefined;
  chunks: string[];
  invalid: boolean;
}

interface ThoughtStepCandidate extends MatchedPlannerThoughtStep {
  text: string;
}

async function* orderedTranscriptRows(lines: AsyncIterable<string>): AsyncGenerator<PlannerTranscriptRow> {
  let previous = -1;
  for await (const line of lines) {
    const row = parseRow(line);
    if (row.step_index <= previous) throw new Error('Unordered or duplicate transcript step');
    previous = row.step_index;
    yield row;
  }
}

function matchesThought(row: PlannerTranscriptRow, text: string): boolean {
  return row.type === 'PLANNER_RESPONSE' && row.status === 'DONE' &&
    (row.content === undefined || row.content === '') && row.thinking === text;
}

export class ChildPlannerSteps {
  private readonly texts = new PlannerStepTargets();
  private readonly thoughts = new PlannerStepTargets<ThoughtBlock>();

  record(messageId: string, block: TextBlock | ThoughtBlock, update: Record<string, unknown>): void {
    const content = update.content as { type?: string; text?: unknown } | undefined;
    const id = content?.type === 'text' && typeof content.text === 'string' ? update.messageId : undefined;
    if (block.kind === 'text') this.texts.record(messageId, block, id);
    else this.thoughts.record(messageId, block, id);
  }

  async match(root: string, sessionId: string): Promise<[MatchedPlannerStepUsage[], MatchedPlannerThoughtStep[]]> {
    const texts = this.texts.uniqueTargets();
    const thoughts = this.thoughts.uniqueTargets();
    if (!texts.size && !thoughts.size) return [[], []];
    return await inspectFullTranscript<[MatchedPlannerStepUsage[], MatchedPlannerThoughtStep[]]>(root, sessionId, undefined, async lines => {
      const matchedTexts: MatchedPlannerStepUsage[] = [];
      const matchedThoughts: MatchedPlannerThoughtStep[] = [];
      for await (const row of orderedTranscriptRows(lines)) {
        const stepIndex = row.step_index;
        const text = texts.get(stepIndex);
        const usage = text && usageForRow(row, text.block, true);
        if (text && usage) matchedTexts.push({ ...text, stepIndex, usage });
        const thought = thoughts.get(stepIndex);
        if (thought?.block.text.trim() && matchesThought(row, thought.block.text)) matchedThoughts.push({ ...thought, stepIndex });
      }
      return [matchedTexts, matchedThoughts];
    }) ?? [[], []];
  }
}

async function readThoughtHighWater(lines: AsyncIterable<string>): Promise<number> {
  let highWater = -1;
  for await (const row of orderedTranscriptRows(lines)) highWater = row.step_index;
  return highWater;
}

async function* thoughtTurnRows(lines: AsyncIterable<string>, highWater: number): AsyncGenerator<PlannerTranscriptRow> {
  let baselinePresent = highWater === -1;
  let sawUserInput = false;
  for await (const row of orderedTranscriptRows(lines)) {
    if (row.step_index <= highWater) {
      if (row.step_index === highWater) baselinePresent = true;
      continue;
    }
    if (!baselinePresent) throw new Error('Transcript baseline missing');
    if (row.type === 'USER_INPUT') {
      if (sawUserInput || row.status !== 'DONE') throw new Error('Ambiguous turn input');
      sawUserInput = true;
    } else if (sawUserInput) {
      yield row;
    }
  }
}

async function matchThoughtRows(
  lines: AsyncIterable<string>, highWater: number, targets: ReadonlyMap<number, ThoughtStepCandidate>,
): Promise<ThoughtStepCandidate[]> {
  const matches: ThoughtStepCandidate[] = [];
  for await (const row of thoughtTurnRows(lines, highWater)) {
    const target = targets.get(row.step_index);
    if (target && matchesThought(row, target.text)) matches.push(target);
  }
  return matches;
}

export class PlannerThoughtStepObservation {
  private readonly blocks = new Map<string, RecordedThoughtBlock>();
  private readonly steps = new Map<number, RecordedThoughtBlock | null>();
  private highWater?: number;
  private revision = 0;
  readonly ready: Promise<number | undefined>;

  constructor(
    private readonly root: string,
    readonly sessionId: string,
    readonly source: AcpConnectionIdentity,
  ) {
    this.ready = this.accepts({ sessionId, source })
      ? inspectFullTranscript(root, sessionId, -1, readThoughtHighWater)
      : Promise.resolve(undefined);
  }

  async startCollecting(): Promise<boolean> {
    this.highWater = await this.ready;
    return this.highWater !== undefined;
  }

  record(scope: PlannerThoughtStepScope, messageId: string, block: ThoughtBlock, update: Record<string, unknown>): void {
    if (this.highWater === undefined || !this.accepts(scope) || update.sessionUpdate !== 'agent_thought_chunk' || block.kind !== 'thought') return;
    this.revision += 1;
    this.recordChunk(messageId, block, update);
  }

  async match(scope: PlannerThoughtStepScope): Promise<MatchedPlannerThoughtStep[]> {
    const highWater = this.highWater;
    if (highWater === undefined || !this.accepts(scope)) return [];
    const targets = this.uniqueCandidates();
    if (!targets.size) return [];
    const revision = this.revision;
    const matches = await inspectFullTranscript(this.root, this.sessionId, undefined, (lines) => matchThoughtRows(lines, highWater, targets));
    if (this.revision !== revision || !matches) return [];
    return matches.filter(({ block, text }) => block.text === text)
      .map(({ messageId, block, stepIndex }) => ({ messageId, block, stepIndex }));
  }

  private accepts({ sessionId, source }: PlannerThoughtStepScope): boolean {
    return source === this.source && sessionId === this.sessionId && usesVerifiedStepIds(source) && source.processPerSession === false;
  }

  private recordChunk(messageId: string, block: ThoughtBlock, update: Record<string, unknown>): void {
    const stepIndex = parseStepId(update.messageId);
    const target = this.blocks.get(block.id) ?? { messageId, block, firstStepIndex: stepIndex, chunks: [], invalid: false };
    this.blocks.set(block.id, target);
    const content = update.content as { type?: unknown; text?: unknown } | undefined;
    if (target.block !== block || target.messageId !== messageId || target.firstStepIndex !== stepIndex
      || content?.type !== 'text' || typeof content.text !== 'string') target.invalid = true;
    else target.chunks.push(content.text);
    if (stepIndex === undefined) return;
    const claimed = this.steps.get(stepIndex);
    this.steps.set(stepIndex, claimed === undefined || claimed === target ? target : null);
  }

  private uniqueCandidates(): Map<number, ThoughtStepCandidate> {
    const targets = new Map<number, ThoughtStepCandidate>();
    for (const [stepIndex, target] of this.steps) {
      if (!target || target.invalid) continue;
      const text = target.chunks.join('');
      if (text.trim()) targets.set(stepIndex, { stepIndex, text, messageId: target.messageId, block: target.block });
    }
    return targets;
  }
}
