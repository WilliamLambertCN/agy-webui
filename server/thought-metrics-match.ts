import type { ModelCallStepMetric } from '../shared/model-call-history.js';
import { hashPlannerBlockText } from './turn-metrics-store.js';

interface StoredThoughtGeneration {
  blockHash?: string;
  modelCall?: ModelCallStepMetric;
}

export function matchStoredThoughtMetrics<T extends { text: string }>(
  sessionId: string, stored: readonly StoredThoughtGeneration[], blocks: readonly T[],
): Map<T, ModelCallStepMetric> {
  const targets = new Map<string, T | null>();
  for (const block of blocks) {
    const hash = hashPlannerBlockText(sessionId, block.text);
    targets.set(hash, targets.has(hash) ? null : block);
  }
  const records = new Map<string, ModelCallStepMetric | null>();
  for (const { blockHash, modelCall } of stored) {
    if (!blockHash || !modelCall) continue;
    records.set(blockHash, records.has(blockHash) ? null : modelCall);
  }
  const matches = new Map<T, ModelCallStepMetric>();
  for (const [hash, block] of targets) {
    const modelCall = records.get(hash);
    if (block && modelCall) matches.set(block, modelCall);
  }
  return matches;
}
