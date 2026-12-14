import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ModelCallStepMetric } from '../shared/model-call-history.js';
import type { AssistantStepUsage, ChatBlock, ChatMessage, SessionDeltaPatch } from '../shared/protocol.js';
import type { AcpConnectionIdentity } from './acp-client.js';
import { readAgyGeneratorMetrics, type AgyGeneratorMetrics, type AgyGeneratorStepMetrics } from './agy-generator-step-metrics.js';
import { assignGenerationMetrics, type GenerationTarget } from './generation-metrics-assignments.js';
import { GenerationMetricsScheduler } from './generation-metrics-scheduler.js';
import {
  ChildPlannerSteps, PlannerStepObservation, PlannerThoughtStepObservation, verifiedTextStepIndex, type MatchedPlannerStepUsage,
} from './planner-step-usage.js';

type MetricBlock = Extract<ChatBlock, { kind: 'text' | 'thought' | 'tool' }>;
type ToolBlock = Extract<ChatBlock, { kind: 'tool' }>;
type Target = { messageId: string; block: MetricBlock };
type Placement = Target & { usage?: AssistantStepUsage; modelCall?: ModelCallStepMetric };

interface Options {
  root: string;
  sessionId: string;
  source: AcpConnectionIdentity;
  isCurrent: () => boolean;
  emit: (patch: SessionDeltaPatch) => void;
  read?: typeof readAgyGeneratorMetrics;
}

function applyPlacement({ messageId, block, usage, modelCall }: Placement): SessionDeltaPatch {
  if (block.kind === 'tool') {
    block.tool = { ...block.tool };
    if (modelCall) block.tool.modelCall = modelCall;
    else delete block.tool.modelCall;
    return { kind: 'tool_upsert', messageId, tool: block.tool };
  }
  const blockId = block.id;
  if (block.kind === 'thought') {
    if (modelCall) block.modelCall = modelCall;
    else delete block.modelCall;
    return { kind: 'message_meta_update', messageId, blockMeta: { blockId, modelCall: modelCall ?? null } };
  }
  if (usage) block.stepUsage = usage;
  else delete block.stepUsage;
  return { kind: 'message_meta_update', messageId, blockMeta: { blockId, stepUsage: usage ?? {} } };
}

function placements(
  candidates: GenerationTarget<Target>[], texts: MatchedPlannerStepUsage[], final: boolean,
): Map<MetricBlock, Placement> {
  const next = new Map<MetricBlock, Placement>();
  const selected = assignGenerationMetrics(candidates);
  for (const [target, modelCall] of selected) {
    if (target.block.kind !== 'text') next.set(target.block, { ...target, modelCall });
  }
  for (const text of texts) {
    const modelCall = selected.get(text);
    if (!modelCall && !(final && Object.keys(text.usage).length)) continue;
    const usage = modelCall ? { ...text.usage, modelCall } : text.usage;
    next.set(text.block, { ...text, usage });
  }
  return next;
}

export class TurnGenerationMetrics {
  readonly source: AcpConnectionIdentity;
  readonly ready: Promise<number | undefined>;
  verifiedSteps: MatchedPlannerStepUsage[] = [];
  private readonly planner: ChildPlannerSteps | { texts: PlannerStepObservation; thoughts: PlannerThoughtStepObservation };
  private loadingChild = false;
  private readonly scheduler = new GenerationMetricsScheduler(() => this.collect(), () => this.abort());
  private readonly tools = new Map<string, { messageId: string; block: ToolBlock } | null>();
  private readonly displayed = new Map<MetricBlock, Placement>();
  private highWater?: number;
  private previousBlock?: MetricBlock;
  private previousStep?: unknown;
  private revision = 0;
  private final = false;
  private stopped = false;
  private retryToolRead = false;

  constructor(private readonly options: Options, scope: 'turn' | 'child' = 'turn') {
    const { root, sessionId, source } = options;
    this.source = source;
    if (scope === 'child') {
      this.planner = new ChildPlannerSteps();
      this.loadingChild = true;
      this.highWater = -1;
      this.ready = Promise.resolve(-1);
      return;
    }
    const texts = new PlannerStepObservation(root, sessionId, source);
    const thoughts = new PlannerThoughtStepObservation(root, sessionId, source);
    this.planner = { texts, thoughts };
    this.ready = Promise.all([texts.ready, thoughts.startCollecting()]).then(([water]) => water);
  }

  start(highWater: number): void {
    this.highWater = highWater;
    if (!(this.planner instanceof ChildPlannerSteps)) this.planner.texts.startCollecting();
  }

  async childLoaded(): Promise<void> {
    this.loadingChild = false;
    this.schedule();
    await this.scheduler.flush();
  }

  schedule(): void {
    if (!this.loadingChild) this.scheduler.schedule();
  }

  observe(message: ChatMessage | undefined, update: Record<string, unknown>, patch: SessionDeltaPatch): void {
    if (this.stopped || this.highWater === undefined || !this.current()) return;
    if (patch.kind === 'usage_update') this.schedule();
    if (patch.kind !== 'block_text_delta' && patch.kind !== 'tool_upsert') return;
    if (message?.role !== 'assistant' || message.id !== patch.messageId) return;
    if (patch.kind === 'tool_upsert') this.observeTool(message, update, patch.tool);
    else this.observeChunk(message, update, patch.blockId);
  }

