import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCode2,
  Gauge,
  Loader2,
  Palette,
  RotateCcw,
  Save,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type {
  ApprovalModeOption,
  ConfigResponse,
  EditableConfigPayload,
  ThinkingLevelOption,
  ToolPermissionOption,
  VerbosityOption,
} from '@shared/protocol';
import { api } from '../lib/api';
import { formatTokens } from '../lib/format';

interface ConfigSettingsTabProps {
  configData: ConfigResponse;
  onSaved: (next: ConfigResponse) => void;
  onOpenThemePicker?: () => void;
}

interface DraftState {
  model: string;
  thoughtLevel: ThinkingLevelOption;
  approvalMode: ApprovalModeOption;
  toolPermission: ToolPermissionOption;
  verbosity: VerbosityOption;
  allowNonWorkspaceAccess: boolean;
  useG1Credits: boolean;
  enableTerminalSandbox: boolean;
  defaultContextLimit: number | null;
  modelContextLimits: Record<string, number>;
  autoCompact: boolean;
}

const THOUGHT_OPTIONS: Array<{ value: ThinkingLevelOption; label: string; hint: string }> = [
  { value: 'low', label: 'Low', hint: '低' },
  { value: 'medium', label: 'Medium', hint: '中' },
  { value: 'high', label: 'High', hint: '高' },
  { value: 'xhigh', label: 'XHigh', hint: '极高' },
];

const APPROVAL_OPTIONS: Array<{ value: ApprovalModeOption; label: string; desc: string }> = [
  { value: 'default', label: 'Default', desc: '按规则询问审批' },
  { value: 'auto-edit', label: 'Accept edits', desc: '工作区改文件免问' },
  { value: 'auto', label: 'Auto', desc: '安全命令免问(ACP)' },
  { value: 'plan', label: 'Plan', desc: '先分析规划再执行' },
];

const TOOL_PERM_OPTIONS: Array<{ value: ToolPermissionOption; label: string }> = [
  { value: 'request-review', label: '询问审核' },
  { value: 'proceed-in-sandbox', label: '沙盒内免问' },
  { value: 'always-proceed', label: '⚡ Turbo (全部免批)' },
  { value: 'strict', label: '严格逐项' },
];

const VERBOSITY_OPTIONS: Array<{ value: VerbosityOption; label: string }> = [
  { value: 'low', label: '精简 Low' },
  { value: 'medium', label: '标准 Medium' },
  { value: 'high', label: '完整 High' },
];

const CONTEXT_PRESETS: Array<{ value: number | null; label: string }> = [
  { value: null, label: '跟随默认' },
  { value: 128_000, label: '128K' },
  { value: 200_000, label: '200K' },
  { value: 256_000, label: '256K' },
  { value: 512_000, label: '512K' },
  { value: 1_000_000, label: '1M' },
];

const MIN_CONTEXT_TOKENS = 4096;
const MAX_CONTEXT_TOKENS = 10_000_000;

function toDraftState(data: ConfigResponse): DraftState {
  const e = data.effective;
  return {
    model: e.model,
    thoughtLevel: e.thoughtLevel,
    approvalMode: e.approvalMode,
    toolPermission: e.toolPermission,
    verbosity: e.verbosity,
    allowNonWorkspaceAccess: e.allowNonWorkspaceAccess,
    useG1Credits: e.useG1Credits,
    enableTerminalSandbox: e.enableTerminalSandbox,
    defaultContextLimit: e.defaultContextLimit,
    modelContextLimits: { ...e.modelContextLimits },
    autoCompact: e.autoCompact !== false,
  };
}

function normalizeModelKey(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  if (/gpt-oss/i.test(trimmed)) return trimmed.toLowerCase();
  return trimmed
    .replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '')
    .replace(/-(low|medium|high|xhigh|max)$/i, '')
    .trim()
    .toLowerCase();
}

