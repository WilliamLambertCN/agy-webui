import type { ElicitationPropertySchema } from '@shared/protocol';

export interface ElicitationSchemaObject {
  type: 'object';
  properties: Record<string, ElicitationPropertySchema>;
  required?: string[];
}

export type ElicitationBuildResult =
  | { ok: true; content: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validates and converts raw form state into typed ACP elicitation response content.
 * Ensures numeric/integer fields serialize as numbers (not strings) and enforces required/min/max constraints.
 */
export function buildElicitationContent(
  schema: ElicitationSchemaObject | undefined,
  values: Record<string, unknown>
): ElicitationBuildResult {
  const content: Record<string, unknown> = {};
  const props = schema?.properties || {};
  const requiredSet = new Set(schema?.required || []);

  for (const [k, s] of Object.entries(props)) {
    const val = values[k];
    if (val === undefined || val === null) continue;

    if (s.type === 'number' || s.type === 'integer') {
      const strVal = typeof val === 'string' ? val.trim() : String(val);
      if (strVal === '') continue;
      const n = Number(strVal);
      if (!Number.isFinite(n)) {
        return { ok: false, error: `「${s.title || k}」必须是有效数字` };
      }
      const finalNum = s.type === 'integer' ? Math.trunc(n) : n;
      if (typeof s.minimum === 'number' && finalNum < s.minimum) {
        return { ok: false, error: `「${s.title || k}」不能小于 ${s.minimum}` };
      }
      if (typeof s.maximum === 'number' && finalNum > s.maximum) {
        return { ok: false, error: `「${s.title || k}」不能大于 ${s.maximum}` };
      }
      content[k] = finalNum;
    } else if (typeof val === 'string') {
      if (val.trim() !== '') content[k] = val.trim();
    } else if (Array.isArray(val)) {
      if (val.length > 0) content[k] = val;
    } else {
      content[k] = val;
    }
  }

  for (const reqKey of requiredSet) {
    const hasPrimary = content[reqKey] !== undefined;
    const otherKey = `${reqKey}_other`;
    const hasPairedOther = otherKey in props && content[otherKey] !== undefined;
    if (!hasPrimary && !hasPairedOther) {
      const label = props[reqKey]?.title || reqKey;
      return { ok: false, error: `请先完成必填项：「${label}」` };
    }
  }

  return { ok: true, content };
}
