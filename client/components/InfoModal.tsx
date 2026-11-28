import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, X } from 'lucide-react';
import type { CliCommandResult, UsageSummary } from '@shared/protocol';
import { api } from '../lib/api';
import { formatResetCountdown, quotaBarClass, quotaColorClass } from '../lib/format';
import type { InfoModalTab } from '../hooks/useAgyWebUI';

interface InfoModalProps {
  tab: InfoModalTab;
  usage: UsageSummary | null;
  usageLoading: boolean;
  onSelectTab: (tab: InfoModalTab) => void;
  onEnsureUsage: () => void;
  onRefreshUsage: () => void;
}

const TABS: Array<{ id: Exclude<InfoModalTab, null>; label: string }> = [
  { id: 'usage', label: '额度 / Credits' },
  { id: 'config', label: 'Config' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'skills', label: 'Skills' },
  { id: 'agents', label: 'Agents' },
  { id: 'plugin', label: 'Plugins' },
  { id: 'hooks', label: 'Hooks' },
  { id: 'changelog', label: 'Changelog' },
  { id: 'help', label: 'Help' },
];

export function InfoModal({
  tab,
  usage,
  usageLoading,
  onSelectTab,
  onEnsureUsage,
  onRefreshUsage,
}: InfoModalProps) {
  const [loading, setLoading] = useState(false);
  const [configData, setConfigData] = useState<{ settingsPath: string; settings: Record<string, unknown> } | null>(null);
  const [cliData, setCliData] = useState<CliCommandResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const usageStateRef = useRef({ usage, usageLoading, onEnsureUsage });
  useEffect(() => {
    usageStateRef.current = { usage, usageLoading, onEnsureUsage };
  }, [usage, usageLoading, onEnsureUsage]);

  const loadTabData = useCallback((targetTab: Exclude<InfoModalTab, null | 'usage'>, forceRefresh = false) => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);
    if (!forceRefresh) setCliData(null);

    if (targetTab === 'config') {
      void api
        .getConfig()
        .then((res) => {
          if (reqIdRef.current === reqId) setConfigData(res);
        })
        .catch((err) => {
          if (reqIdRef.current === reqId) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (reqIdRef.current === reqId) setLoading(false);
        });
      return;
    }

    void api
      .runCliCommand(targetTab, forceRefresh)
      .then((res) => {
        if (reqIdRef.current === reqId) setCliData(res);
      })
      .catch((err) => {
        if (reqIdRef.current === reqId) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reqIdRef.current === reqId) setLoading(false);
      });
  }, []);

  useEffect(() => {
    if (!tab) return;
    if (tab === 'usage') {
      const { usage: u, usageLoading: ul, onEnsureUsage: ensure } = usageStateRef.current;
      if (!u && !ul) {
        ensure();
      }
      return;
    }
    loadTabData(tab, false);
    return () => {
      reqIdRef.current += 1;
    };
  }, [tab, loadTabData]);

  useEffect(() => {
    if (!tab) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onSelectTab(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [tab, onSelectTab]);

  if (!tab) return null;

  return (
    <div className="agy-fade-in fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6">
      <div className="fixed inset-0 bg-slate-950/65 backdrop-blur-xs" onClick={() => onSelectTab(null)} />
      <div className="agy-modal-in relative z-10 flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header + Tabs */}
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-1 overflow-x-auto pr-2">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => onSelectTab(t.id)}
                className={`shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                  tab === t.id
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {tab !== 'usage' && (
              <button
                type="button"
                onClick={() => loadTabData(tab, true)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                title="强制刷新当前页"
                aria-label="强制刷新当前页"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            )}
            <button
              type="button"
              onClick={() => onSelectTab(null)}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="关闭弹窗"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 text-sm">
          {tab === 'usage' ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  更新于：{usage?.fetchedAt ? new Date(usage.fetchedAt).toLocaleTimeString() : '--'}
                </div>
                <button
                  type="button"
                  onClick={onRefreshUsage}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${usageLoading ? 'animate-spin' : ''}`} />
                  立即刷新
                </button>
              </div>

              {usage?.error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-400">
                  {usage.error}
                </div>
              )}

              {(usage?.groups || []).map((group) => (
                <div
                  key={group.name}
                  className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
                >
                  <div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {group.name}
                    </div>
                    {group.description && (
                      <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        {group.description}
                      </div>
                    )}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {group.buckets.map((b) => (
                      <div
                        key={b.id}
                        className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900"
                      >
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium text-slate-700 dark:text-slate-200">
                            {b.window === '5h' ? '5H 窗口剩余' : b.window === 'weekly' ? '7D 周额度剩余' : b.name}
                          </span>
                          <span className={`font-mono text-sm font-bold ${quotaColorClass(b.remainingPercent)}`}>
                            {b.remainingPercent}%
                          </span>
                        </div>
                        <div className="my-2 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                          <div
                            className={`h-full rounded-full ${quotaBarClass(b.remainingPercent)}`}
                            style={{ width: `${Math.max(0, Math.min(100, b.remainingPercent))}%` }}
                          />
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {formatResetCountdown(b.resetTime)}
                          {b.resetTime && !b.resetTime.startsWith('1970-') && (
                            <span className="ml-1.5 opacity-70">
                              ({new Date(b.resetTime).toLocaleString()})
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {usage?.credits && (
                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs dark:border-slate-800 dark:bg-slate-950/60">
                  <span className="font-medium text-slate-700 dark:text-slate-200">AI Credits 余额</span>
                  <span className="font-mono text-sm font-semibold text-indigo-500">
                    {usage.credits.remaining}
                  </span>
                </div>
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center py-12 text-xs text-slate-400">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              正在获取 /{tab} ...
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-400">
              {error}
            </div>
          ) : tab === 'config' && configData ? (
            <div className="space-y-2">
              <div className="font-mono text-xs text-slate-500 dark:text-slate-400">
                配置文件：{configData.settingsPath}
              </div>
              <pre className="overflow-auto rounded-xl bg-slate-950 p-3.5 font-mono text-xs text-slate-200">
                {JSON.stringify(configData.settings, null, 2)}
              </pre>
            </div>
          ) : cliData ? (
            <div className="space-y-3">
              {cliData.error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-500 dark:text-rose-300">
                  {cliData.error}
                </div>
              )}
              {cliData.data !== undefined ? (
                <pre className="overflow-auto rounded-xl bg-slate-950 p-3.5 font-mono text-xs text-slate-200">
                  {JSON.stringify(cliData.data, null, 2)}
                </pre>
              ) : null}
              {cliData.response && (
                <pre className="overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs whitespace-pre-wrap text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
                  {cliData.response}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