function sameDraft(a: DraftState, b: DraftState): boolean {
  if (
    a.model !== b.model ||
    a.thoughtLevel !== b.thoughtLevel ||
    a.approvalMode !== b.approvalMode ||
    a.toolPermission !== b.toolPermission ||
    a.verbosity !== b.verbosity ||
    a.allowNonWorkspaceAccess !== b.allowNonWorkspaceAccess ||
    a.useG1Credits !== b.useG1Credits ||
    a.enableTerminalSandbox !== b.enableTerminalSandbox ||
    a.defaultContextLimit !== b.defaultContextLimit ||
    a.autoCompact !== b.autoCompact
  ) {
    return false;
  }
  const aKeys = Object.keys(a.modelContextLimits).sort();
  const bKeys = Object.keys(b.modelContextLimits).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k, i) => k === bKeys[i] && a.modelContextLimits[k] === b.modelContextLimits[k]);
}

function SegmentedPillBar<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: Array<{ value: T; label: string; hint?: string }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="flex flex-wrap gap-1 rounded-xl border border-slate-200/80 bg-slate-100/80 p-1 dark:border-white/10 dark:bg-black/25"
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={`flex-1 basis-0 min-w-[72px] rounded-lg px-2.5 py-1.5 text-center text-xs font-medium transition ${
              active
                ? 'bg-[var(--okw-accent,#4f46e5)] text-[var(--okw-accent-ink,#ffffff)] shadow-xs'
                : 'text-slate-600 hover:bg-white/70 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white'
            }`}
          >
            <span>{opt.label}</span>
            {opt.hint && (
              <span className={`ml-1 text-[10px] ${active ? 'opacity-85' : 'opacity-60'}`}>{opt.hint}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ConfigSettingsTab({ configData, onSaved, onOpenThemePicker }: ConfigSettingsTabProps) {
  const [draft, setDraft] = useState<DraftState>(() => toDraftState(configData));
  const [modelFilter, setModelFilter] = useState('');
  const [contextScope, setContextScope] = useState<'model' | 'global'>('model');
  const [customTokensInput, setCustomTokensInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);

  const baseline = useMemo(() => toDraftState(configData), [configData]);
  const isDirty = useMemo(() => !sameDraft(draft, baseline), [draft, baseline]);

  useEffect(() => {
    setDraft(toDraftState(configData));
    setSaveError(null);
  }, [configData]);

  const selectedModelKey = normalizeModelKey(draft.model);
  const selectedModelInfo = useMemo(
    () => configData.availableModels.find((m) => m.value === draft.model || normalizeModelKey(m.value) === selectedModelKey),
    [configData.availableModels, draft.model, selectedModelKey]
  );

  const activeScopeLimit =
    contextScope === 'model'
      ? (draft.modelContextLimits[selectedModelKey] ?? null)
      : draft.defaultContextLimit;

  useEffect(() => {
    setCustomTokensInput(activeScopeLimit ? String(activeScopeLimit) : '');
  }, [contextScope, selectedModelKey, activeScopeLimit]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return configData.availableModels;
    return configData.availableModels.filter(
      (m) => m.name.toLowerCase().includes(q) || m.value.toLowerCase().includes(q)
    );
  }, [configData.availableModels, modelFilter]);

  const setScopeLimit = (nextLimit: number | null) => {
    setSavedNotice(false);
    setSaveError(null);
    if (contextScope === 'global') {
      setDraft((prev) => ({ ...prev, defaultContextLimit: nextLimit }));
      return;
    }
    if (!selectedModelKey) return;
    setDraft((prev) => {
      const nextMap = { ...prev.modelContextLimits };
      if (nextLimit === null) {
        delete nextMap[selectedModelKey];
      } else {
        nextMap[selectedModelKey] = nextLimit;
      }
      return { ...prev, modelContextLimits: nextMap };
    });
  };

  const applyCustomTokenInput = (raw: string) => {
    setCustomTokensInput(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setScopeLimit(null);
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= MIN_CONTEXT_TOKENS && parsed <= MAX_CONTEXT_TOKENS) {
      setScopeLimit(Math.round(parsed));
    }
  };

  const isCustomInputInvalid = useMemo(() => {
    const trimmed = customTokensInput.trim();
    if (!trimmed) return false;
    const n = Number(trimmed);
    return !Number.isFinite(n) || n < MIN_CONTEXT_TOKENS || n > MAX_CONTEXT_TOKENS;
  }, [customTokensInput]);

  const handleSave = async () => {
    if (saving || isCustomInputInvalid) return;
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);
    try {
      const deletedKeys: Record<string, number | null> = {};
      for (const prevKey of Object.keys(baseline.modelContextLimits)) {
        if (!(prevKey in draft.modelContextLimits)) {
          deletedKeys[prevKey] = null;
        }
      }
      const payload: EditableConfigPayload = {
        model: draft.model,
        thoughtLevel: draft.thoughtLevel,
        approvalMode: draft.approvalMode,
        toolPermission: draft.toolPermission,
        verbosity: draft.verbosity,
        allowNonWorkspaceAccess: draft.allowNonWorkspaceAccess,
        useG1Credits: draft.useG1Credits,
        enableTerminalSandbox: draft.enableTerminalSandbox,
        defaultContextLimit: draft.defaultContextLimit,
        modelContextLimits: {
          ...deletedKeys,
          ...draft.modelContextLimits,
        },
        autoCompact: draft.autoCompact,
      };
      const updated = await api.updateConfig(payload);
      onSaved(updated);
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 3000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const effectiveSelectedLimit =
    draft.modelContextLimits[selectedModelKey] ?? draft.defaultContextLimit ?? null;
  const isFixedEffortModel = /orchestrator|gpt-oss/i.test(draft.model);

  return (
    <div className="space-y-4">
      {/* Top Overview Strip */}
      <div className="okw-glass-card flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--okw-accent-soft,rgba(99,102,241,0.14))] px-2 py-0.5 font-medium text-[var(--okw-accent,#6366f1)]">
            <Cpu className="h-3.5 w-3.5" />
            {selectedModelInfo?.name || draft.model}
          </span>
          <span className="rounded-md border border-slate-200/80 px-2 py-0.5 font-mono text-[11px] dark:border-white/10">
            思考：{THOUGHT_OPTIONS.find((t) => t.value === draft.thoughtLevel)?.label || draft.thoughtLevel}
          </span>
          <span className="rounded-md border border-slate-200/80 px-2 py-0.5 font-mono text-[11px] dark:border-white/10">
            上下文：{effectiveSelectedLimit ? formatTokens(effectiveSelectedLimit) : 'ACP 默认'}
          </span>
          <span className="rounded-md border border-slate-200/80 px-2 py-0.5 text-[11px] dark:border-white/10">
            {APPROVAL_OPTIONS.find((m) => m.value === draft.approvalMode)?.label || draft.approvalMode}
          </span>
          {draft.toolPermission === 'always-proceed' && (
            <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-300">
              <Zap className="h-3 w-3" />
              Turbo 常开
            </span>
          )}
        </div>
        {onOpenThemePicker && (
          <button
            type="button"
            onClick={onOpenThemePicker}
            className="okw-pill inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition"
          >
            <Palette className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
            <span>外观主题</span>
          </button>
        )}
      </div>

      {/* Card 1: Default Model, Thinking Level & Mode */}
      <section className="okw-glass-card space-y-4 rounded-xl border p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            <div>
              <h3 className="text-sm font-semibold">默认模型与思考强度</h3>
              <p className="text-[11px] opacity-65">作为新建会话的初始选项保存至 Antigravity CLI settings.json</p>
            </div>
          </div>
        </div>

        {/* Model picker */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium opacity-80">默认模型</label>
            <div className="relative w-48 sm:w-56">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 opacity-45" />
              <input
                type="text"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                placeholder="筛选模型名称或 ID..."
                className="w-full rounded-lg border border-slate-200 bg-white/80 py-1 pr-7 pl-8 text-xs outline-none focus:border-[var(--okw-accent,#6366f1)] dark:border-white/10 dark:bg-black/25"
              />
              {modelFilter && (
                <button
                  type="button"
                  onClick={() => setModelFilter('')}
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 opacity-60 hover:opacity-100"
                  aria-label="清除搜索"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <div className="grid max-h-44 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
            {filteredModels.map((m) => {
              const key = normalizeModelKey(m.value);
              const selected = draft.model === m.value || selectedModelKey === key;
              const customCtx = draft.modelContextLimits[key];
              return (
                <button
                  key={m.value}
                  type="button"
                  onClick={() => {
                    setSavedNotice(false);
                    setDraft((prev) => ({ ...prev, model: m.value }));
                  }}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                    selected
                      ? 'border-[var(--okw-accent-line,rgba(99,102,241,0.55))] bg-[var(--okw-selected,rgba(99,102,241,0.14))]'
                      : 'border-slate-200/75 bg-white/40 hover:bg-white/75 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/[0.07]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{m.name}</div>
                    <div className="truncate font-mono text-[10px] opacity-60">{m.value}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {customCtx && (
                      <span className="rounded bg-[var(--okw-accent-soft,rgba(99,102,241,0.14))] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--okw-accent,#6366f1)]">
                        {formatTokens(customCtx)}
                      </span>
                    )}
                    {selected && <Check className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />}
                  </div>
                </button>
              );
            })}
            {filteredModels.length === 0 && (
              <div className="col-span-full py-4 text-center text-xs opacity-60">没有匹配的模型</div>
            )}
          </div>
        </div>

        {/* Thinking Intensity */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium opacity-80">默认思考强度 (Thinking Level)</label>
            {isFixedEffortModel && (
              <span className="text-[11px] text-amber-500 dark:text-amber-300">
                当前模型为固定档位，思考强度主要作用于支持可调思考的模型
              </span>
            )}
          </div>
          <SegmentedPillBar
            ariaLabel="默认思考强度"
            options={THOUGHT_OPTIONS}
            value={draft.thoughtLevel}
            onChange={(thoughtLevel) => {
              setSavedNotice(false);
              setDraft((prev) => ({ ...prev, thoughtLevel }));
            }}
          />
        </div>

        {/* Default Approval Mode */}
        <div className="space-y-1.5">
          <label className="block text-xs font-medium opacity-80">默认执行模式 (Mode)</label>
          <SegmentedPillBar
            ariaLabel="默认执行模式"
            options={APPROVAL_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.desc }))}
            value={draft.approvalMode}
            onChange={(approvalMode) => {
              setSavedNotice(false);
              setDraft((prev) => ({ ...prev, approvalMode }));
            }}
          />
        </div>
      </section>

      {/* Card 2: Context Length / Window Configuration */}
      <section className="okw-glass-card space-y-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gauge className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            <div>
              <h3 className="text-sm font-semibold">模型上下文长度与自动压缩 (Context Window)</h3>
              <p className="text-[11px] opacity-65">
                为单个模型或全局设定阈值；CLI 原生模型窗口由服务端固定（如 1M），超限后由 WebUI 在回合结束时自动总结并新建接续会话（也可随时发 /compact）
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={draft.autoCompact}
            onClick={() => {
              setSavedNotice(false);
              setDraft((prev) => ({ ...prev, autoCompact: !prev.autoCompact }));
            }}
            className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              draft.autoCompact
                ? 'border-[var(--okw-accent-line,rgba(99,102,241,0.45))] bg-[var(--okw-selected,rgba(99,102,241,0.14))] text-[var(--okw-accent,#6366f1)]'
                : 'border-slate-200/80 bg-white/40 opacity-75 dark:border-white/10 dark:bg-white/[0.03]'
            }`}
            title="开启后，当某个会话在单轮结束时上下文已达到此处设置的上限，WebUI 会自动执行 /compact 总结并开启新轻量会话接续（不打断进行中的任务）"
          >
            <span>{draft.autoCompact ? '超限自动压缩：开' : '超限自动压缩：关'}</span>
          </button>
        </div>

        <SegmentedPillBar
          ariaLabel="上下文配置作用域"
          options={[
            { value: 'model', label: `为 ${selectedModelInfo?.name || draft.model} 单独设置` },
            { value: 'global', label: '全局默认上限' },
          ]}
          value={contextScope}
          onChange={setContextScope}
        />

        {/* Quick presets */}
        <div className="flex flex-wrap gap-1.5">
          {CONTEXT_PRESETS.map((preset) => {
            const active = activeScopeLimit === preset.value;
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => setScopeLimit(preset.value)}
                className={`rounded-lg border px-2.5 py-1.5 font-mono text-xs font-medium transition ${
                  active
                    ? 'border-[var(--okw-accent-line,rgba(99,102,241,0.55))] bg-[var(--okw-accent,#4f46e5)] text-[var(--okw-accent-ink,#ffffff)]'
                    : 'border-slate-200/80 bg-white/50 hover:bg-white/80 dark:border-white/10 dark:bg-white/[0.04] dark:hover:bg-white/[0.09]'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* Custom numeric token input */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <input
              type="number"
              min={MIN_CONTEXT_TOKENS}
              max={MAX_CONTEXT_TOKENS}
              step={1000}
              value={customTokensInput}
              onChange={(e) => applyCustomTokenInput(e.target.value)}
              placeholder="输入自定义 tokens（例如 262144 或 500000，留空即跟随默认）"
              className="w-full rounded-lg border border-slate-200 bg-white/80 px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--okw-accent,#6366f1)] dark:border-white/10 dark:bg-black/25"
            />
          </div>
          {activeScopeLimit !== null && (
            <span className="rounded-lg border border-slate-200/80 px-2.5 py-1.5 font-mono text-xs dark:border-white/10">
              当前值：{activeScopeLimit.toLocaleString()} tokens ({formatTokens(activeScopeLimit)})
            </span>
          )}
          {activeScopeLimit !== null && (
            <button
              type="button"
              onClick={() => setScopeLimit(null)}
              className="rounded-lg border border-slate-200/80 px-2.5 py-1.5 text-xs opacity-75 hover:opacity-100 dark:border-white/10"
            >
              恢复默认
            </button>
          )}
        </div>

        {isCustomInputInvalid && (
          <div className="text-xs text-rose-500 dark:text-rose-300">
            自定义上下文长度需在 {MIN_CONTEXT_TOKENS.toLocaleString()} ~ {MAX_CONTEXT_TOKENS.toLocaleString()} tokens 之间
          </div>
        )}

        {/* Active per-model overrides chips */}
        {Object.keys(draft.modelContextLimits).length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
            <span className="opacity-65">已设置单模型覆盖：</span>
            {Object.entries(draft.modelContextLimits).map(([modelKey, tokens]) => (
              <span
                key={modelKey}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--okw-accent-line,rgba(99,102,241,0.35))] bg-[var(--okw-accent-soft,rgba(99,102,241,0.12))] px-2 py-0.5 font-mono"
              >
                <span>{modelKey}</span>
                <span className="font-semibold text-[var(--okw-accent,#6366f1)]">{formatTokens(tokens)}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSavedNotice(false);
                    setDraft((prev) => {
                      const next = { ...prev.modelContextLimits };
                      delete next[modelKey];
                      return { ...prev, modelContextLimits: next };
                    });
                  }}
                  className="ml-0.5 rounded opacity-65 hover:opacity-100"
                  aria-label={`移除 ${modelKey} 上下文覆盖`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </section>

      {/* Card 3: CLI Execution & Permissions */}
      <section className="okw-glass-card space-y-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--okw-accent,#6366f1)]" />
            <div>
              <h3 className="text-sm font-semibold">CLI 工具权限与 Turbo 常开</h3>
              <p className="text-[11px] opacity-65">同步写入官方 settings.json（保留已有 trustedWorkspaces 与规则）</p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={draft.toolPermission === 'always-proceed'}
            onClick={() => {
              setSavedNotice(false);
              setDraft((prev) => ({
                ...prev,
                toolPermission: prev.toolPermission === 'always-proceed' ? 'request-review' : 'always-proceed',
              }));
            }}
            className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              draft.toolPermission === 'always-proceed'
                ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-200'
                : 'border-slate-200/80 bg-white/40 hover:bg-white/75 dark:border-white/10 dark:bg-white/[0.03]'
            }`}
          >
            <Zap className={`h-3.5 w-3.5 ${draft.toolPermission === 'always-proceed' ? 'text-amber-500' : 'opacity-60'}`} />
            <span>{draft.toolPermission === 'always-proceed' ? 'Turbo 已开启（工具免确认）' : '开启 Turbo'}</span>
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium opacity-80">工具审批策略 (toolPermission)</label>
            <SegmentedPillBar
              ariaLabel="工具审批策略"
              options={TOOL_PERM_OPTIONS}
              value={draft.toolPermission}
              onChange={(toolPermission) => {
                setSavedNotice(false);
                setDraft((prev) => ({ ...prev, toolPermission }));
              }}
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium opacity-80">输出详略 (verbosity)</label>
            <SegmentedPillBar
              ariaLabel="输出详略"
              options={VERBOSITY_OPTIONS}
              value={draft.verbosity}
              onChange={(verbosity) => {
                setSavedNotice(false);
                setDraft((prev) => ({ ...prev, verbosity }));
              }}
            />
          </div>
        </div>

        <div className="grid gap-2 sm:grid-cols-3">
          {(
            [
              {
                key: 'allowNonWorkspaceAccess',
                title: '工作区外访问',
                desc: 'allowNonWorkspaceAccess',
              },
              {
                key: 'useG1Credits',
                title: '自动用 AI Credits',
                desc: 'useG1Credits',
              },
              {
                key: 'enableTerminalSandbox',
                title: '终端命令沙盒',
                desc: 'enableTerminalSandbox',
              },
            ] as const
          ).map((item) => {
            const checked = draft[item.key];
            return (
              <button
                key={item.key}
                type="button"
                role="switch"
                aria-checked={checked}
                onClick={() => {
                  setSavedNotice(false);
                  setDraft((prev) => ({ ...prev, [item.key]: !prev[item.key] }));
                }}
                className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                  checked
                    ? 'border-[var(--okw-accent-line,rgba(99,102,241,0.45))] bg-[var(--okw-selected,rgba(99,102,241,0.12))]'
                    : 'border-slate-200/80 bg-white/40 hover:bg-white/75 dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/[0.06]'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium">{item.title}</div>
                  <div className="truncate font-mono text-[10px] opacity-55">{item.desc}</div>
                </div>
                <span
                  className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition ${
                    checked ? 'bg-[var(--okw-accent,#4f46e5)]' : 'bg-slate-300 dark:bg-white/15'
                  }`}
                >
                  <span
                    className={`h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                      checked ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Save / Reset Bar */}
      <div className="okw-glass-card sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 backdrop-blur-md">
        <div className="flex items-center gap-2 text-xs">
          {saveError ? (
            <span className="text-rose-500 dark:text-rose-300">{saveError}</span>
          ) : savedNotice ? (
            <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="h-4 w-4" />
              配置已保存并同步生效
            </span>
          ) : isDirty ? (
            <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-300">
              <SlidersHorizontal className="h-3.5 w-3.5" />
              有未保存的更改
            </span>
          ) : (
            <span className="opacity-65">已与本地配置文件同步</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!isDirty || saving}
            onClick={() => {
              setDraft(baseline);
              setSaveError(null);
              setSavedNotice(false);
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200/80 px-3 py-1.5 text-xs font-medium transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:hover:bg-white/10"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>还原</span>
          </button>
          <button
            type="button"
            disabled={!isDirty || saving || isCustomInputInvalid}
            onClick={() => void handleSave()}
            className="okw-send-btn inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold shadow-xs transition disabled:cursor-not-allowed disabled:opacity-45"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span>{saving ? '保存中...' : '保存配置'}</span>
          </button>
        </div>
      </div>

      {/* Collapsible Raw Config Viewer */}
      <div className="overflow-hidden rounded-xl border border-slate-200/80 dark:border-white/10">
        <button
          type="button"
          onClick={() => setRawOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium opacity-80 transition hover:bg-black/5 dark:hover:bg-white/5"
        >
          <span className="inline-flex items-center gap-1.5">
            <FileCode2 className="h-3.5 w-3.5 opacity-70" />
            <span>查看底层 JSON 配置文件（只读脱敏）</span>
          </span>
          {rawOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        {rawOpen && (
          <div className="space-y-2 border-t border-slate-200/80 p-3 dark:border-white/10">
            <div className="font-mono text-[11px] opacity-65">CLI 配置：{configData.settingsPath}</div>
            <pre className="max-h-56 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-200">
              {JSON.stringify(configData.settings, null, 2)}
            </pre>
            <div className="font-mono text-[11px] opacity-65">WebUI 上下文配置：{configData.webuiSettingsPath}</div>
            <pre className="max-h-40 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-200">
              {JSON.stringify(
                {
                  defaultContextLimit: configData.effective.defaultContextLimit,
                  modelContextLimits: configData.effective.modelContextLimits,
                  autoCompact: configData.effective.autoCompact,
                },
                null,
                2
              )}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
