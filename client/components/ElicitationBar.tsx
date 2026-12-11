import React, { useMemo, useState } from 'react';
import { Check, CheckSquare, Circle, HelpCircle, Send, Square, X } from 'lucide-react';
import type {
  ElicitationChoice,
  ElicitationPropertySchema,
  PendingElicitation,
} from '@shared/protocol';
import { buildElicitationContent } from '../lib/elicitation';

interface ElicitationBarProps {
  currentSessionId: string | null;
  allElicitations: PendingElicitation[];
  onRespond: (
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ) => void;
  onJumpToSession?: (sessionId: string) => void;
}

export function ElicitationBar({
  currentSessionId,
  allElicitations,
  onRespond,
  onJumpToSession,
}: ElicitationBarProps) {
  if (allElicitations.length === 0) return null;

  const currentItems = allElicitations.filter((e) => e.sessionId === currentSessionId);
  const otherItems = allElicitations.filter((e) => e.sessionId !== currentSessionId);

  return (
    <div className="agy-slide-up flex min-h-0 max-h-[82%] shrink flex-col gap-2 overflow-y-auto border-t border-indigo-500/30 bg-indigo-500/8 px-3 py-2 sm:px-6 sm:py-2.5">
      {onJumpToSession && otherItems.length > 0 && (
        <div className="mx-auto flex w-full max-w-4xl shrink-0 items-center justify-between gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-3 py-2 text-xs text-indigo-800 dark:text-indigo-200">
          <div className="flex items-center gap-2">
            <HelpCircle className="h-4 w-4 shrink-0 text-indigo-500" />
            <span>另有 {otherItems.length} 个后台会话正在等待你回答问题</span>
          </div>
          <button
            type="button"
            onClick={() => onJumpToSession(otherItems[0].sessionId)}
            className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            跳转回答
          </button>
        </div>
      )}

      {currentItems.map((item) => (
        <ElicitationFormCard key={item.requestId} item={item} onRespond={onRespond} />
      ))}
    </div>
  );
}

interface FieldGroup {
  key: string;
  schema: ElicitationPropertySchema;
  otherKey?: string;
  otherSchema?: ElicitationPropertySchema;
  required: boolean;
}

function getSingleChoices(schema: ElicitationPropertySchema): ElicitationChoice[] {
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return schema.oneOf;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => ({ const: String(v), title: String(v) }));
  }
  return [];
}

function getMultiChoices(schema: ElicitationPropertySchema): ElicitationChoice[] {
  const items = schema.items;
  if (!items) return [];
  if (Array.isArray(items.anyOf) && items.anyOf.length > 0) return items.anyOf;
  if (Array.isArray(items.oneOf) && items.oneOf.length > 0) return items.oneOf;
  if (Array.isArray(items.enum) && items.enum.length > 0) {
    return items.enum.map((v) => ({ const: String(v), title: String(v) }));
  }
  return [];
}

