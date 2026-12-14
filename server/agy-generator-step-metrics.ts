import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { modelCallOutputTps, type ModelCallHistoryMetrics } from '../shared/model-call-history.js';
import {
  isAgyCount, Message, readAgySnapshot, stepIndices,
  type AgyEstimateDatabase, type AgySnapshotRequest, type OpenAgyEstimateDatabase,
} from './agy-context-estimate.js';

export interface AgyGeneratorStepMetricsRequest extends AgySnapshotRequest {
  stepIndices: Iterable<number>;
}

export interface AgyGeneratorStepMetrics {
  readonly generationIndex: number;
  readonly stepIndices: readonly number[];
  readonly shared: boolean;
  readonly metrics: ModelCallHistoryMetrics;
  readonly totalOutputTpsMayIncludeThinking?: number;
}

const PLANNER_RESPONSE = 15;
const IN_PROGRESS = 2;
const AWAITING_APPROVAL = 9;
const CANCELLED_TOOL = 6;
const TOOL_ERROR = 7;
const LINKED_TOOL_STATUSES = new Set([IN_PROGRESS, AWAITING_APPROVAL, CANCELLED_TOOL, TOOL_ERROR]);
const DONE = 3;
const USAGE_FIELDS = [
  ['inputTokens', 2], ['outputTokens', 3], ['cacheWriteTokens', 4], ['cacheReadTokens', 5],
  ['thinkingOutputTokens', 9], ['responseOutputTokens', 10],
] as const;

function durationMs(duration: Message): number {
  return duration.number(1, 315_576_000_000) * 1_000 + duration.number(2, 999_999_999) / 1_000_000;
}

function hasUnambiguousAttempt(chat: Message): boolean {
  if (chat.number(14) !== 0) return false;
  if (!chat.values(17).length) return true;
  const attempt = chat.child(17);
  const validShape = attempt.hasExactlyOnce(2) || (attempt.hasExactlyOnce(2, 4) && attempt.lengthOf(4) > 0);
  if (!validShape) return false;
  const usage = chat.values(4)[0];
  const attemptUsage = attempt.values(2)[0];
  return usage instanceof Uint8Array && usage.length > 0 && attemptUsage instanceof Uint8Array
    && Buffer.compare(usage, attemptUsage) === 0;
}

function readChatMetrics(chat: Message): ModelCallHistoryMetrics | undefined {
  if (!hasUnambiguousAttempt(chat)) return undefined;
  const metrics: Partial<Record<keyof ModelCallHistoryMetrics, number>> = {};
  if (chat.values(11).length) metrics.ttftMs = durationMs(chat.child(11));
  if (chat.values(12).length) metrics.streamingDurationMs = durationMs(chat.child(12));
  if (chat.values(4).length) {
    const usage = chat.child(4);
    for (const [name, tag] of USAGE_FIELDS) {
      if (usage.values(tag).length) metrics[name] = usage.number(tag, Number.MAX_SAFE_INTEGER);
    }
  }
  return Object.keys(metrics).length ? metrics : undefined;
}

function readGenerator(generator: Message, generationIndex: number, indices: number[]): AgyGeneratorStepMetrics | undefined {
  if (generator.values(5).length || generator.values(7).length || new Set(indices).size !== indices.length) return undefined;
  try {
    const metrics = readChatMetrics(generator.child(1));
    if (!metrics) return undefined;
    const tps = modelCallOutputTps(metrics);
    return {
      generationIndex, stepIndices: indices, shared: indices.length > 1, metrics,
      ...(tps !== undefined ? { totalOutputTpsMayIncludeThinking: tps } : {}),
    };
  } catch {
    return undefined;
  }
}

export interface AgyGeneratorMetricsRequest extends AgySnapshotRequest {
  stepIndices?: Iterable<number>;
  toolCallIds?: Iterable<string>;
}

export interface AgyGeneratorMetrics {
  readonly byStep: ReadonlyMap<number, AgyGeneratorStepMetrics>;
  readonly byToolCallId: ReadonlyMap<string, AgyGeneratorStepMetrics>;
}

