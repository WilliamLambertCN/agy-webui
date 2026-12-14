const DURATION_KEYS = ['ttftMs', 'streamingDurationMs'] as const;
const COUNT_KEYS = [
  'inputTokens', 'outputTokens', 'responseOutputTokens', 'thinkingOutputTokens', 'cacheReadTokens', 'cacheWriteTokens',
] as const;

type MetricKey = (typeof DURATION_KEYS)[number] | (typeof COUNT_KEYS)[number];
export type ModelCallHistoryMetrics = Readonly<Partial<Record<MetricKey, number>>>;

export interface ModelCallStepMetric {
  readonly metrics: ModelCallHistoryMetrics;
  readonly shared: boolean;
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function sanitizeModelCallHistoryMetrics(input: unknown): ModelCallHistoryMetrics {
  const metrics: Partial<Record<MetricKey, number>> = {};
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return metrics;
  const source = input as Record<string, unknown>;
  for (const key of DURATION_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (isDuration(value)) metrics[key] = value;
  }
  for (const key of COUNT_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (isCount(value)) metrics[key] = value;
  }
  return metrics;
}

export function modelCallOutputTps({ outputTokens, streamingDurationMs }: ModelCallHistoryMetrics): number | undefined {
  if (!isCount(outputTokens) || !isDuration(streamingDurationMs) || streamingDurationMs === 0) return undefined;
  const tps = (outputTokens * 1_000) / streamingDurationMs;
  return Number.isFinite(tps) ? tps : undefined;
}
