import type { ModelCallStepMetric } from '../shared/model-call-history.js';
import type { AgyGeneratorStepMetrics } from './agy-generator-step-metrics.js';

export interface GenerationTarget<T> {
  target: T;
  kind: 'text' | 'tool' | 'thought';
  generation: AgyGeneratorStepMetrics;
}

const DISPLAY_PRIORITY = { text: 0, tool: 1, thought: 2 } as const;

export function assignGenerationMetrics<T>(candidates: Iterable<GenerationTarget<T>>): Map<T, ModelCallStepMetric> {
  const selected = new Map<number, GenerationTarget<T>>();
  for (const candidate of candidates) {
    const id = candidate.generation.generationIndex;
    const previous = selected.get(id);
    if (!previous || DISPLAY_PRIORITY[candidate.kind] < DISPLAY_PRIORITY[previous.kind]) selected.set(id, candidate);
  }
  return new Map([...selected.values()].map(({ target, generation }) => [
    target,
    { metrics: generation.metrics, shared: generation.shared },
  ]));
}