interface ToolLink {
  planner?: number | null;
  tool?: number | null;
}

type ToolLinks = Map<string, ToolLink | null>;
const idDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NON_TOOL_TYPES = new Set([0, 1, 2, 3, 14, PLANNER_RESPONSE, 17, 23, 27, 90, 101]);

function toolTargets(ids: Iterable<string>): ToolLinks {
  const links: ToolLinks = new Map();
  for (const id of ids) {
    if (typeof id !== 'string' || !id || id.trim() !== id) continue;
    links.set(id, links.has(id) ? null : {});
  }
  return links;
}

function claimToolId(links: ToolLinks, call: Message, role: keyof ToolLink, index: number | null): void {
  const ids = call.values(1);
  for (const bytes of ids) {
    if (!(bytes instanceof Uint8Array)) throw new Error('Invalid AGY tool call ID');
    const link = links.get(idDecoder.decode(bytes));
    if (link) link[role] = ids.length === 1 && link[role] === undefined ? index : null;
  }
}

function indexPlannerCalls(links: ToolLinks, idx: number, payload: Message): void {
  const planners = payload.values(20);
  const valid = planners.length === 1 && payload.number(1) === PLANNER_RESPONSE && payload.number(4) === DONE;
  for (const planner of planners) {
    for (const call of new Message(planner).values(7)) {
      claimToolId(links, new Message(call), 'planner', valid ? idx : null);
    }
  }
}

function indexToolStep(links: ToolLinks, row: Record<string, unknown>): void {
  const { idx, step_type, step_payload, metadata } = row;
  if (!isAgyCount(idx) || !isAgyCount(step_type)) throw new Error('Invalid AGY step');
  if (step_type === PLANNER_RESPONSE && step_payload !== null) indexPlannerCalls(links, idx, new Message(step_payload));
  if (metadata === null) return;
  const calls = new Message(metadata).values(4);
  const valid = calls.length === 1 && !NON_TOOL_TYPES.has(step_type);
  for (const bytes of calls) claimToolId(links, new Message(bytes), 'tool', valid ? idx : null);
}

async function collectToolPairs(db: AgyEstimateDatabase, links: ToolLinks) {
  const pairs = new Map<string, { planner: number; tool: number }>();
  if (!links.size) return pairs;
  const steps = db.prepare(`SELECT idx, step_type, metadata,
    CASE WHEN step_type = 15 THEN step_payload END AS step_payload FROM steps`);
  if (!steps.iterate) return pairs;
  for await (const row of inSlices(steps.iterate())) indexToolStep(links, row);
  for (const [id, link] of links) {
    if (link?.planner != null && link.tool != null && link.planner !== link.tool) {
      pairs.set(id, { planner: link.planner, tool: link.tool });
    }
  }
  return pairs;
}

interface RunningTool {
  tool: number;
  planner: number;
  generation: AgyGeneratorStepMetrics;
}

function eligibleTargets(
  lookup: ReturnType<AgyEstimateDatabase['prepare']>, generation: AgyGeneratorStepMetrics,
  toolPlanners: ReadonlyMap<number, number>, running: RunningTool[],
): Set<number> {
  const eligible = new Set<number>();
  for (const index of generation.stepIndices) {
    const row = lookup.get(index);
    if (row?.idx !== index || row.step_format !== 0) return new Set();
    const planner = toolPlanners.get(index);
    if (planner !== undefined && typeof row.status === 'number' && LINKED_TOOL_STATUSES.has(row.status)) {
      running.push({ tool: index, planner, generation });
    } else if (row.status !== DONE) return new Set();
    if (row.step_type === PLANNER_RESPONSE || planner !== undefined) eligible.add(index);
  }
  return eligible;
}

function discardUnverifiedRuns(matches: Map<number, AgyGeneratorStepMetrics>, running: RunningTool[]): void {
  for (const { tool, planner, generation } of running) {
    if (matches.get(tool) === generation && matches.get(planner) === generation) continue;
    for (const index of generation.stepIndices) {
      if (matches.get(index) === generation) matches.delete(index);
    }
  }
}