  private observeTool(message: ChatMessage, update: Record<string, unknown>, tool: ToolBlock['tool']): void {
    this.schedule();
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id || id !== tool.toolCallId || id.trim() !== id) return;
    const block = message.blocks.find((item): item is ToolBlock => item.kind === 'tool' && item.tool === tool);
    if (!block) return;
    const previous = this.tools.get(id);
    if (previous === undefined) {
      this.tools.set(id, { messageId: message.id, block });
      this.retryToolRead = true;
    } else if (update.sessionUpdate === 'tool_call' || previous?.block !== block) {
      this.tools.set(id, null);
      this.clear(block);
    }
    if (this.planner instanceof ChildPlannerSteps) this.retryToolRead = true;
    this.revision++;
  }

  private observeChunk(message: ChatMessage, update: Record<string, unknown>, blockId: string): void {
    const block = message.blocks.at(-1);
    if (block?.id !== blockId || (block.kind !== 'text' && block.kind !== 'thought')) return;
    if (this.planner instanceof ChildPlannerSteps) this.planner.record(message.id, block, update);
    else if (block.kind === 'thought') this.planner.thoughts.record(this.options, message.id, block, update);
    else {
      const content = update.content as { type?: string } | undefined;
      this.planner.texts.record(message.id, block, content?.type === 'text' ? update.messageId : undefined);
    }
    this.clear(block);
    const step = block.kind === 'text' ? verifiedTextStepIndex(this.source, update) : update.messageId;
    if (block !== this.previousBlock || step !== this.previousStep) this.schedule();
    this.previousBlock = block;
    this.previousStep = step;
    this.revision++;
  }

  startsNewTextStep(last: ChatBlock | undefined, update: Record<string, unknown>): boolean {
    if (last?.kind !== 'text' || last !== this.previousBlock || this.previousStep === undefined) return false;
    const next = verifiedTextStepIndex(this.source, update);
    return next !== undefined && next !== this.previousStep && this.current();
  }

  current(): boolean {
    if (this.stopped) return false;
    if (this.options.isCurrent()) return true;
    this.abort();
    return false;
  }

  private matchSteps() {
    if (this.planner instanceof ChildPlannerSteps) return this.planner.match(this.options.root, this.options.sessionId);
    return Promise.all([this.planner.texts.match(true), this.planner.thoughts.match(this.options)]);
  }

  private async collect(): Promise<void> {
    if (!this.current()) return;
    const revision = this.revision;
    const [texts, thoughts] = await this.matchSteps();
    if (!this.current() || revision !== this.revision) return;
    const steps = [...texts, ...thoughts];
    const stepIndices = new Set(steps.map(step => step.stepIndex));
    const toolCallIds = [...this.tools.keys()].filter(id => this.tools.get(id));
    const native = await this.read(stepIndices, toolCallIds);
    if (!this.current() || revision !== this.revision) return;
    const candidates: GenerationTarget<Target>[] = [];
    for (const step of steps) this.candidate(candidates, step, native.byStep.get(step.stepIndex));
    for (const id of toolCallIds) this.candidate(candidates, this.tools.get(id)!, native.byToolCallId.get(id));
    this.reconcile(placements(candidates, texts, this.final));
    if (this.final) this.verifiedSteps = texts;
    else if (this.retryToolRead) this.retryMissingTools(toolCallIds, native);
  }

  private retryMissingTools(ids: string[], native: AgyGeneratorMetrics): void {
    this.retryToolRead = false;
    if (ids.some(id => !native.byToolCallId.has(id))) this.scheduler.schedule();
  }

  private async read(stepIndices: Set<number>, toolCallIds: string[]): Promise<AgyGeneratorMetrics> {
    const { read = readAgyGeneratorMetrics, root, sessionId, source } = this.options;
    const conversationsDir = path.join(path.dirname(root), 'conversations');
    if (!stepIndices.size && !toolCallIds.length) return { byStep: new Map(), byToolCallId: new Map() };
    return read({ source, sessionId, conversationsDir, stepIndices, toolCallIds });
  }

  private candidate(candidates: GenerationTarget<Target>[], target: Target, generation?: AgyGeneratorStepMetrics): void {
    if (generation && generation.stepIndices.every(index => index > this.highWater!)) {
      candidates.push({ target, kind: target.block.kind, generation });
    }
  }

  private clear(block: MetricBlock): void {
    const old = this.displayed.get(block);
    if (!old) return;
    this.displayed.delete(block);
    this.options.emit(applyPlacement({ block, messageId: old.messageId }));
  }

  private reconcile(next: Map<MetricBlock, Placement>): void {
    for (const [block, old] of this.displayed) {
      const placement = next.get(block);
      if (!placement) this.clear(block);
      else if (old.usage?.modelCall && !placement.usage?.modelCall) this.publish(placement);
    }
    for (const placement of next.values()) this.publish(placement);
  }

  private publish(placement: Placement): void {
    const old = this.displayed.get(placement.block);
    if (old && isDeepStrictEqual(old.usage, placement.usage) && isDeepStrictEqual(old.modelCall, placement.modelCall)) return;
    this.displayed.set(placement.block, placement);
    this.options.emit(applyPlacement(placement));
  }

  abort(): void {
    this.stopped = true;
    this.scheduler.dispose();
    this.verifiedSteps = [];
    for (const block of this.displayed.keys()) this.clear(block);
  }

  async finish(): Promise<void> {
    if (this.highWater === undefined || !this.current()) return;
    this.final = true;
    this.revision++;
    this.scheduler.schedule();
    await this.scheduler.flush();
    this.scheduler.dispose();
    this.stopped = true;
  }
}