function ElicitationFormCard({
  item,
  onRespond,
}: {
  item: PendingElicitation;
  onRespond: ElicitationBarProps['onRespond'];
}) {
  const groups = useMemo<FieldGroup[]>(() => {
    const props = item.requestedSchema?.properties || {};
    const requiredSet = new Set(item.requestedSchema?.required || []);
    const keys = Object.keys(props);
    const consumed = new Set<string>();
    const out: FieldGroup[] = [];

    for (const key of keys) {
      if (consumed.has(key)) continue;
      const schema = props[key];
      const potentialOther = `${key}_other`;
      const hasOther =
        potentialOther in props &&
        props[potentialOther]?.type === 'string' &&
        (getSingleChoices(schema).length > 0 || getMultiChoices(schema).length > 0);

      if (hasOther) consumed.add(potentialOther);
      out.push({
        key,
        schema,
        otherKey: hasOther ? potentialOther : undefined,
        otherSchema: hasOther ? props[potentialOther] : undefined,
        required: requiredSet.has(key),
      });
    }
    return out;
  }, [item.requestedSchema]);

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    const props = item.requestedSchema?.properties || {};
    for (const [k, s] of Object.entries(props)) {
      if (s.default !== undefined) init[k] = s.default;
      else if (s.type === 'array') init[k] = [];
      else if (s.type === 'boolean') init[k] = false;
    }
    return init;
  });

  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = buildElicitationContent(item.requestedSchema, values);
    if (!res.ok) {
      setValidationError(res.error);
      return;
    }
    setValidationError(null);
    onRespond(item.sessionId, item.requestId, 'accept', res.content);
  };

  const toggleMulti = (key: string, choiceConst: string) => {
    setValues((prev) => {
      const curr = Array.isArray(prev[key]) ? (prev[key] as string[]) : [];
      const next = curr.includes(choiceConst)
        ? curr.filter((v) => v !== choiceConst)
        : [...curr, choiceConst];
      return { ...prev, [key]: next };
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="mx-auto flex min-h-0 max-h-full w-full max-w-4xl shrink flex-col overflow-hidden rounded-2xl border border-indigo-500/40 bg-white shadow-xl dark:bg-slate-900"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-4 py-3 dark:border-slate-800/80">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-500">
            <HelpCircle className="h-4 w-4" />
          </div>
          <div>
            <div className="text-xs font-semibold text-indigo-600 dark:text-indigo-300">
              Agent 交互提问
            </div>
            {item.message && (
              <div className="text-[11px] text-slate-500 dark:text-slate-400">{item.message}</div>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={() => onRespond(item.sessionId, item.requestId, 'cancel')}
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          title="取消"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {item.url && /^https?:\/\//i.test(item.url) && (
          <div className="space-y-2 rounded-xl border border-indigo-500/30 bg-indigo-500/8 p-3 text-xs">
            <div className="font-medium text-indigo-700 dark:text-indigo-200">
              请在浏览器中打开以下外部链接完成确认：
            </div>
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block break-all font-mono text-[11px] text-sky-600 underline hover:text-sky-500 dark:text-sky-300"
            >
              {item.url}
            </a>
          </div>
        )}

        {groups.map((g, qIdx) => {
          const singleChoices = g.schema.type === 'string' ? getSingleChoices(g.schema) : [];
          const multiChoices = g.schema.type === 'array' ? getMultiChoices(g.schema) : [];

          return (
            <div
              key={g.key}
              className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex items-baseline gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                <span className="font-mono text-indigo-500">Q{qIdx + 1}.</span>
                <span>{g.schema.title || g.key}</span>
                {multiChoices.length > 0 && (
                  <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-300">
                    多选
                  </span>
                )}
                {g.required && <span className="text-rose-500">*</span>}
              </div>

              {g.schema.description && (
                <div className="text-[11px] text-slate-500 dark:text-slate-400">{g.schema.description}</div>
              )}

              {/* Single-select radio cards */}
              {singleChoices.length > 0 && (
                <div className="space-y-1.5">
                  {singleChoices.map((choice) => {
                    const selected = values[g.key] === choice.const;
                    return (
                      <button
                        key={choice.const}
                        type="button"
                        onClick={() =>
                          setValues((prev) => ({
                            ...prev,
                            [g.key]: selected ? '' : choice.const,
                          }))
                        }
                        className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition ${
                          selected
                            ? 'border-indigo-500 bg-indigo-600/12 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-500/20 dark:text-indigo-100'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-400/50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200'
                        }`}
                      >
                        {selected ? (
                          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        ) : (
                          <Circle className="h-4 w-4 shrink-0 text-slate-400" />
                        )}
                        <span className="flex-1 leading-snug">{choice.title || choice.const}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Multi-select checkbox cards */}
              {multiChoices.length > 0 && (
                <div className="space-y-1.5">
                  {multiChoices.map((choice) => {
                    const arr = Array.isArray(values[g.key]) ? (values[g.key] as string[]) : [];
                    const selected = arr.includes(choice.const);
                    return (
                      <button
                        key={choice.const}
                        type="button"
                        onClick={() => toggleMulti(g.key, choice.const)}
                        className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition ${
                          selected
                            ? 'border-indigo-500 bg-indigo-600/12 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-500/20 dark:text-indigo-100'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-400/50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200'
                        }`}
                      >
                        {selected ? (
                          <CheckSquare className="h-4 w-4 shrink-0 text-indigo-500" />
                        ) : (
                          <Square className="h-4 w-4 shrink-0 text-slate-400" />
                        )}
                        <span className="flex-1 leading-snug">{choice.title || choice.const}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Paired free-text "Other" input */}
              {g.otherKey && (
                <input
                  type="text"
                  value={typeof values[g.otherKey] === 'string' ? (values[g.otherKey] as string) : ''}
                  onChange={(e) => setValues((prev) => ({ ...prev, [g.otherKey!]: e.target.value }))}
                  placeholder="其他 / 自定义补充说明（可选）..."
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
                />
              )}

              {/* Plain boolean / number / string fields */}
              {singleChoices.length === 0 && multiChoices.length === 0 && g.schema.type === 'boolean' && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={Boolean(values[g.key])}
                    onChange={(e) => setValues((prev) => ({ ...prev, [g.key]: e.target.checked }))}
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                  />
                  <span>是 / 启用</span>
                </label>
              )}

              {singleChoices.length === 0 &&
                multiChoices.length === 0 &&
                (g.schema.type === 'number' || g.schema.type === 'integer') && (
                  <input
                    type="number"
                    min={g.schema.minimum}
                    max={g.schema.maximum}
                    step={g.schema.type === 'integer' ? 1 : 'any'}
                    value={values[g.key] !== undefined ? String(values[g.key]) : ''}
                    onChange={(e) => setValues((prev) => ({ ...prev, [g.key]: e.target.value }))}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
                  />
                )}

              {singleChoices.length === 0 &&
                multiChoices.length === 0 &&
                g.schema.type === 'string' && (
                  <input
                    type="text"
                    value={typeof values[g.key] === 'string' ? (values[g.key] as string) : ''}
                    onChange={(e) => setValues((prev) => ({ ...prev, [g.key]: e.target.value }))}
                    placeholder="请输入回答..."
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
                  />
                )}
            </div>
          );
        })}
      </div>

      {validationError && (
        <div className="mx-4 mt-2 shrink-0 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
          {validationError}
        </div>
      )}

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-100 bg-white px-4 py-3 dark:border-slate-800/80 dark:bg-slate-900">
        <button
          type="submit"
          className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500"
        >
          <Send className="h-3.5 w-3.5" />
          提交回答
        </button>
        <button
          type="button"
          onClick={() => onRespond(item.sessionId, item.requestId, 'decline')}
          className="rounded-xl border border-slate-300 px-3 py-2 text-xs font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          跳过 / 拒绝
        </button>
        <button
          type="button"
          onClick={() => onRespond(item.sessionId, item.requestId, 'cancel')}
          className="rounded-xl px-2.5 py-2 text-xs text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
        >
          取消
        </button>
      </div>
    </form>
  );
}