function* generationLinks(db: AgyEstimateDatabase) {
  const records = db.prepare('SELECT idx, data FROM gen_metadata');
  if (!records.iterate) return;
  const generationIds = new Set<number>();
  for (const { idx, data } of records.iterate()) {
    if (!isAgyCount(idx) || generationIds.has(idx)) throw new Error('Invalid AGY generation index');
    generationIds.add(idx);
    const generator = new Message(data);
    yield { generator, generationIndex: idx, indices: stepIndices(generator) };
  }
}

const SCAN_SLICE_MS = 4;

async function* inSlices<T>(rows: Iterable<T>) {
  let yieldAt = performance.now() + SCAN_SLICE_MS;
  for (const row of rows) {
    if (performance.now() >= yieldAt) {
      await yieldToEventLoop();
      yieldAt = performance.now() + SCAN_SLICE_MS;
    }
    yield row;
  }
}

async function matchGenerators(db: AgyEstimateDatabase, targets: ReadonlySet<number>, toolPlanners: ReadonlyMap<number, number>) {
  const matches = new Map<number, AgyGeneratorStepMetrics>();
  if (!targets.size) return matches;
  const claimed = new Set<number>();
  const running: RunningTool[] = [];
  const steps = db.prepare(`SELECT idx, step_type, status, step_format FROM steps
    WHERE idx = ? GROUP BY idx HAVING count(*) = 1`);
  for await (const { generator, generationIndex, indices } of inSlices(generationLinks(db))) {
    const candidates = indices.filter(index => targets.has(index));
    if (!candidates.length) continue;
    const generation = readGenerator(generator, generationIndex, indices);
    const eligible = generation && eligibleTargets(steps, generation, toolPlanners, running);
    for (const index of candidates) {
      if (claimed.has(index)) matches.delete(index);
      else if (generation && eligible?.has(index)) matches.set(index, generation);
      claimed.add(index);
    }
  }
  discardUnverifiedRuns(matches, running);
  return matches;
}

async function matchSnapshot(db: AgyEstimateDatabase, requested: ReadonlySet<number>, links: ToolLinks): Promise<AgyGeneratorMetrics> {
  const pairs = await collectToolPairs(db, links);
  const targets = new Set(requested);
  const toolPlanners = new Map<number, number>();
  for (const { planner, tool } of pairs.values()) {
    targets.add(planner);
    targets.add(tool);
    toolPlanners.set(tool, planner);
  }
  const byStep = await matchGenerators(db, targets, toolPlanners);
  const byToolCallId = new Map<string, AgyGeneratorStepMetrics>();
  for (const [id, { planner, tool }] of pairs) {
    const generation = byStep.get(planner);
    if (generation && generation === byStep.get(tool)) byToolCallId.set(id, generation);
  }
  for (const step of byStep.keys()) {
    if (!requested.has(step) || toolPlanners.has(step)) byStep.delete(step);
  }
  return { byStep, byToolCallId };
}

export async function readAgyGeneratorMetrics(
  request: AgyGeneratorMetricsRequest, openReadOnly?: OpenAgyEstimateDatabase,
): Promise<AgyGeneratorMetrics> {
  const empty = { byStep: new Map(), byToolCallId: new Map() };
  const targets = new Set(request.stepIndices);
  const links = toolTargets(request.toolCallIds ?? []);
  if (!targets.size && !links.size) return empty;
  for (const index of targets) if (!isAgyCount(index)) return empty;
  return await readAgySnapshot(request, db => matchSnapshot(db, targets, links), openReadOnly) ?? empty;
}

export async function readAgyGeneratorStepMetrics(
  request: AgyGeneratorStepMetricsRequest, openReadOnly?: OpenAgyEstimateDatabase,
): Promise<ReadonlyMap<number, AgyGeneratorStepMetrics>> {
  return (await readAgyGeneratorMetrics(request, openReadOnly)).byStep;
}
