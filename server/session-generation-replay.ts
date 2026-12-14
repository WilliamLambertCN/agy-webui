import type { ChatBlock, ChatMessage, SessionDeltaPatch } from '../shared/protocol.js';
import type { AcpConnectionIdentity } from './acp-client.js';
import { PlannerStepTargets, usesVerifiedStepIds, verifiedTextStepIndex } from './planner-step-usage.js';
import { matchStoredThoughtMetrics } from './thought-metrics-match.js';
import { hashPlannerBlockText, type StoredPlannerStepMetric, type StoredToolMetric, type StoredTurnMetric } from './turn-metrics-store.js';

function uniqueBy<T, K>(items: T[], key: (item: T) => K): Map<K, T | undefined> {
  const result = new Map<K, T | undefined>();
  for (const item of items) {
    const id = key(item);
    result.set(id, result.has(id) ? undefined : item);
  }
  return result;
}

function canReplayMetrics(turn: StoredTurnMetric): boolean {
  return turn.status === 'completed' && !turn.steeringPrompts?.length;
}

export class SessionGenerationReplay {
  readonly targets = new PlannerStepTargets();
  private readonly tools = new Map<string, string | null>();
  private invalid = false;
  private savedSteps?: Map<number, { turn: StoredTurnMetric; step: StoredPlannerStepMetric } | undefined>;

  constructor(
    private readonly source?: AcpConnectionIdentity,
    private readonly cache?: { sessionId: string; turns: StoredTurnMetric[] },
  ) {}

  startsNewTextStep(source: AcpConnectionIdentity | undefined, last: ChatBlock | undefined, update: Record<string, unknown>): boolean {
    if (last?.kind !== 'text' || !this.cache || !this.accepts(source)) return false;
    const next = verifiedTextStepIndex(source, update);
    if (next === undefined) return false;
    const previous = this.targets.uniqueIndexBefore(last, next);
    if (previous === undefined) return false;
    this.savedSteps ??= uniqueBy(
      this.cache.turns.flatMap(turn => (turn.plannerSteps ?? []).map(step => ({ turn, step }))), entry => entry.step.stepIndex,
    );
    const prior = this.savedSteps.get(previous);
    if (!prior || prior.turn !== this.savedSteps.get(next)?.turn) return false;
    if (!canReplayMetrics(prior.turn)) return false;
    return prior.step.blockHash === hashPlannerBlockText(this.cache.sessionId, last.text);
  }

  observe(source: AcpConnectionIdentity | undefined, update: Record<string, unknown>, patches: SessionDeltaPatch[]): void {
    if (source !== this.source) this.invalid = true;
    for (const patch of patches) {
      if (patch.kind !== 'tool_upsert') continue;
      const id = patch.tool.toolCallId;
      const previous = this.tools.get(id);
      const duplicate = previous !== undefined && (previous !== patch.messageId || update.sessionUpdate === 'tool_call');
      this.tools.set(id, duplicate || update.toolCallId !== id ? null : patch.messageId);
    }
  }

  accepts(source?: AcpConnectionIdentity): boolean {
    return !this.invalid && this.source === source && usesVerifiedStepIds(source) && source.processPerSession === false;
  }

  restore(sessionId: string, turns: StoredTurnMetric[], replies: (turn: StoredTurnMetric) => ChatMessage[]): void {
    const steps = uniqueBy(turns.flatMap(turn => turn.plannerSteps ?? []), step => step.stepIndex);
    const tools = uniqueBy(turns.flatMap(turn => turn.tools ?? []), tool => tool.toolCallId);
    const text = this.indexText(sessionId, steps);
    for (const turn of turns) {
      if (!canReplayMetrics(turn)) continue;
      const messages = replies(turn);
      const blocks = messages.flatMap(message => message.blocks);
      this.restoreThoughts(sessionId, turn, blocks);
      for (const step of turn.plannerSteps ?? []) {
        const block = text.get(step);
        if (block && blocks.includes(block)) block.stepUsage = { ...step.usage };
      }
      this.restoreTools(messages, turn.tools ?? [], tools);
    }
  }

  private restoreThoughts(sessionId: string, turn: StoredTurnMetric, blocks: ChatBlock[]): void {
    const thoughts = blocks.filter(block => block.kind === 'thought');
    const matched = matchStoredThoughtMetrics(sessionId, turn.thoughtBlocks ?? [], thoughts);
    for (const [block, modelCall] of matched) block.modelCall = modelCall;
  }

  private restoreTools(
    messages: ChatMessage[], stored: StoredToolMetric[], unique: Map<string, StoredToolMetric | undefined>,
  ): void {
    const ids = new Set(messages.map(message => message.id));
    const blocks = messages.flatMap(message => message.blocks).filter(block => block.kind === 'tool');
    const targets = uniqueBy(blocks, block => block.tool.toolCallId);
    for (const tool of stored) {
      if (!tool.modelCall || unique.get(tool.toolCallId) !== tool) continue;
      const messageId = this.tools.get(tool.toolCallId);
      if (!messageId || !ids.has(messageId)) continue;
      const block = targets.get(tool.toolCallId);
      if (block) block.tool.modelCall = tool.modelCall;
    }
  }

  private indexText(sessionId: string, steps: Map<number, StoredPlannerStepMetric | undefined>) {
    const result = new Map<StoredPlannerStepMetric, Extract<ChatBlock, { kind: 'text' }>>();
    for (const [index, { block }] of this.targets.uniqueTargets()) {
      const step = steps.get(index);
      if (!step || step.blockHash !== hashPlannerBlockText(sessionId, block.text)) continue;
      result.set(step, block);
    }
    return result;
  }
}
